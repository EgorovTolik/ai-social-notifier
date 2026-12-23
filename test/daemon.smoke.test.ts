// End-to-end в рамках процесса: мок-bot-api + мок-VK API + MCP-клиент (SDK).
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error — .mjs без типов
import { startMockBot } from './mock-bot-api.mjs';
import { MockVkApi } from './mock-vk-api.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startDaemon, noteNoShortIdWarn, WARNED_NO_SHORTID_CAP, type DaemonHandle } from '../src/daemon.js';

let shutdownStateDir: string;
let shutdownDaemon: DaemonHandle;

const CHAT = -1001234567890;

// R11#2: warn-once по сессии без shortId — warn ровно один раз; при cap → полная очистка (не LRU).
describe('noteNoShortIdWarn (warn-once c cap 1000 → clear)', () => {
  it('первый вызов → true, повторный → false', () => {
    const warned = new Set<string | undefined>();
    expect(noteNoShortIdWarn(warned, 'sess-a')).toBe(true);
    expect(noteNoShortIdWarn(warned, 'sess-a')).toBe(false);
    expect(noteNoShortIdWarn(warned, 'sess-b')).toBe(true);
    expect(warned.size).toBe(2);
  });

  it('undefined-ключ не warn-ится и не засоряет Set', () => {
    const warned = new Set<string | undefined>();
    expect(noteNoShortIdWarn(warned, undefined)).toBe(false);
    expect(warned.size).toBe(0);
  });

  it('cap 1000 → при переполнении Set очищается целиком (размер ≤ cap после добавления)', () => {
    expect(WARNED_NO_SHORTID_CAP).toBe(1000);
    const warned = new Set<string | undefined>();
    for (let i = 0; i < 1000; i++) noteNoShortIdWarn(warned, `s${i}`);
    expect(warned.size).toBe(1000);
    // новый ключ при полном Set → clear + add → размер 1; старые ключи снова warn'ятся (документированное поведение)
    expect(noteNoShortIdWarn(warned, 's1000')).toBe(true);
    expect(warned.size).toBe(1);
    expect(noteNoShortIdWarn(warned, 's0')).toBe(true);
    expect(warned.size).toBe(2);
  });
});

let bot: { baseUrl: string; port: number; close: () => Promise<void> };
let vk: any;
let stateDir: string;
let configPath: string;
let daemon: DaemonHandle;
let client: Client;

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 8000, stepMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return;
    if (Date.now() >= deadline) throw new Error('waitFor: таймаут');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  const text = result?.content?.[0]?.text ?? '';
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { isError: result?.isError === true, content: text, parsed };
}

beforeAll(async () => {
  bot = await startMockBot();
  vk = new MockVkApi();
  await vk.start();
  stateDir = mkdtempSync(join(tmpdir(), 'daemon-smoke-state-'));
  configPath = join(stateDir, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      stateDir,
      channels: {
        telegram: { enabled: true, chatId: CHAT, token: 'test-token', baseUrl: bot.baseUrl },
        vk: { enabled: true, groupId: 12345, token: 'vk-token', baseUrl: `${vk.baseUrl}/method/` },
      },
      defaultChannels: ['telegram', 'vk'],
      largeMessageAsFile: { enabled: true, thresholdChars: 8000 },
      wake: { default: 'poll' },
    }),
  );
  daemon = await startDaemon({ configPath, port: 0, pollTimeoutSec: 0.2, pollIntervalMs: 50, log: () => {}, warn: () => {} });
  client = new Client({ name: 'smoke-test', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemon.port}/mcp`));
  await client.connect(transport);
}, 30000);

afterAll(async () => {
  await client.close().catch(() => {});
  await daemon.close().catch(() => {});
  await shutdownDaemon?.close().catch(() => {});
  await bot.close();
  await vk.close();
  rmSync(stateDir, { recursive: true, force: true });
  if (shutdownStateDir) rmSync(shutdownStateDir, { recursive: true, force: true });
});

describe('daemon smoke (TG + VK + MCP)', () => {
  it('tg_send → fan-out в оба канала с подписью [agent | task]', async () => {
    const res = await callTool('tg_send', { text: 'отчёт по задаче', session_to: 'smoke-agent', task: 'smoke задача' });
    expect(res.isError).toBe(false);
    const body = res.parsed;
    expect(Object.keys(body.messageIds).sort()).toEqual(['telegram', 'vk']);

    const tgLog = await (await fetch(`${bot.baseUrl}/_log`)).json() as any[];
    const vkLog = await (await fetch(`${vk.baseUrl}/_log`)).json() as any[];
    const tgMsgs = tgLog.filter((e) => e.type === 'message');
    const vkMsgs = vkLog.filter((e) => e.type === 'message');
    expect(tgMsgs.length).toBeGreaterThanOrEqual(1);
    expect(vkMsgs.length).toBeGreaterThanOrEqual(1);
    // первое сообщение цепочки — с заголовком [agent | task]
    expect(tgMsgs[0].text).toContain('[smoke-agent | smoke задача]');
    expect(vkMsgs[0].text).toContain('[smoke-agent | smoke задача]');
  }, 20000);

  it('tg_ask → кнопки в TG и VK; ответ пользователя → ask answered + mirror в VK', async () => {
    const res = await callTool('tg_ask', {
      text: 'нужен ли отчёт?',
      session_to: 'smoke-agent',
      buttons: [{ label: 'Да', data: 'yes' }],
      timeout_s: 60,
    });
    expect(res.isError).toBe(false);
    const body = res.parsed;
    expect(body.askId).toMatch(/^ask_/);

    // TG: callback_data закодирован a:<askId>:yes
    const tgLog = await (await fetch(`${bot.baseUrl}/_log`)).json() as any[];
    const askTgMsg = tgLog.filter((e) => e.type === 'message' && e.inline_keyboard).pop();
    expect(askTgMsg).toBeTruthy();
    expect(askTgMsg.inline_keyboard[0][0].callback_data).toBe(`a:${body.askId}:yes`);

    const vkLogBefore = ((await (await fetch(`${vk.baseUrl}/_log`)).json()) as any[]).filter((e) => e.type === 'message').length;

    // инжектим ответ пользователя в TG-мок (reply на сообщение ask)
    const askTgMsgId = askTgMsg.message_id;
    await fetch(`${bot.baseUrl}/_inject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        update: {
          update_id: 999001,
          message: {
            message_id: 777001,
            chat: { id: CHAT },
            reply_to_message: { message_id: askTgMsgId },
            text: 'да, отправь',
          },
        },
      }),
    });

    // ждём mirror-поста в VK-мок
    await waitFor(async () => {
      const log = (await (await fetch(`${vk.baseUrl}/_log`)).json()) as any[];
      return log.some((e) => e.type === 'message' && typeof e.text === 'string' && e.text.includes('да, отправь'));
    }, 10000);

    const vkLogAfter = (await (await fetch(`${vk.baseUrl}/_log`)).json()) as any[];
    const mirrorMsgs = vkLogAfter.filter((e) => e.type === 'message' && typeof e.text === 'string' && e.text.includes('да, отправь'));
    expect(mirrorMsgs.length).toBeGreaterThanOrEqual(1);

    // ask помечен answered → pending-список пуст для smoke-agent
    const status = await callTool('tg_status');
    const body2 = status.parsed;
    const pendingForAgent = body2.asks.pending.filter((a: any) => a.sessionTo === 'smoke-agent');
    expect(pendingForAgent).toHaveLength(0);

    // R8#2: подпись зеркала совпадает с веткой — #<shortId> сессии, не #?
    const agentEntry = body2.agents.find((a: any) => a.sessionId === 'smoke-agent');
    expect(agentEntry?.shortId).toBeTruthy();
    for (const m of mirrorMsgs) expect(m.text).toContain(`#${agentEntry.shortId}`);
    for (const m of mirrorMsgs) expect(m.text).not.toContain('#?');

    // история содержит agent + user записи
    const history = await callTool('tg_history', { ask_id: body.askId });
    const entries = history.parsed.entries;
    const froms = entries.map((e: any) => e.from);
    expect(froms).toContain('agent');
    expect(froms).toContain('user');
    void vkLogBefore;
  }, 30000);

  it('task-21: клик VK-кнопки приходит как message_new с label → ask закрыт + mirror в TG (click_as_message)', async () => {
    const res = await callTool('tg_ask', {
      text: 'кнопочный вопрос?',
      session_to: 'smoke-agent-btn',
      task: 'smoke кнопка task-21',
      buttons: [{ label: '✅ Да, работает', data: 'yes' }],
      timeout_s: 60,
    });
    expect(res.isError).toBe(false);
    const askId = res.parsed.askId as string;
    expect(askId).toMatch(/^ask_/);

    // живая форма: ОБЫЧНЫЙ message_new с text=label (payload'а нет) — мок-сценарий click_as_message
    vk.clickAsMessage({ label: '✅ Да, работает', peerId: 60638058, fromId: 60638058 });

    // ask закрыт (label-матч): pending для smoke-agent-btn исчез
    await waitFor(async () => {
      const status = await callTool('tg_status');
      const pending = (status.parsed.asks.pending as any[]).filter((a) => a.sessionTo === 'smoke-agent-btn');
      return pending.length === 0;
    }, 10000);

    // mirror ответа пользователя в TG (текст = label кнопки)
    await waitFor(async () => {
      const log = (await (await fetch(`${bot.baseUrl}/_log`)).json()) as any[];
      return log.some(
        (e) => e.type === 'message' && typeof e.text === 'string' && e.text.includes('✅ Да, работает'),
      );
    }, 10000);

    // история: user-запись с label под этим ask'ом
    const history = await callTool('tg_history', { ask_id: askId });
    const entries = history.parsed.entries as any[];
    expect(entries.some((e) => e.from === 'user' && e.text === '✅ Да, работает')).toBe(true);
  }, 30000);

  it('task-23: клик VK-кнопки с payload → ask answered через payload-путь (data, не label-match)', async () => {
    const res = await callTool('tg_ask', {
      text: 'payload-вопрос?',
      session_to: 'smoke-agent-payload',
      task: 'smoke кнопка task-23',
      buttons: [{ label: '⚡ Погнали', data: 'go' }],
      timeout_s: 60,
    });
    expect(res.isError).toBe(false);
    const askId = res.parsed.askId as string;
    expect(askId).toMatch(/^ask_/);

    // живая форма: message_new с text=label И payload (task-23); путь payload'а ≠ label-матч:
    // ответ берётся из decoded.data ('go'), а не из label ('⚡ Погнали')
    vk.clickAsMessage({
      label: '⚡ Погнали',
      payload: JSON.stringify({ a: askId, d: 'go' }),
      peerId: 60638058,
      fromId: 60638058,
    });

    // ask закрыт через callbackData-путь: pending для smoke-agent-payload исчез
    await waitFor(async () => {
      const status = await callTool('tg_status');
      const pending = (status.parsed.asks.pending as any[]).filter((a) => a.sessionTo === 'smoke-agent-payload');
      return pending.length === 0;
    }, 10000);

    // история: user-запись с decoded.data ('go') — НЕ label кнопки → payload-путь, не label-match
    const history = await callTool('tg_history', { ask_id: askId });
    const entries = history.parsed.entries as any[];
    expect(entries.some((e) => e.from === 'user' && e.text === 'go')).toBe(true);
    expect(entries.some((e) => e.from === 'user' && e.text === '⚡ Погнали')).toBe(false);

    // mirror ответа в TG: текст = decoded.data
    await waitFor(async () => {
      const log = (await (await fetch(`${bot.baseUrl}/_log`)).json()) as any[];
      return log.some(
        (e) => e.type === 'message' && typeof e.text === 'string' && e.text.includes('👤 user: go'),
      );
    }, 10000);
  }, 30000);

  it('task-23: message_event (payload-клик без сообщения) закрывает ask', async () => {
    const res = await callTool('tg_ask', {
      text: 'event-вопрос?',
      session_to: 'smoke-agent-event',
      task: 'smoke message_event task-23',
      buttons: [{ label: 'OK', data: 'ok-data' }],
      timeout_s: 60,
    });
    expect(res.isError).toBe(false);
    const askId = res.parsed.askId as string;

    vk.eventUpdate({ payload: JSON.stringify({ a: askId, d: 'ok-data' }), userId: 60638058, peerId: 60638058 });

    await waitFor(async () => {
      const status = await callTool('tg_status');
      const pending = (status.parsed.asks.pending as any[]).filter((a) => a.sessionTo === 'smoke-agent-event');
      return pending.length === 0;
    }, 10000);

    const history = await callTool('tg_history', { ask_id: askId });
    const entries = history.parsed.entries as any[];
    expect(entries.some((e) => e.from === 'user' && e.text === 'ok-data')).toBe(true);
  }, 30000);

  it('task-33: входящее фото → inbox с media.localPath существующего файла (e2e)', async () => {
    // сессия с цепочкой TG — последний tg_send делает её кандидатом plain-inbox
    const send = await callTool('tg_send', { text: 'ждём фото', session_to: 'smoke-agent-media', task: 'smoke медиа task-33' });
    expect(send.isError).toBe(false);

    // инжектим photo-апдейт (photo[] → file_id; getFile-мок отдаёт file_path, /file/ — байты)
    await fetch(`${bot.baseUrl}/_inject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        update: {
          update_id: 999101,
          message: {
            message_id: 777101,
            chat: { id: CHAT },
            photo: [
              { file_id: 'sm-s', width: 90, height: 67 },
              { file_id: 'e2e-photo-1', width: 1280, height: 960, file_size: 512 },
            ],
            caption: 'e2e скриншот',
          },
        },
      }),
    });

    // ждём скачанный файл в downloads/<session>/; результат tg_check КАПТОРИМ в цикле —
    // повторный вызов уже не вернёт запись (lastCheck-tracker сдвинулся при первом чтении).
    let lastInbox: any[] = [];
    await waitFor(async () => {
      const check = await callTool('tg_check', { session_to: 'smoke-agent-media' });
      lastInbox = (check.parsed.inbox ?? []) as any[];
      const found = lastInbox.find((e) => Array.isArray(e.media) && e.media.length > 0);
      if (!found) return false;
      const lp = String(found.media[0].localPath ?? '');
      return lp !== '' && existsSync(lp);
    }, 10000);

    const entries = lastInbox;
    const withMedia = entries.find((e) => Array.isArray(e.media) && e.media.length > 0);
    expect(withMedia).toBeTruthy();
    expect(withMedia.media[0].kind).toBe('photo');
    expect(withMedia.media[0].caption).toBe('e2e скриншот');
    expect(existsSync(String(withMedia.media[0].localPath))).toBe(true);
    // media-строка отрендерена в text inbox-записи (kind + localPath + caption)
    expect(String(withMedia.text)).toContain('📎 photo');
    expect(String(withMedia.text)).toContain(String(withMedia.media[0].localPath));
    // файл на диске под downloads/<sessionKey>/
    const downloadsRoot = join(daemon.stateDir, 'downloads');
    expect(readdirSync(downloadsRoot).some((d) => d !== 'meta.jsonl' && d !== 'seen.json')).toBe(true);
  }, 30000);

  it('POST /mcp с телом > 1 MiB → 413 (R8#5)', async () => {
    const big = 'x'.repeat(1024 * 1024 + 16);
    const res = await fetch(`http://127.0.0.1:${daemon.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: big,
    });
    expect(res.status).toBe(413);
  }, 15000);

  it('chunked-тело > 1 MiB без content-length → 413, а не ECONNRESET (R9#1)', async () => {
    // R10#4 (test-watch): здесь возможна race между server-ответом 413 и нашим интервальным
    // req.write() — сервер мог закрыть сокет до последней записи (write-after-destroy).
    // Если 'error' успеет прийти раньше resolve(), промис отклонится → теоретический flake.
    // Предупреждение оставлено БЕЗ изменения поведения (spec task-15#4).
    const status = await new Promise<number>((resolve, reject) => {
      // без content-length node:http шлёт Transfer-Encoding: chunked
      const req = httpRequest(
        { host: '127.0.0.1', port: daemon.port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
          req.destroy(); // статус получен — больше не пишем тело
        },
      );
      req.on('error', reject);
      const chunk = Buffer.alloc(128 * 1024, 'x');
      let sent = 0;
      const total = 1024 * 1024 + 64 * 1024; // гарантированно > лимита
      const timer = setInterval(() => {
        if (sent >= total || req.destroyed) {
          clearInterval(timer);
          return;
        }
        req.write(chunk);
        sent += chunk.length;
      }, 5);
      // страховка от зависания, если ответ потерян
      const guard = setTimeout(() => {
        clearInterval(timer);
        req.destroy(new Error('chunked-413: ответ не пришёл'));
      }, 8000);
      guard.unref?.();
    });
    expect(status).toBe(413);
  }, 15000);

  it('graceful shutdown не ждёт in-flight long-poll (~5с) (R8#6)', async () => {
    // второй демон с Telegram-only и большим long-poll timeout — мок-бот держит соединение
    shutdownStateDir = mkdtempSync(join(tmpdir(), 'daemon-shutdown-state-'));
    const shutdownConfigPath = join(shutdownStateDir, 'config.json');
    writeFileSync(
      shutdownConfigPath,
      JSON.stringify({
        stateDir: shutdownStateDir,
        channels: {
          telegram: { enabled: true, chatId: CHAT, token: 'test-token', baseUrl: bot.baseUrl },
        },
        defaultChannels: ['telegram'],
        wake: { default: 'poll' },
      }),
    );
    shutdownDaemon = await startDaemon({
      configPath: shutdownConfigPath,
      port: 0,
      pollTimeoutSec: 5, // long-poll висит ~5с в мок-боте
      pollIntervalMs: 50,
      log: () => {},
      warn: () => {},
    });
    // даём long-poll стартовать и повиснуть в мок-боте (~5с удержание)
    await new Promise((r) => setTimeout(r, 500));

    const startedAt = Date.now();
    await shutdownDaemon.close();
    const elapsedMs = Date.now() - startedAt;
    // без abort close держался бы ~5с (timeout long-poll); с abort — заметно быстрее
    expect(elapsedMs).toBeLessThan(3000);
  }, 20000);
});
