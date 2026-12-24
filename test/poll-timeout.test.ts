// Task-36/Task-41: poll-лупы + heartbeat наблюдаемости.
// Live-инцидент 23-12: зависший a_check/getUpdates fetch блокировал pollLoop намертво.
// Task-41: VK-поллинг внутри vk-io (drain буфера) — юниты a_check-таймаута заменены на drain/stop-семантику.
// Здесь: (1) VK updates() не блокируется при мёртвом API + stop()-semantics;
// (2) TG getUpdates-hang через реальный HTTP-сервер; (3) heartbeat/stall-детекция createPollHeartbeat.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VkAdapter } from '../src/channels/vk.js';
import { TelegramAdapter } from '../src/channels/telegram.js';
import { createPollHeartbeat } from '../src/daemon.js';

describe('VK updates(): task-41 — drain буфера vk-io (поллинг внутри SDK)', () => {
  it('недоступный API (порт закрыт) → updates() не блокируется: warn + пустой батч', async () => {
    const warns: string[] = [];
    const adapter = new VkAdapter({
      groupId: 12345,
      token: 'tok',
      baseUrl: 'http://127.0.0.1:9/method/', // discard-порт: getLongPollServer реджектит мгновенно
      backoffBaseMs: 1,
      sleep: async () => {},
      warn: (l) => warns.push(l),
      log: () => {},
    });
    try {
      // grace-окно drain'а (400мс) проходит, поллинг не стартовал → [].
      const batch = await adapter.updates();
      expect(batch).toEqual([]);
      expect(warns.some((w) => w.includes('updates polling не стартовала'))).toBe(true);
    } finally {
      adapter.stop();
    }
  }, 10_000);

  it('stop() до старта поллинга → updates() отдаёт пустой батч без сети (graceful shutdown)', async () => {
    const adapter = new VkAdapter({
      groupId: 12345,
      token: 'tok',
      baseUrl: 'http://127.0.0.1:9/method/',
      warn: () => {},
      log: () => {},
    });
    adapter.stop();
    expect(await adapter.updates()).toEqual([]);
  }, 10_000);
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