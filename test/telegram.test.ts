import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error — .mjs без типов
import { startMockBot } from './mock-bot-api.mjs';
import {
  ANSWER_CALLBACK_TEXT_MAX_CHARS,
  CALLBACK_DATA_MAX_BYTES,
  TelegramAdapter,
  resolveProxy,
  redactProxyUrl,
} from '../src/channels/telegram.js';
import { ChainRegistry } from '../src/core/chain.js';
import { decodeCallbackData } from '../src/channels/types.js';

type LogEntry = {
  type: string;
  message_id?: number;
  chat_id?: number | string;
  text?: string;
  reply_to_message?: number | null;
  inline_keyboard?: unknown;
  filename?: string;
  file_id?: string;
  size?: number;
  caption?: string | null;
  callback_query_id?: string | null;
};

const CHAT = -1001234567890;

let bot: { baseUrl: string; port: number; close: () => Promise<void> };
let stateDir: string;
let warnings: string[];

async function post(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${bot.baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function getLog(): Promise<LogEntry[]> {
  const res = await fetch(`${bot.baseUrl}/_log`);
  return (await res.json()) as LogEntry[];
}

function makeAdapter(overrides: Partial<ConstructorParameters<typeof TelegramAdapter>[0]> = {}): TelegramAdapter {
  return new TelegramAdapter({
    token: 'test-token',
    baseUrl: bot.baseUrl,
    chatId: CHAT,
    stateDir,
    pollTimeoutSec: 0.3,
    backoff: { baseMs: 5, capMs: 40, factor: 2, maxRetries: 10 },
    warn: (l) => warnings.push(l),
    log: (l) => warnings.push(l), // ignored-логи тоже в буфер (allowlist-тест)
    env: {}, // изолируем от process.env (TELEGRAM_API_BASE и пр.)
    ...overrides,
  });
}

beforeAll(async () => {
  bot = await startMockBot();
});

afterAll(async () => {
  await bot.close();
});

beforeEach(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'tg-adapter-'));
  warnings = [];
  await post('/_reset', {});
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

describe('TelegramAdapter — порядок двух агентов (reply-цепочки)', () => {
  it('два send → порядок в логе = порядок вызовов, ветки не перепутаны', async () => {
    const registry = new ChainRegistry(stateDir);
    const adapter = makeAdapter({
      chainHead: (k) => registry.current(k, 'telegram'),
      setChainHead: (k, id) => registry.nextHead(k, 'telegram', id),
    });

    await adapter.send({ text: 'отчёт агента A', sessionKey: 'sess-a' });
    await adapter.send({ text: 'отчёт агента B', sessionKey: 'sess-b' });
    // продолжение ветки A — reply на сообщение A
    await adapter.send({ text: 'follow-up A', sessionKey: 'sess-a' });

    const log = await getLog();
    expect(log).toHaveLength(3);
    expect(log[0]?.text).toContain('отчёт агента A'); // текст = `#short …` (подпись цепочки)
    expect(log[1]?.text).toContain('отчёт агента B');
    expect(log[2]?.text).toContain('follow-up A');
    // head'ы раздельные: follow-up A реплайит на msg A, head'ы независимы
    expect(log[0]?.reply_to_message).toBeNull();
    expect(log[1]?.reply_to_message).toBeNull();
    expect(log[2]?.reply_to_message).toBe(log[0]?.message_id);
    expect(registry.current('sess-a', 'telegram')).toBe(log[2]?.message_id);
    expect(registry.current('sess-b', 'telegram')).toBe(log[1]?.message_id);
  });
});

describe('TelegramAdapter — чанки длинного текста', () => {
  it('> textLimit режется на N чанков с reply-цепью и подписями (n/N)', async () => {
    const limit = 200; // effective = 190
    const registry = new ChainRegistry(stateDir);
    const adapter = makeAdapter({
      textLimit: limit,
      chainHead: (k) => registry.current(k, 'telegram'),
      setChainHead: (k, id) => registry.nextHead(k, 'telegram', id),
    });
    const longText = Array.from({ length: 8 }, (_, i) => `Абзац ${i}: ${'длина-строки '.repeat(12)}`).join('\n\n');
    const res = await adapter.send({ text: longText, sessionKey: 'sess-chunk', shortId: 'a3f' });

    const log = await getLog();
    expect(log.length).toBeGreaterThanOrEqual(3);
    const n = log.length;
    log.forEach((entry, i) => {
      expect(entry.text).toMatch(new RegExp(`#a3f \\(${i + 1}/${n}\\)`));
      // каждый чанк ≤ effective лимита (с запасом 5%)
      expect((entry.text ?? '').length).toBeLessThanOrEqual(Math.floor(limit * 0.95));
      if (i === 0) expect(entry.reply_to_message).toBeNull();
      else expect(entry.reply_to_message).toBe(log[i - 1]?.message_id);
    });
    expect(res.msgId).toBe(log[n - 1]?.message_id);
    expect(registry.current('sess-chunk', 'telegram')).toBe(log[n - 1]?.message_id);
  });
});

describe('TelegramAdapter — 429 retry_after', () => {
  it('429_once: ретрай с respect retry_after, сообщение доставлено', async () => {
    const retryAfterSec = 0.2;
    await post('/_scenario', { name: '429_once', retry_after: retryAfterSec });
    const adapter = makeAdapter();

    const t0 = Date.now();
    const res = await adapter.send({ text: 'после 429', sessionKey: 'sess-429' });
    const elapsed = Date.now() - t0;

    expect(res.msgId).toBeTypeOf('number');
    expect(elapsed).toBeGreaterThanOrEqual(retryAfterSec * 1000); // retry_after уважён (≥ sleep)
    const log = await getLog();
    expect(log).toHaveLength(1);
    expect(log[0]?.text?.endsWith('после 429')).toBe(true);
  });

  it('после восстановления getUpdates отвечает корректно', async () => {
    await post('/_scenario', { name: '429_once', retry_after: 0.05 });
    await post('/_inject', { update: { update_id: 3001, message: { message_id: 11, chat: { id: CHAT }, text: 'привет' } } });
    const adapter = makeAdapter();
    const inbound = await adapter.updates(); // первый getUpdates съедает 429 → ретрай → успех
    expect(inbound).toHaveLength(1);
    expect(inbound[0]?.text).toBe('привет');
  });
});

describe('TelegramAdapter — обрыв соединения (VPN)', () => {
  it('drop_connections: reconnect, offset персистится, апдейты без дублей и потерь', async () => {
    await post('/_scenario', { name: 'drop_connections', n: 2 });
    await post('/_inject', { update: { update_id: 2001, message: { message_id: 41, chat: { id: CHAT }, text: 'u1' } } });
    await post('/_inject', { update: { update_id: 2002, message: { message_id: 42, chat: { id: CHAT }, text: 'u2' } } });

    const adapter = makeAdapter();
    const first = await adapter.updates(); // 2 обрыва → internal retry → успех
    expect(first.map((i) => i.msgId)).toEqual([41, 42]); // ровно по одному разу
    expect(new Set(first.map((i) => i.chatId)).size).toBe(1);

    // offset ack: persisted = last update_id + 1; повторный poll ничего не повторяет
    const { readFileSync } = await import('node:fs');
    const persisted = JSON.parse(readFileSync(join(stateDir, 'tg-updates-offset.json'), 'utf8')) as { offset: number };
    expect(persisted.offset).toBe(2003);

    const second = await adapter.updates();
    expect(second).toHaveLength(0);

    // «переподключение» новым инстансом с тем же stateDir — offset грузится, дублей нет
    const restarted = makeAdapter();
    const third = await restarted.updates();
    expect(third).toHaveLength(0);
  });
});

describe('TelegramAdapter — inbound: reply на ask + callback', () => {
  it('reply_to_message → Inbound.replyToMsgId; callback a:<askId>:<data> декодируется', async () => {
    await post('/_inject', {
      update: {
        update_id: 4001,
        message: {
          message_id: 55,
          chat: { id: CHAT },
          from: { id: 777, first_name: 'User' },
          text: 'ответ пользователя',
          reply_to_message: { message_id: 40, text: '...' },
        },
      },
    });
    await post('/_inject', {
      update: {
        update_id: 4002,
        callback_query: {
          id: 'cbq-1',
          from: { id: 777, first_name: 'User' },
          message: { message_id: 42, chat: { id: CHAT } },
          data: 'a:ask-7:opt-2',
        },
      },
    });

    const adapter = makeAdapter();
    const inbound = await adapter.updates();
    expect(inbound).toHaveLength(2);

    const [msg, cb] = inbound;
    expect(msg?.channel).toBe('telegram');
    expect(msg?.replyToMsgId).toBe(40);
    expect(msg?.msgId).toBe(55);
    expect(msg?.author).toBe('User');

    expect(cb?.callbackData).toBe('a:ask-7:opt-2');
    const decoded = decodeCallbackData(cb?.callbackData ?? '');
    expect(decoded).toEqual({ askId: 'ask-7', data: 'opt-2' });
    // Task-30: id callback_query сохраняется в Inbound для answerCallbackQuery
    expect(cb?.callbackQueryId).toBe('cbq-1');
    expect(cb?.msgId).toBe(42);
  });
});

describe('Task-30 — answerCallbackQuery + editMessageReplyMarkup (адаптер)', () => {
  it('answerCallbackQuery → POST /bot<token>/answerCallbackQuery {callback_query_id, text}', async () => {
    const adapter = makeAdapter();
    await adapter.answerCallbackQuery('cbq-42', '✅');
    const log = await getLog();
    const ans = log.find((e) => e.type === 'callback_answer');
    expect(ans).toBeDefined();
    expect(ans?.callback_query_id).toBe('cbq-42');
    expect(ans?.text).toBe('✅');
  });

  it('answerCallbackQuery без text → поле отсутствует (без parse_mode)', async () => {
    const adapter = makeAdapter();
    await adapter.answerCallbackQuery('cbq-43');
    const log = await getLog();
    const ans = log.find((e) => e.type === 'callback_answer');
    expect(ans?.text).toBeNull(); // мок: fields.text ?? null
  });

  it('answerCallbackQuery text >200 симв → обрезка до 200 (cap ANSWER_CALLBACK_TEXT_MAX_CHARS)', async () => {
    const adapter = makeAdapter();
    const long = 'x'.repeat(ANSWER_CALLBACK_TEXT_MAX_CHARS + 100);
    await adapter.answerCallbackQuery('cbq-44', long);
    const log = await getLog();
    const ans = log.find((e) => e.type === 'callback_answer');
    expect(ans?.text).toHaveLength(ANSWER_CALLBACK_TEXT_MAX_CHARS);
  });

  it('editMessageReplyMarkup → {chat_id, message_id, reply_markup:{inline_keyboard:[]}}', async () => {
    const adapter = makeAdapter();
    await adapter.editMessageReplyMarkup(CHAT, 77);
    const log = await getLog();
    const edit = log.find((e) => e.type === 'markup_edit');
    expect(edit).toBeDefined();
    expect(edit?.chat_id).toBe(CHAT);
    expect(edit?.message_id).toBe(77);
    expect(edit?.inline_keyboard).toEqual([]);
  });

  it('editMessageReplyMarkup emptyKeyboard=false → reply_markup без inline_keyboard', async () => {
    const adapter = makeAdapter();
    await adapter.editMessageReplyMarkup(CHAT, 78, false);
    const log = await getLog();
    const edit = log.find((e) => e.type === 'markup_edit' && e.message_id === 78);
    expect(edit).toBeDefined();
    expect(edit?.inline_keyboard).toBeNull(); // мок: reply_markup?.inline_keyboard ?? null
  });
});

describe('TelegramAdapter — allowlist чатов', () => {
  it('апдейт из чужого chatId игнорируется (+лог ignored)', async () => {
    await post('/_inject', {
      update: { update_id: 5001, message: { message_id: 60, chat: { id: -100999 }, text: 'чужой чат' } },
    });
    await post('/_inject', {
      update: { update_id: 5002, message: { message_id: 61, chat: { id: CHAT }, text: 'свой чат' } },
    });

    const adapter = makeAdapter({ allowedChats: [CHAT] });
    const inbound = await adapter.updates();
    expect(inbound.map((i) => i.chatId)).toEqual([CHAT]); // чужой отфильтрован
    expect(warnings.join('\n') + '').toContain('ignored');
  });
});

describe('TelegramAdapter — file-mode', () => {
  it('asFile → sendDocument первым, затем lead-сообщение цепочкой на документ (R6#3: нет осиротевшего lead)', async () => {
    const filesDir = join(stateDir, 'files');
    const adapter = makeAdapter({ filesDir });
    const res = await adapter.send({
      text: 'Большой отчёт '.repeat(30),
      sessionKey: 'sess-file',
      shortId: 'f10',
      askId: 'ask-9',
      asFile: true,
    });

    const log = await getLog();
    expect(log).toHaveLength(2);
    // R6#3: документ отправляется ПЕРВЫМ; lead следует за успешным документом.
    const [doc, lead] = log;
    expect(doc?.type).toBe('document');
    expect(doc?.filename).toMatch(/^report-ask-9-/);
    expect((doc?.size ?? 0)).toBeGreaterThan(0);
    expect(doc?.reply_to_message).toBeNull(); // начало ветки (chain head пуст)
    expect(doc?.file_id).toMatch(/^mock-file-\d+$/);
    expect(lead?.type).toBe('message');
    expect((lead?.text ?? '').length).toBeLessThanOrEqual(Math.floor(4096 * 0.95));
    expect(lead?.reply_to_message).toBe(doc?.message_id); // lead цепочкой на документ
    // итоговый head/msgId — lead (последнее сообщение ветки)
    expect(res.msgId).toBe(lead?.message_id);
  });
});

describe('TelegramAdapter — кнопки и callback_data лимит', () => {
  it('inline_keyboard рендерится; длинная data обрезается до 64 байт с warn', async () => {
    const warns: string[] = [];
    const adapter = makeAdapter({ warn: (l) => warns.push(l), log: (l) => warns.push(l) });
    await adapter.send({
      text: 'выбор варианта',
      sessionKey: 'sess-btn',
      askId: 'ask-1',
      shortId: 'b1',
      buttons: [{ label: 'Да', data: 'x' }, { label: 'Нет', data: 'y'.repeat(80) }],
    });

    const log = await getLog();
    const kb = log[0]?.inline_keyboard as Array<Array<{ text: string; callback_data: string }>>;
    expect(kb?.[0]?.[0]?.callback_data).toBe('a:ask-1:x');
    const longBtn = kb?.[0]?.[1]?.callback_data ?? '';
    expect(Buffer.byteLength(longBtn, 'utf8')).toBeLessThanOrEqual(CALLBACK_DATA_MAX_BYTES);
    expect(longBtn.startsWith('a:ask-1:')).toBe(true);
    expect(warns.some((w) => w.includes('callback_data обрезан'))).toBe(true);
  });
});

describe('TelegramAdapter — прокси (unit)', () => {
  it('resolveProxy: unset env → direct', async () => {
    expect(await resolveProxy('TELEGRAM_PROXY', {})).toEqual({ mode: 'direct' });
    expect(await resolveProxy(undefined, { TELEGRAM_PROXY: 'http://p:1' })).toEqual({ mode: 'direct' });
  });

  it('resolveProxy: env задан → proxy url резолвится, транспорт конфигурируется', async () => {
    const res = await resolveProxy('TELEGRAM_PROXY', { TELEGRAM_PROXY: 'http://127.0.0.1:9' });
    expect(res.url).toBe('http://127.0.0.1:9');
    // undici может отсутствовать (не declared dep) → fallback-режим с warn; ProxyAgent — если установлен
    expect(['proxy-agent', 'proxy-undici-missing']).toContain(res.mode);
    if (res.mode === 'proxy-agent') expect(res.dispatcher).toBeDefined();

    const warns: string[] = [];
    const adapter = makeAdapter({ proxyEnv: 'TELEGRAM_PROXY', env: { TELEGRAM_PROXY: 'http://127.0.0.1:9' }, warn: (l) => warns.push(l) });
    const resolved = await adapter.initTransport();
    expect(adapter.proxy.url).toBe('http://127.0.0.1:9');
    expect(adapter.proxy.mode).toBe(resolved.mode);
    // в текущей среде undici не установлен → адаптер декларирует fallback и TODO в отчёте
    if (resolved.mode === 'proxy-undici-missing') {
      expect(warns.some((w) => w.includes('TODO(prod-proxy)'))).toBe(true);
    }
  });

  // R11#3: санитизация proxy URL в логах — ни userinfo, ни пароля.
  it('redactProxyUrl: host:port без userinfo; пароль скрыт; parse-error → <parse-error>', () => {
    expect(redactProxyUrl(undefined)).toBe('<unset>');
    expect(redactProxyUrl('http://127.0.0.1:9')).toBe('127.0.0.1:9');
    // userinfo (user:pass@host) не попадает в вывод
    const secret = redactProxyUrl('http://user:s3cret@proxy.example.com:8080');
    expect(secret).toBe('proxy.example.com:8080');
    expect(secret).not.toContain('s3cret');
    expect(secret).not.toContain('user');
    expect(secret).not.toContain('@');
    // невалидный URL → <parse-error>, исходник не утекает
    expect(redactProxyUrl('not a url %%')).toBe('<parse-error>');
    expect(redactProxyUrl('http://user:pw@host:notanumber')).toBe('<parse-error>');
  });
});

describe('TelegramAdapter — R5 фиксы (task-08a)', () => {
  it('#1 file-mode без filesDir → VALIDATION (молчаливая потеря файла закрыта)', async () => {
    const adapter = makeAdapter(); // filesDir намеренно не задан
    await expect(
      adapter.send({ text: 'Большой отчёт '.repeat(30), sessionKey: 'sess-nodir', asFile: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('filesDir') });
    expect(await getLog()).toHaveLength(0); // ни lead, ни документа не отправлено
  });

  it('#2 пустой/пробельный text → VALIDATION, запросов к API нет', async () => {
    const adapter = makeAdapter();
    for (const text of ['', '   ', '\n\t ']) {
      await expect(adapter.send({ text, sessionKey: 'sess-empty' })).rejects.toMatchObject({ code: 'VALIDATION' });
    }
    expect(await getLog()).toHaveLength(0);
  });

  it('#3 прокси: без initTransport send() сам поднимает прокси-транспорт (ленивый резолв)', async () => {
    const adapter = makeAdapter({ proxyEnv: 'TELEGRAM_PROXY', env: { TELEGRAM_PROXY: 'http://127.0.0.1:9' } });
    expect(adapter.proxy.mode).toBe('direct'); // до первого вызова транспорт ещё не резолвлен
    await adapter.send({ text: 'lazy proxy', sessionKey: 'sess-lazyproxy' });
    // ленивый резолв сработал: прокси-режим зафиксирован БЕЗ явного initTransport()
    expect(adapter.proxy.url).toBe('http://127.0.0.1:9');
    expect(['proxy-agent', 'proxy-undici-missing']).toContain(adapter.proxy.mode);
    expect(await getLog()).toHaveLength(1); // доставка в мок через baseUrl прошла
  });

  it('#4 502_once → транзиентный 5xx ретраится с backoff, успех после повторного sendMessage', async () => {
    await post('/_scenario', { name: '502_once' });
    const adapter = makeAdapter();
    const res = await adapter.send({ text: 'после 502', sessionKey: 'sess-502' });
    expect(res.msgId).toBeTypeOf('number');
    const log = await getLog();
    expect(log).toHaveLength(1); // ровно одна доставка — без дублей
    expect(log[0]?.text?.endsWith('после 502')).toBe(true);
    expect(warnings.some((w) => w.includes('HTTP 502'))).toBe(true); // warn о ретraе зафиксирован
  });

  it('#5 длинный askId (100 симв.) → callbackData ≤64 байта, валидный UTF-8, декодируется', async () => {
    const longAskId = 'я'.repeat(100); // 200 байт UTF-8: сам префикс `a:<askId>:` > 64B
    const adapter = makeAdapter();
    await adapter.send({
      text: 'выбор с длинным askId',
      sessionKey: 'sess-longask',
      askId: longAskId,
      shortId: 'la1',
      buttons: [{ label: 'Да', data: 'opt-value' }],
    });
    const log = await getLog();
    const kb = log[0]?.inline_keyboard as Array<Array<{ text: string; callback_data: string }>>;
    const cd = kb?.[0]?.[0]?.callback_data ?? '';
    expect(cd.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(cd, 'utf8')).toBeLessThanOrEqual(CALLBACK_DATA_MAX_BYTES);
    // валидный UTF-8 без битых суррогатных пар (round-trip через Buffer)
    expect(Buffer.from(cd, 'utf8').toString('utf8')).toBe(cd);
    // формат `a:<askId>:<data>` сохранён: askId непустой, данные усечены в остаток бюджета
    const decoded = decodeCallbackData(cd);
    expect(decoded).not.toBeNull();
    expect((decoded?.askId ?? '').length).toBeGreaterThan(0);
  });

  it('#5б суррогатная пара не рвётся при усечении data до лимита', async () => {
    const adapter = makeAdapter();
    // data из эмодзи (суррогатные пары, 4 байта/пара): усечка обязана резать по границам пар
    await adapter.send({
      text: 'эмодзи-кнопка',
      sessionKey: 'sess-surr',
      askId: 'ask-s',
      shortId: 's1',
      buttons: [{ label: 'Ok', data: '🚀'.repeat(30) }],
    });
    const log = await getLog();
    const kb = log[0]?.inline_keyboard as Array<Array<{ text: string; callback_data: string }>>;
    const cd = kb?.[0]?.[0]?.callback_data ?? '';
    expect(Buffer.byteLength(cd, 'utf8')).toBeLessThanOrEqual(CALLBACK_DATA_MAX_BYTES);
    expect(Buffer.from(cd, 'utf8').toString('utf8')).toBe(cd); // нет lone surrogates
    expect(decodedEmojiCheck(cd)).toBe(true);
  });
});

/** true, если в строке нет висящих суррогатов (каждый high имеет пару сразу после). */
function decodedEmojiCheck(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false; // lone low surrogate
    }
  }
  return true;
}
describe('Task-26 TelegramAdapter.markRead — sendChatAction typing (read-receipt)', () => {
  it('markRead(chatId) → sendChatAction(action=typing) на chat_id; замокан в _log', async () => {
    const adapter = makeAdapter();
    await expect(adapter.markRead(CHAT)).resolves.toBeUndefined();
    const log = await getLog();
    const action = log.find((e) => e.type === 'chat_action') as
      | { type: string; chat_id?: number | string; action?: string }
      | undefined;
    expect(action).toBeDefined();
    expect(String(action?.chat_id)).toBe(String(CHAT));
    expect(action?.action).toBe('typing');
  });

  it('ошибка API (недоступный baseUrl) → propagate наверх (retry нет — daemon логирует warn)', async () => {
    const adapter = makeAdapter({ baseUrl: 'http://127.0.0.1:1' }); // мёртвый порт → fetch reject
    await expect(adapter.markRead(CHAT)).rejects.toThrow();
  });

  it('ack НЕ использует ретрай-бюджет callApi: один HTTP-вызов на markRead', async () => {
    // 502-сценарий мок-бота бьёт только по getUpdates/sendMessage/sendDocument, поэтому
    // проверям косвенно: markRead на мок-боте = ровно один chat_action в логе после вызова.
    const adapter = makeAdapter();
    await adapter.markRead(CHAT);
    await adapter.markRead(CHAT);
    const log = await getLog();
    expect(log.filter((e) => e.type === 'chat_action')).toHaveLength(2);
  });
});

describe('TelegramAdapter — task-27 recipients (per-call override + captureIds)', () => {
  it('envelope.recipient переопределяет chat_id; chainHead/setChainHead получают recipient', async () => {
    const headsSeen: Array<{ sk: string; rec?: string | number }> = [];
    const moved: Array<{ sk: string; rec?: string | number }> = [];
    const registry = new ChainRegistry(stateDir);
    const adapter = makeAdapter({
      chainHead: (sk, rec) => {
        headsSeen.push({ sk, rec });
        return registry.current(sk, 'telegram', rec);
      },
      setChainHead: (sk, msgId, rec) => {
        moved.push({ sk, rec });
        registry.nextHead(sk, 'telegram', msgId, rec);
      },
    });
    await adapter.send({ text: 'вторая ветка', sessionKey: 's27', shortId: 'a27', recipient: -100999 });
    const log = await getLog();
    expect(log).toHaveLength(1);
    expect(log[0].chat_id).toBe(-100999); // override вместо legacy CHAT
    expect(headsSeen[0]).toEqual({ sk: 's27', rec: -100999 });
    expect(moved[0]?.rec).toBe(-100999);
    // head живёт в троичном ключе получателя
    expect(registry.current('s27', 'telegram', -100999)).toBe(log[0].message_id);
    expect(registry.current('s27', 'telegram')).toBeUndefined();
  });

  it('без envelope.recipient — legacy-поведение (chatId адаптера, 2-сегментный ключ)', async () => {
    const moved: Array<{ rec?: string | number }> = [];
    const registry = new ChainRegistry(stateDir);
    const adapter = makeAdapter({ setChainHead: (_sk, msgId, rec) => { moved.push({ rec }); registry.nextHead(_sk, 'telegram', msgId, rec); } });
    await adapter.send({ text: 'дефолт', sessionKey: 's27b', shortId: 'a27' });
    const log = await getLog();
    expect(log[0].chat_id).toBe(CHAT);
    expect(moved[0]?.rec).toBeUndefined();
    expect(registry.current('s27b', 'telegram')).toBe(log[0].message_id);
  });

  it('captureIds: апдейт из чужого chatId → onUnknownPeer(chatId, text), апдейт отброшен', async () => {
    await post('/_inject', {
      update: { update_id: 7101, message: { message_id: 70, chat: { id: -100999 }, text: 'кандидат пишет' } },
    });
    const captured: Array<{ peerId: string | number; text?: string }> = [];
    const adapter = makeAdapter({
      allowedChats: [CHAT],
      onUnknownPeer: (peerId, text) => captured.push({ peerId, text }),
    });
    const inbound = await adapter.updates();
    expect(inbound).toHaveLength(0);
    expect(captured).toEqual([{ peerId: -100999, text: 'кандидат пишет' }]);
  });

  it('captureIds-хук не зовётся, когда peer в allowlist', async () => {
    await post('/_inject', {
      update: { update_id: 7102, message: { message_id: 71, chat: { id: CHAT }, text: 'свой' } },
    });
    const captured: unknown[] = [];
    const adapter = makeAdapter({ allowedChats: [CHAT], onUnknownPeer: (p) => captured.push(p) });
    const inbound = await adapter.updates();
    expect(inbound.map((i) => i.chatId)).toEqual([CHAT]);
    expect(captured).toHaveLength(0);
  });
});

describe('Task-37 — forward-детект (forward_origin / forward_from / forward_sender_name)', () => {
  it('forward_origin → forwarded:true; текст сохранён как есть (БЕЗ ↪️-префикса)', async () => {
    await post('/_inject', {
      update: {
        update_id: 7201,
        message: {
          message_id: 80,
          chat: { id: CHAT },
          from: { id: 777, first_name: 'User' },
          text: 'пересланный текст',
          photo: [{ file_id: 'fwd_photo', file_unique_id: 'fp1' }],
          forward_origin: { type: 'chat', date: 1766540000 },
        },
      },
    });
    const adapter = makeAdapter();
    const inbound = await adapter.updates();
    expect(inbound).toHaveLength(1);
    expect(inbound[0].forwarded).toBe(true);
    // Контент форварда уже в usual полях — не трогаем; маркер отдельным полем
    expect(inbound[0].text).toBe('пересланный текст');
    expect(inbound[0].media).toHaveLength(1);
    expect(inbound[0].media![0]).toMatchObject({ kind: 'photo', fileId: 'fwd_photo' });
  });

  it('forward_from.id → forwardFrom = id', async () => {
    await post('/_inject', {
      update: {
        update_id: 7202,
        message: {
          message_id: 81,
          chat: { id: CHAT },
          text: 'вот так',
          forward_from: { id: 4242, first_name: 'Peer' },
        },
      },
    });
    const adapter = makeAdapter();
    const inbound = await adapter.updates();
    expect(inbound[0].forwarded).toBe(true);
    expect(inbound[0].forwardFrom).toBe(4242);
    expect(inbound[0].text).toBe('вот так');
  });

  it('anonymous: forward_sender_name → forwardFrom = имя (текст не меняется)', async () => {
    await post('/_inject', {
      update: {
        update_id: 7203,
        message: {
          message_id: 82,
          chat: { id: CHAT },
          text: 'анонимный форвард',
          forward_sender_name: 'Анонимус',
          forward_origin: { type: 'channel', date: 1 },
        },
      },
    });
    const adapter = makeAdapter();
    const inbound = await adapter.updates();
    expect(inbound[0].forwarded).toBe(true);
    expect(inbound[0].forwardFrom).toBe('Анонимус');
  });

  it('обычное сообщение → поля forwarded/forwardFrom отсутствуют', async () => {
    await post('/_inject', {
      update: { update_id: 7204, message: { message_id: 83, chat: { id: CHAT }, text: 'просто текст' } },
    });
    const adapter = makeAdapter();
    const inbound = await adapter.updates();
    expect(inbound[0].forwarded).toBeUndefined();
    expect(inbound[0].forwardFrom).toBeUndefined();
    expect(inbound[0].text).toBe('просто текст');
  });
});
