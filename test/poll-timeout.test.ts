// Task-36: per-request fetch таймауты poll-лупов + heartbeat наблюдаемости.
// Live-инцидент 23-12-2026: зависший a_check/getUpdates fetch блокировал pollLoop намертво.
// Здесь: (1) VK mock «висит до signal abort» → апдейты идут после таймаута; (2) unit что
// signalcomposed (stop() + per-request timeout); (3) TG getUpdates-hang через реальный HTTP-сервер;
// (4) heartbeat/stall-детекция createPollHeartbeat (укороченный интервал).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VkAdapter } from '../src/channels/vk.js';
import { TelegramAdapter } from '../src/channels/telegram.js';
import { createPollHeartbeat } from '../src/daemon.js';

function jsonResponse(obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** Мок «never-resolving promise до signal abort»: reject по abort-событию composed-сигнала. */
function hangTillAbort(signal: AbortSignal | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (signal === undefined) {
      reject(new Error('mock: fetch без signal — таймаут непроверяем'));
      return;
    }
    const onAbort = (): void => reject(signal.reason ?? new Error('aborted'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

const VK_UPDATE_MSG = {
  type: 'message_new',
  object: { message: { id: 777, peer_id: 12345, text: 'после таймаута' } },
};

describe('VK updates(): per-request timeout a_check fetch', () => {
  it('зависший a_check → timeout-warn с пометкой «timeout» → апдейты идут после таймаута', async () => {
    const warns: string[] = [];
    let checkCalls = 0;
    const adapter = new VkAdapter({
      groupId: 12345,
      token: 'tok',
      pollWaitSec: 0, // wait long-poll key укорочен → таймаут = margin
      pollFetchMarginMs: 30,
      backoffBaseMs: 1,
      backoffCapMs: 5,
      sleep: async () => {},
      warn: (l) => warns.push(l),
      fetchImpl: (async (url: URL | RequestInfo, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('getLongPollServer')) {
          return jsonResponse({ server: 'http://127.0.0.1/poll', key: 'k', ts: 1 });
        }
        checkCalls += 1;
        if (checkCalls === 1) return hangTillAbort(init?.signal); // первый цикл виснет до abort
        return jsonResponse({ updates: [VK_UPDATE_MSG], ts: 2 });
      }) as typeof fetch,
    });

    const batch = await adapter.updates();
    expect(batch).toHaveLength(1);
    expect(batch[0]?.msgId).toBe(777);
    expect(checkCalls).toBe(2);
    const timeoutWarns = warns.filter((w) => w.includes('timeout'));
    expect(timeoutWarns.length).toBeGreaterThanOrEqual(1);
    expect(timeoutWarns[0]).toMatch(/retry через \d+ms/);
  });

  it('все циклы висят → бюджет исчерпан, warn помечен «timeout», фатальная ошибка', async () => {
    const warns: string[] = [];
    let checkCalls = 0;
    const adapter = new VkAdapter({
      groupId: 12345,
      token: 'tok',
      pollWaitSec: 0,
      pollFetchMarginMs: 20,
      backoffBaseMs: 1,
      backoffCapMs: 5,
      sleep: async () => {},
      warn: (l) => warns.push(l),
      fetchImpl: (async (url: URL | RequestInfo, init?: RequestInit) => {
        if (String(url).includes('getLongPollServer')) {
          return jsonResponse({ server: 'http://127.0.0.1/poll', key: 'k', ts: 1 });
        }
        checkCalls += 1;
        return hangTillAbort(init?.signal);
      }) as typeof fetch,
    });

    await expect(adapter.updates()).rejects.toThrow(/long-poll failed after retries/);
    // MAX_POLL_ITERATIONS=5: аtttempt'ы 1..4 делают timeout-warn, 5-й — фатальный throw.
    expect(checkCalls).toBe(5);
    expect(warns.filter((w) => w.includes('timeout')).length).toBe(4);
  }, 10_000);

  it('unit: signal composed — stop() прерывает in-flight a_check fetch (shutdown как раньше)', async () => {
    let captured: AbortSignal | undefined;
    const adapter = new VkAdapter({
      groupId: 12345,
      token: 'tok',
      pollWaitSec: 3600, // таймаут заведомо не сработает — проверяем ТОЛЬКО stop-композицию
      backoffBaseMs: 1,
      sleep: async () => {},
      warn: () => {},
      fetchImpl: (async (url: URL | RequestInfo, init?: RequestInit) => {
        if (String(url).includes('getLongPollServer')) {
          return jsonResponse({ server: 'http://127.0.0.1/poll', key: 'k', ts: 1 });
        }
        //捕获 ТОЛЬКО composed-сигнал a_check-fetch (у vkFormPost свой api-timeout signal)
        captured = init?.signal as AbortSignal | undefined;
        return hangTillAbort(captured);
      }) as typeof fetch,
    });

    const pending = adapter.updates();
    // ждём пока mock поймает сигнал (несколько микро/макро-тиков)
    for (let i = 0; i < 50 && captured === undefined; i++) await new Promise((r) => setTimeout(r, 2));
    expect(captured).toBeInstanceOf(AbortSignal);
    expect(captured!.aborted).toBe(false);
    adapter.stop();
    expect(captured!.aborted).toBe(true);
    // R8#6: shutdown-abort → пустой батч, без ретраев и throw
    await expect(pending).resolves.toEqual([]);
  });
});

describe('Telegram getUpdates: per-request timeout long-poll', () => {
  let srv: Server;
  let stateDir: string;

  beforeAll(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'poll-timeout-tg-'));
    // Сервер «гаснет»: на getUpdates НЕ отвечает никогда — ждём client-side abort по таймауту.
    srv = createServer(() => { /* never respond */ });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('зависший getUpdates → timeout-warn → сетевой retry-путь, бюджет ретраев сохраняется', async () => {
    const warns: string[] = [];
    const port = (srv.address() as { port: number }).port;
    const adapter = new TelegramAdapter({
      token: 'tok',
      baseUrl: `http://127.0.0.1:${port}`,
      stateDir,
      pollTimeoutSec: 0, // wait укорочен → таймаут = margin
      pollFetchMarginMs: 25,
      backoff: { baseMs: 1, capMs: 5, maxRetries: 2 },
      sleep: async () => {},
      log: () => {},
      warn: (l) => warns.push(l),
    });

    await expect(adapter.updates()).rejects.toThrow(/getUpdates network — исчерпан бюджет ретраев/);
    const timeoutWarns = warns.filter((w) => w.includes('timeout'));
    expect(timeoutWarns.length).toBeGreaterThanOrEqual(1);
    // retry-цикл сохранён: 2 warn'а (attempt 1,2), 3-й attempt — guardRetries throw
    expect(warns.length).toBe(2);
  }, 10_000);
});

describe('Task-36: heartbeat poll-лупов (createPollHeartbeat)', () => {
  it('раз в heartbeatMs логирует «poll: <ch> ok (N апдейтов, M циклов)», счётчики окна сбрасываются', () => {
    let t = 1000;
    const logs: string[] = [];
    const warns: string[] = [];
    const beat = createPollHeartbeat({
      log: (l) => logs.push(l),
      warn: (l) => warns.push(l),
      heartbeatMs: 100,
      resumeGapMs: 60_000,
      now: () => t,
    });

    beat.onCycleStart('vk');
    beat.onCycleEnd('vk', 2); // t=1000: циклов 1, апдейтов 2 — до heartbeat ещё рано
    expect(logs).toHaveLength(0);

    t = 1050;
    beat.onCycleStart('vk');
    beat.onCycleEnd('vk', 1); // тикаем до nextBeatAt=1100? нет — 1050 < 1100
    expect(logs).toHaveLength(0);

    t = 1100;
    beat.onCycleStart('vk');
    beat.onCycleEnd('vk', 3); // 1100 >= 1100 → heartbeat
    expect(logs).toEqual(['poll: vk ok (6 апдейтов, 3 циклов)']);
    // окно сброшено: следующий heartbeat не раньше 1200
    t = 1150;
    beat.onCycleStart('vk');
    beat.onCycleEnd('vk', 0);
    expect(logs).toHaveLength(1);
  });

  it('пауза > resumeGapMs между циклами → warn «poll resumed после Xs простоя»', () => {
    let t = 5000;
    const logs: string[] = [];
    const warns: string[] = [];
    const beat = createPollHeartbeat({
      log: (l) => logs.push(l),
      warn: (l) => warns.push(l),
      heartbeatMs: 300_000,
      resumeGapMs: 60_000,
      now: () => t,
    });

    beat.onCycleStart('telegram');
    beat.onCycleEnd('telegram', 1); // lastEnd=5000

    t = 5000 + 30_000; // 30s — внутри порога, тишины нет
    beat.onCycleStart('telegram');
    expect(warns).toHaveLength(0);
    beat.onCycleEnd('telegram', 0);

    t = 70_000 + 60_001; // lastEnd был 35000 → пауза 95001ms > 60s
    beat.onCycleStart('telegram');
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('poll resumed (telegram) после');
    expect(warns[0]).toMatch(/95s простоя/);
    beat.onCycleEnd('telegram', 0);
    // первый цикл после тишины больше не warn-ит (warn — только на входе цикла)
    t += 1;
    beat.onCycleStart('telegram');
    expect(warns).toHaveLength(1);
    expect(logs).toHaveLength(0);
  });
});