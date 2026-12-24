import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockVkApi } from './mock-vk-api.mjs';
import { VkAdapter } from '../src/channels/vk.js';
import { ChainRegistry } from '../src/core/chain.js';
import { TgNotifierError } from '../src/core/errors.js';

let mock: any;
let stateDir: string;
let filesDir: string;
/** Task-41: трекер адаптеров файла — updates()-тесты стартуют ленивый vk-io поллинг против
 *  мок-сервера; неостановленный адаптер предыдущего теста выгребал бы lp-очередь мока раньше
 *  текущего (гонка). afterEach гасит все поллеры. */
const liveAdapters: Array<{ stop: () => void }> = [];

function makeAdapter(overrides: Record<string, unknown> = {}) {
  const chain = new ChainRegistry(stateDir);
  const adapter = new VkAdapter({
    groupId: 12345,
    token: 'test-token',
    peerId: 12345,
    baseUrl: `${mock.baseUrl}/method/`,
    textLimit: 4000,
    chain,
    filesDir,
    backoffBaseMs: 5,
    ...overrides,
  } as any);
  liveAdapters.push(adapter);
  return adapter;
}

/** Task-41: инъекция message_new прямо в буфер адаптера (pushRawUpdate-шов) —
 *  детерминированно, без lp-цикла. Лп-путь через мок-сервер покрыт отдельным интеграционным тестом. */
function injectMessage(adapter: { pushRawUpdate: (u: Record<string, unknown>) => void }, overrides: Record<string, unknown> = {}) {
  adapter.pushRawUpdate({
    type: 'message_new',
    object: {
      message: {
        id: 42,
        peer_id: 12345,
        text: 'ответ пользователя',
        reply_id: 40,
        ...overrides,
      },
    },
  });
}

beforeAll(async () => {
  mock = new MockVkApi();
  await mock.start();
  stateDir = mkdtempSync(join(tmpdir(), 'vk-test-state-'));
  filesDir = mkdtempSync(join(tmpdir(), 'vk-test-files-'));
});

afterAll(async () => {
  await mock.close();
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(filesDir, { recursive: true, force: true });
});

beforeEach(() => {
  mock.reset();
});

afterEach(() => {
  for (const adapter of liveAdapters.splice(0)) {
    try { adapter.stop(); } catch { /* уже остановлен */ }
  }
});

describe('VkAdapter send', () => {
  it('sends a single message and logs peer/text', async () => {
    const adapter = makeAdapter();
    const res = await adapter.send({ text: 'привет', sessionKey: 'sess1', shortId: 'a3f' } as any);
    expect(res.msgId).toBeGreaterThan(0);
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    expect(log[0].text).toContain('привет');
    expect(log[0].peer_id).toBe('12345');
  });

  it('chunks long text with captions (n/N) and chains reply_to', async () => {
    const adapter = makeAdapter();
    const longText = Array.from({ length: 40 }, (_, i) => `строка ${i} ${'x'.repeat(120)}`).join('\n');
    const res = await adapter.send({ text: longText, sessionKey: 'sess2', shortId: 'b7q' } as any);
    const log = mock.logEntries();
    expect(log.length).toBeGreaterThan(1);
    for (const entry of log) {
      expect(entry.text).toMatch(/^#b7q \(\d+\/\d+\) /);
      expect(entry.text.length).toBeLessThanOrEqual(Math.floor(4000 * 0.95));
    }
    // цепочка: chunk N — reply на msgId chunk N-1
    for (let i = 1; i < log.length; i++) {
      expect(String(log[i].reply_to)).toBe(String(log[i - 1].id));
    }
    expect(res.msgId).toBeDefined();
  });

  it('chains the second send onto the first send via registry', async () => {
    const adapter = makeAdapter();
    await adapter.send({ text: 'первое сообщение', sessionKey: 'sess3', shortId: 'c1' } as any);
    await adapter.send({ text: 'второе сообщение', sessionKey: 'sess3', shortId: 'c2' } as any);
    const log = mock.logEntries();
    expect(log.length).toBe(2);
    // второе сообщение цепочно на первое (reply_to = msgId первого сообщения)
    expect(String(log[1].reply_to)).toBe(String(log[0].id));
  });

  it('builds valid keyboard JSON with action type text', async () => {
    const adapter = makeAdapter();
    await adapter.send({
      text: 'вопрос',
      buttons: [{ label: 'Да', data: 'yes' }, { label: 'Нет', data: 'no' }],
      sessionKey: 'sess4',
      shortId: 'k1',
    } as any);
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    const kb = log[0].keyboard;
    expect(kb).not.toBeNull();
    const parsed = typeof kb === 'string' ? JSON.parse(kb) : kb;
    // Task-25: default — чат-клавиатура {inline:false, one_time:true} (автоскрытие после клика)
    expect(parsed.inline).toBe(false);
    expect(parsed.one_time).toBe(true);
    expect(parsed.buttons).toHaveLength(2);
    expect(parsed.buttons[0][0].action.type).toBe('text');
    expect(parsed.buttons[0][0].action.label).toBe('Да');
    expect(parsed.buttons[1][0].action.label).toBe('Нет');
    // task-19: мок парсит keyboard JSON на стороне messages.send — ok + валидная структура
    expect(log[0].keyboard_parse).toBe('ok');
    expect(log[0].keyboard_shape).toBe('valid');
  });

  it('task-25: по умолчанию keyboard JSON = {inline:false, one_time:true} (чат-клавиатура с автоскрытием)', async () => {
    const adapter = makeAdapter();
    await adapter.send({
      text: 'вопрос с чат-клавиатурой',
      buttons: [{ label: 'Да', data: 'yes' }, { label: 'Нет', data: 'no' }],
      sessionKey: 'sess-kb-default25',
      shortId: 'k25d',
    } as any);
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    const parsed = typeof log[0].keyboard === 'string' ? JSON.parse(log[0].keyboard) : log[0].keyboard;
    expect(parsed.inline).toBe(false);
    expect(parsed.one_time).toBe(true);
    // мок парсит keyboard JSON — структура валидна для messages.send
    expect(log[0].keyboard_parse).toBe('ok');
    expect(log[0].keyboard_shape).toBe('valid');
  });

  it('task-25: inlineKeyboard:true → legacy {inline:true} БЕЗ one_time (one_time+inline = error 911)', async () => {
    const adapter = makeAdapter({ inlineKeyboard: true });
    await adapter.send({
      text: 'вопрос с legacy inline-клавиатурой',
      buttons: [{ label: 'Да', data: 'yes' }],
      sessionKey: 'sess-kb-inline25',
      shortId: 'k25i',
    } as any);
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    const parsed = typeof log[0].keyboard === 'string' ? JSON.parse(log[0].keyboard) : log[0].keyboard;
    expect(parsed.inline).toBe(true);
    expect('one_time' in parsed).toBe(false);
    expect(parsed.buttons).toHaveLength(1);
    expect(parsed.buttons[0][0].action.type).toBe('text');
  });

  it('task-25: обрезка кнопок >40 и рядов >10 с warn', async () => {
    const warnings: string[] = [];
    const adapter = makeAdapter({ warn: (l) => warnings.push(l) });
    // >40 кнопок: кап кнопок (40) + кап рядов (10, по одной кнопке в ряду) — оба warn'а
    const many = Array.from({ length: 45 }, (_, i) => ({ label: `b${i}`, data: String(i) }));
    await adapter.send({ text: 'много кнопок', buttons: many, sessionKey: 'sess-kb-cap25', shortId: 'k25c' } as any);
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    const parsed = typeof log[0].keyboard === 'string' ? JSON.parse(log[0].keyboard) : log[0].keyboard;
    expect(warnings.some((w) => w.includes('кнопок больше 40'))).toBe(true);
    expect(parsed.buttons.length).toBeLessThanOrEqual(40);
  });

  it('task-25: 12 кнопок → 12 рядов > 10 → обрезка до 10 с warn', async () => {
    const warnings: string[] = [];
    const adapter = makeAdapter({ warn: (l) => warnings.push(l) });
    const btns = Array.from({ length: 12 }, (_, i) => ({ label: `b${i}`, data: String(i) }));
    await adapter.send({ text: '12 кнопок', buttons: btns, sessionKey: 'sess-kb-rows25', shortId: 'k25r' } as any);
    const log = mock.logEntries();
    const parsed = typeof log[0].keyboard === 'string' ? JSON.parse(log[0].keyboard) : log[0].keyboard;
    expect(warnings.some((w) => w.includes('рядов клавиатуры больше 10'))).toBe(true);
    expect(parsed.buttons).toHaveLength(10);
  });

  it('R14/task-23: buildKeyboard обрезает label >40 до капа и warn-ит про обрезку и отброшенную data', async () => {
    const warnings: string[] = [];
    const adapter = makeAdapter({ warn: (l) => warnings.push(l) });
    const longLabel = 'x'.repeat(70);
    await adapter.send({
      text: 'кнопки с длинным label',
      buttons: [{ label: longLabel, data: 'yes' }, { label: 'Нет', data: '' }],
      sessionKey: 'sess-kb-trunc',
      shortId: 'kbt',
    } as any);
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    const kb = log[0].keyboard;
    const parsed = typeof kb === 'string' ? JSON.parse(kb) : kb;
    // форма: rows → [button] → action{type:'text'}; label обрезан до KEYBOARD_LABEL_MAX=40 (живая спецификация VK)
    expect(parsed.buttons).toHaveLength(2);
    expect(parsed.buttons[0][0].action.type).toBe('text');
    expect(parsed.buttons[0][0].action.label.length).toBe(40);
    expect(parsed.buttons[0][0].action.label).toBe(longLabel.slice(0, 40));
    expect(parsed.buttons[1][0].action.label).toBe('Нет');
    // warn на обрезку + ровно один warn про отброшенную data (у второй кнопки data пустая)
    expect(warnings.some((w) => w.includes('обрезано до 40'))).toBe(true);
    expect(warnings.filter((w) => w.includes('data кнопки отброшена'))).toHaveLength(1);
  });

  it('task-23: buildKeyboard кладёт payload {"a":askId,"d":data} в кнопку (основной путь)', async () => {
    const adapter = makeAdapter();
    await adapter.send({
      text: 'вопрос с payload',
      buttons: [{ label: 'Да', data: 'yes' }],
      askId: 'ask_abc123',
      sessionKey: 'sess-kb-payload',
      shortId: 'kbp',
    } as any);
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    const parsed = typeof log[0].keyboard === 'string' ? JSON.parse(log[0].keyboard) : log[0].keyboard;
    const action = parsed.buttons[0][0].action;
    expect(typeof action.payload).toBe('string');
    expect(JSON.parse(action.payload)).toEqual({ a: 'ask_abc123', d: 'yes' });
    expect(action.payload.length).toBeLessThanOrEqual(255);
    expect(action.payload.startsWith('{')).toBe(true);
    expect(action.payload.endsWith('}')).toBe(true);
  });

  it('task-23: payload >255 симв → warn + кнопка без payload (fallback на label-матч)', async () => {
    const warnings: string[] = [];
    const adapter = makeAdapter({ warn: (l) => warnings.push(l) });
    await adapter.send({
      text: 'длинная data',
      buttons: [{ label: 'Да', data: 'x'.repeat(300) }],
      askId: 'ask_long',
      sessionKey: 'sess-kb-longpayload',
      shortId: 'kblp',
    } as any);
    const log = mock.logEntries();
    const parsed = typeof log[0].keyboard === 'string' ? JSON.parse(log[0].keyboard) : log[0].keyboard;
    expect(parsed.buttons[0][0].action.payload).toBeUndefined();
    expect(warnings.some((w) => w.includes('payload') && w.includes('label-матч'))).toBe(true);
  });

  it('task-23: два send → разные монотонные random_id', async () => {
    const adapter = makeAdapter();
    await adapter.send({ text: 'random one', sessionKey: 'sess-rand', shortId: 'rd1' } as any);
    await adapter.send({ text: 'random two', sessionKey: 'sess-rand2', shortId: 'rd2' } as any);
    const log = mock.logEntries();
    expect(log).toHaveLength(2);
    const a = Number(log[0].random_id);
    const b = Number(log[1].random_id);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(0);
    expect(a).not.toBe(b);
    expect(b).toBeGreaterThanOrEqual(a); // монотонный счётчик (Date.now()*1000 + seq)
    expect(Number.isSafeInteger(a) && Number.isSafeInteger(b)).toBe(true);
  });

  it('retries on flood(9) and delivers the message', async () => {
    mock.scenario('flood', 1);
    const adapter = makeAdapter();
    const res = await adapter.send({ text: 'после flood', sessionKey: 'sess5', shortId: 'f1' } as any);
    expect(res.msgId).toBeGreaterThan(0);
    expect(mock.logEntries()).toHaveLength(1);
  });

  it('throws VALIDATION on empty/whitespace text', async () => {
    const adapter = makeAdapter();
    await expect(adapter.send({ text: '', sessionKey: 's-empty', shortId: 'e1' } as any)).rejects.toThrow(TgNotifierError);
    await expect(adapter.send({ text: '   \n\t  ', sessionKey: 's-empty2', shortId: 'e2' } as any)).rejects.toThrow(TgNotifierError);
    await expect(adapter.send({ text: '', sessionKey: 's-empty3', shortId: 'e3', asFile: true } as any)).rejects.toThrow(TgNotifierError);
    expect(mock.logEntries()).toHaveLength(0);
  });

  it('throws VALIDATION when messages.send returns no message.id (chunks)', async () => {
    mock.scenario('no_msg_id', 1);
    const adapter = makeAdapter();
    await expect(adapter.send({ text: 'без id', sessionKey: 's-noid', shortId: 'n1' } as any)).rejects.toThrow(/message\.id|id/i);
  });

  it('R14: 2xx с {"response": null} → VALIDATION «пустой ответ VK» (не mapError unknown)', async () => {
    mock.scenario('response_null', 1);
    const adapter = makeAdapter();
    await expect(
      adapter.send({ text: 'null response', sessionKey: 'sess-nullresp', shortId: 'nr0' } as any),
    ).rejects.toThrow(/пустой ответ VK/);
  });

  it('R14: извлекает msgId из числового response (реальная live-форма VK, task-17)', async () => {
    mock.numericResponse = true;
    const adapter = makeAdapter();
    const res = await adapter.send({ text: 'числовой response', sessionKey: 'sess-numresp', shortId: 'nr1' } as any);
    expect(mock.logEntries()).toHaveLength(1);
    // адаптер (sendMessageWithRetry) должен взять id из response-числа и вернуть его как msgId
    expect(Number(res.msgId)).toBe(Number(mock.logEntries()[0].id));
    expect(Number.isSafeInteger(Number(res.msgId))).toBe(true);
  });

  it('respects a large retry_after via injected sleep (mock-clock)', async () => {
    mock.scenario('flood', 1, { retry_after: 10 });
    const waits: number[] = [];
    const fakeSleep = async (ms: number) => { waits.push(ms); };
    const adapter = makeAdapter({ sleep: fakeSleep });
    const res = await adapter.send({ text: 'после большого flood', sessionKey: 'sess-flood2', shortId: 'f2' } as any);
    expect(res.msgId).toBeGreaterThan(0);
    expect(waits.length).toBeGreaterThanOrEqual(1);
    expect(waits[0]).toBeGreaterThanOrEqual(10000); // 10s retry_after уважен полностью
  });

  it('R6#2: сетевые ретраи не съедают flood-бюджет и наоборот (раздельные счётчики)', async () => {
    // 2 flood(9) + 2 сетевые ошибки (net_err-сценарий мока: обрыв сокета до ответа; vk-io
    // apiRetryLimit=0 → сбой доходит до retry-цикла адаптера) = 4 ретрая суммарно. При ОБЩЕМ
    // счётчике (лимит 3) send упал бы; при раздельных бюджетах (maxFloodRetries=3, maxNetworkRetries=3) — успех.
    mock.scenario('flood', 2);
    mock.scenario('net_err', 2);
    const waits: number[] = [];
    const adapter = makeAdapter({
      maxFloodRetries: 3,
      maxNetworkRetries: 3,
      sleep: async (ms: number) => { waits.push(ms); },
    });
    const res = await adapter.send({ text: 'после раздельных ретраев', sessionKey: 'sess-split-retry', shortId: 'sr1' } as any);
    expect(res.msgId).toBeGreaterThan(0);
    expect((mock as any).scenarios.net_err).toBe(0);
    expect(mock.logEntries()).toHaveLength(1); // ровно одна доставка — без дублей
    // обе backoff-цепочки сработали: flood ждёт ≥ backoffBaseMs, сетевой — экспоненциальный backoff
    expect(waits.length).toBeGreaterThanOrEqual(4);
  });
});

describe('VkAdapter form-urlencoded + peer sign (task-17 live)', () => {
  it('шлёт messages.send как form-urlencoded с параметром v=5.199', async () => {
    const adapter = makeAdapter();
    await adapter.send({ text: 'форма', sessionKey: 'sess-form', shortId: 'fm1' } as any);
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    expect(log[0].content_type).toContain('application/x-www-form-urlencoded');
    expect(log[0].api_version).toBe('5.199');
    // live-факт task-17/18: реальный VK messages.send принимает поле `message`, не `text`
    expect(log[0].message_field).toBe('message');
  });

  it('дефолтный peer_id = -groupId (VK-группы адресуются отрицательным peer_id)', async () => {
    const adapter = makeAdapter({ peerId: undefined });
    await adapter.send({ text: 'peer sign', sessionKey: 'sess-peer', shortId: 'ps1' } as any);
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    expect(log[0].peer_id).toBe('-12345');
  });

  it('явный peerId из конфига переопределяет знак по умолчанию', async () => {
    const adapter = makeAdapter({ peerId: '-2000000009' });
    await adapter.send({ text: 'override', sessionKey: 'sess-peer2', shortId: 'ps2' } as any);
    const log = mock.logEntries();
    expect(log[0].peer_id).toBe('-2000000009');
  });
});

describe('VkAdapter updates (task-41: drain буфера vk-io)', () => {
  it('drainит буфер message_new/message_event (pushRawUpdate-шов) → Inbound 1-в-1', async () => {
    const adapter = makeAdapter();
    injectMessage(adapter);
    adapter.pushRawUpdate({
      type: 'message_event',
      object: { user_id: 60638058, peer_id: 60638058, event_id: 'evt-d1', payload: '{"a":"ask_1","d":"go"}' },
    });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(2);
    expect(inbounds[0].channel).toBe('vk');
    expect(inbounds[0].msgId).toBe(42);
    expect(inbounds[1].callbackData).toBe('a:ask_1:go');
    // второй drain — буфер пуст (splice-семантика)
    expect(await adapter.updates()).toHaveLength(0);
  });

  it('maps message_new updates to Inbound with replyToMsgId', async () => {
    const adapter = makeAdapter();
    injectMessage(adapter);
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].channel).toBe('vk');
    expect(inbounds[0].chatId).toBe('12345');
    expect(inbounds[0].msgId).toBe(42);
    expect(String(inbounds[0].replyToMsgId)).toBe('40');
    expect(inbounds[0].text).toBe('ответ пользователя');
  });

  it('ignores non-message_new updates', async () => {
    const adapter = makeAdapter();
    adapter.pushRawUpdate({ type: 'message_del', object: { message: { id: 99, peer_id: 12345 } } });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(0);
  });

  it('R7#1: message_new с peer_id === \'\' → апдейт пропускается (пустой peer_id невалиден)', async () => {
    const adapter = makeAdapter();
    adapter.pushRawUpdate({ type: 'message_new', object: { message: { peer_id: '', id: 42, text: 'пустой peer' } } });
    injectMessage(adapter); // валидный апдейт рядом — батч не должен ломаться
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1); // только валидный; апдейт с пустым peer_id отброшен
    expect(inbounds[0].msgId).toBe(42);
  });

  it('R6#1: message_new без msg.id → пропускается с warn, без фейкового id 0', async () => {
    const warnings: string[] = [];
    const adapter = makeAdapter({ warn: (l) => warnings.push(l) });
    adapter.pushRawUpdate({ type: 'message_new', object: { message: { peer_id: 12345, text: 'без id' } } });
    injectMessage(adapter); // валидный апдейт рядом — батч не должен ломаться
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1); // только валидный, апдейт без id отброшен
    expect(inbounds[0].text).toBe('ответ пользователя');
    expect(warnings.some((w) => w.includes('msg.id'))).toBe(true);
  });

  it('task-23: message_new с payload {"a","d"} → callbackData в формате a:<askId>:<data>', async () => {
    const adapter = makeAdapter();
    injectMessage(adapter, { payload: '{"a":"x","d":"y"}' });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].callbackData).toBe('a:x:y');
    // текст сообщения сохраняется — label-матч остаётся возможным fallback'ом
    expect(inbounds[0].text).toBe('ответ пользователя');
  });

  it('task-23: legacy-payload строка «a:x:y» → callbackData как есть', async () => {
    const adapter = makeAdapter();
    injectMessage(adapter, { payload: 'a:x:y' });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].callbackData).toBe('a:x:y');
  });

  it('task-23: невалидный payload → молча ignore (без callbackData, апдейт остаётся сообщением)', async () => {
    const warnings: string[] = [];
    const adapter = makeAdapter({ warn: (l) => warnings.push(l) });
    injectMessage(adapter, { payload: 'not-a-payload' });
    injectMessage(adapter, { payload: '{"other":"x"}', id: 43 });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(2);
    expect(inbounds.every((ib) => ib.callbackData === undefined)).toBe(true);
    expect(warnings.filter((w) => w.includes('payload'))).toHaveLength(0);
  });

  it('task-23: message_event → Inbound.callbackData + eventId + peerId', async () => {
    const adapter = makeAdapter();
    adapter.pushRawUpdate({
      type: 'message_event',
      object: { user_id: 60638058, peer_id: 60638058, event_id: 'evt-9', payload: '{"a":"ask_1","d":"go"}' },
    });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].channel).toBe('vk');
    expect(inbounds[0].callbackData).toBe('a:ask_1:go');
    expect(inbounds[0].eventId).toBe('evt-9');
    expect(inbounds[0].peerId).toBe(60638058);
    expect(inbounds[0].msgId).toBe('evt-9');
    expect(inbounds[0].chatId).toBe('60638058');
  });

  it('task-24/R16#6: message_event с невалидным payload → пропущен с warn (до peer-маппинга)', async () => {
    const warnings: string[] = [];
    const adapter = makeAdapter({ warn: (l) => warnings.push(l) });
    adapter.pushRawUpdate({ type: 'message_event', object: { user_id: 1, peer_id: 1, event_id: 'e-bad', payload: 'чужой payload' } });
    injectMessage(adapter); // валидный апдейт рядом — батч не ломается
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].msgId).toBe(42);
    expect(warnings.some((w) => w.includes('payload') && w.includes('message_event'))).toBe(true);
  });

  it('task-23: answerEvent → messages.sendMessageEventAnswer со show_snackbar event_data', async () => {
    const adapter = makeAdapter();
    await adapter.answerEvent('evt-1', 60638058, -12345, 'Готово');
    const entry = mock.logEntries().find((e) => e.type === 'event_answer');
    expect(entry).toBeTruthy();
    expect(entry.event_id).toBe('evt-1');
    expect(String(entry.user_id)).toBe('60638058');
    expect(String(entry.peer_id)).toBe('-12345');
    const eventData = JSON.parse(String(entry.event_data));
    expect(eventData.type).toBe('show_snackbar');
    expect(eventData.text).toBe('Готово');
  });

  it('task-24/R16#3: message_callback — JSON-payload {a,d} → декодированный callbackData', async () => {
    const adapter = makeAdapter();
    adapter.pushRawUpdate({ type: 'message_callback', event_id: 'evt-1', object: { peer_id: 12345, payload: '{"a":"ask_9","d":"go"}' } });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].callbackData).toBe('a:ask_9:go');
    expect(inbounds[0].msgId).toBe('evt-1');
    expect(inbounds[0].chatId).toBe('12345');
  });

  it('task-24/R16#3: message_callback — legacy «a:x:y» проходит как есть; чужой payload → без callbackData', async () => {
    const adapter = makeAdapter();
    adapter.pushRawUpdate({ type: 'message_callback', event_id: 'e1', object: { peer_id: 1, payload: 'a:x:y' } });
    adapter.pushRawUpdate({ type: 'message_callback', event_id: 'e2', object: { peer_id: 2, payload: '{"button":"yes"}' } });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(2);
    expect(inbounds[0].callbackData).toBe('a:x:y');
    // R16#3: сырой payload больше НЕ отдаётся как callbackData
    expect(inbounds[1].callbackData).toBeUndefined();
  });

  it('task-21: message_callback без id → пропущен с warn', async () => {
    const warnings: string[] = [];
    const adapter = makeAdapter({ warn: (l) => warnings.push(l) });
    adapter.pushRawUpdate({ type: 'message_callback', object: { peer_id: 12345, payload: 'x' } });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(0);
    expect(warnings.some((w) => w.includes('message_callback'))).toBe(true);
  });

  it('task-41: ЛП-ПУТЬ через мок-сервер — vk-io поллинг (getLongPollServer→a_check) доставляет апдейты в drain', async () => {
    // Инъекция в lp-очередь мока; updates() стартует реальный vk-io поллинг против мока:
    // groups.getLongPollServer → server=/lp → a_check забирает очередь → буфер адаптера.
    // Устойчивость к гонке: last in-flight lp-запрос транспорта ПРЕДЫДУЩЕГО теста (общий мок-сервер
    // файла) может выгрести инъекцию себе перед первым a_check этого адаптера — ретрай до 3 попыток.
    const adapter = makeAdapter();
    try {
      let inbounds: any[] = [];
      for (let attempt = 0; attempt < 3 && inbounds.length === 0; attempt++) {
        mock.injectUpdate({ type: 'message_new', object: { message: { id: 700, peer_id: 12345, text: 'из lp-очереди' } } });
        mock.injectUpdate({
          type: 'message_event',
          object: { user_id: 60638058, peer_id: 60638058, event_id: 'evt-lp', payload: '{"a":"ask_lp","d":"x"}' },
        });
        // даём a_check-циклу адаптера забрать очередь до drain (после первого grace-окна
        // updates() не ждёт — семантика «drain как есть», как у поллера демона).
        await new Promise((resolve) => setTimeout(resolve, 80));
        inbounds = await adapter.updates();
      }
      expect(inbounds).toHaveLength(2);
      expect(inbounds[0].msgId).toBe(700);
      expect(inbounds[1].callbackData).toBe('a:ask_lp:x');
      expect(inbounds[1].eventId).toBe('evt-lp');
    } finally {
      adapter.stop();
    }
  }, 15_000);

  it('task-41: stop() → updates() отдаёт пустой батч и не блокируется (graceful shutdown)', async () => {
    const adapter = makeAdapter();
    adapter.stop();
    expect(await adapter.updates()).toEqual([]);
  });

  it('filters updates from non-allowlisted peers and warns via injected logger', async () => {
    const warnings: string[] = [];
    const adapter = makeAdapter({ allowedPeerIds: [12345], warn: (l) => warnings.push(l) });
    injectMessage(adapter, { peer_id: 99999 });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(0);
    expect(warnings.some((w) => w.includes('99999'))).toBe(true);
  });
});

describe('VkAdapter file-mode', () => {
  it('runs full docs pipeline: upload → docs.save → messages.send with doc attachment', async () => {
    const adapter = makeAdapter();
    const res = await adapter.send({
      text: 'большой отчёт\n' + 'y'.repeat(200),
      sessionKey: 'sess6',
      shortId: 'r1',
      asFile: true,
    } as any);
    expect(res.msgId).toBeGreaterThan(0);
    const log = mock.logEntries();
    const uploadEntry = log.find((e) => e.type === 'upload');
    const docEntry = log.find((e) => e.type === 'document');
    const msgEntry = log.find((e) => e.type === 'message');
    expect(uploadEntry).toBeDefined();
    expect(docEntry).toBeDefined();
    // task-35: docs.save зовётся с file-токеном из ответа upload (live-факт: server/hash больше нет)
    expect(docEntry.method).toBe('docs.save');
    expect(docEntry.file).toBe(uploadEntry.file);
    expect(docEntry.title).toBeTruthy();
    expect(String(docEntry.attachment)).toMatch(/^doc\d+_\d+$/);
    // цепочка в правильном порядке: upload → docs.save → message
    const order = [
      log.indexOf(uploadEntry),
      log.indexOf(docEntry),
      log.indexOf(msgEntry),
    ];
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);
    // attachment в messages.send совпадает с doc-id из ответа docs.save
    expect(msgEntry.attachment).toBe(docEntry.attachment);
    expect(msgEntry.text.length).toBeLessThanOrEqual(Math.floor(4000 * 0.95));
  });

  it('task-35: upload-ответ БЕЗ server (только file, live-форма) → пайплайн не падает', async () => {
    mock.scenario('upload_no_server', 1);
    const adapter = makeAdapter();
    const res = await adapter.send({
      text: 'live-форма upload\n' + 'w'.repeat(200),
      sessionKey: 'sess6ns',
      shortId: 'r1ns',
      asFile: true,
    } as any);
    expect(res.msgId).toBeGreaterThan(0);
    const log = mock.logEntries();
    expect(log.find((e) => e.type === 'upload')?.no_server).toBe(true);
    const docEntry = log.find((e) => e.type === 'document');
    expect(docEntry).toBeDefined();
    expect(docEntry.method).toBe('docs.save');
    expect(log.filter((e) => e.type === 'message')).toHaveLength(1);
  });

  it('task-35: attachment "doc{owner}_{id}" строится из ответа docs.save — owner=peer кейз', async () => {
    mock.docSaveOwnerId = 60638058; // live-факт results-35: owner_id ответа = peer/владелец диалога
    const adapter = makeAdapter();
    const res = await adapter.send({
      text: 'owner=peer\n' + 'p'.repeat(200),
      sessionKey: 'sess6op',
      shortId: 'r1op',
      asFile: true,
    } as any);
    expect(res.msgId).toBeGreaterThan(0);
    const log = mock.logEntries();
    const docEntry = log.find((e) => e.type === 'document');
    const msgEntry = log.find((e) => e.type === 'message');
    expect(docEntry.owner_id).toBe(60638058);
    expect(msgEntry.attachment).toBe(`doc60638058_${docEntry.doc_id}`);
  });

  it('task-35: attachment "doc{owner}_{id}" строится из ответа docs.save — owner=group кейз', async () => {
    mock.docSaveOwnerId = -184236323; // group-кейс: owner_id может вернуться группой
    const adapter = makeAdapter();
    const res = await adapter.send({
      text: 'owner=group\n' + 'g'.repeat(200),
      sessionKey: 'sess6og',
      shortId: 'r1og',
      asFile: true,
    } as any);
    expect(res.msgId).toBeGreaterThan(0);
    const log = mock.logEntries();
    const docEntry = log.find((e) => e.type === 'document');
    const msgEntry = log.find((e) => e.type === 'message');
    expect(docEntry.owner_id).toBe(-184236323);
    expect(msgEntry.attachment).toBe(`doc-184236323_${docEntry.doc_id}`);
  });

  it('throws VALIDATION when file-mode send returns no message.id', async () => {
    mock.scenario('no_msg_id', 1);
    const adapter = makeAdapter();
    await expect(adapter.send({
      text: 'большой отчёт\n' + 'z'.repeat(200),
      sessionKey: 'sess7',
      shortId: 'r2',
      asFile: true,
    } as any)).rejects.toThrow(/message\.id|id/i);
  });
});

describe('Task-26 VkAdapter.markRead — messages.markAsRead (live-форма community-токена)', () => {
  it('markRead(peer_id) → messages.markAsRead; мок логирует вызов и отвечает {response:1} без ошибки', async () => {
    const adapter = makeAdapter(); // дефолтный fetch → мок VK
    await expect(adapter.markRead(60638058)).resolves.toBeUndefined();
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    expect(log[0].type).toBe('mark_read');
    expect(String(log[0].peer_id)).toBe('60638058');
    expect(log[0].api_version).toBe('5.199');
  });

  it('task-41: параметры уходят form-body vk-io: peer_id + v=5.199 + access_token (мок их парсит)', async () => {
    const adapter = makeAdapter();
    await adapter.markRead('-2000000009');
    const log = mock.logEntries();
    expect(log).toHaveLength(1);
    expect(String(log[0].peer_id)).toBe('-2000000009');
    expect(log[0].api_version).toBe('5.199');
    expect(log[0].access_token).toBe('test-token');
  });

  it('ошибка VK (error_code 15) → propagate как VALIDATION (daemon логирует warn и продолжает)', async () => {
    // обёрнутая форма {error:{…}} → vk-io реджектит APIError{code:15} → mapError адаптера
    mock.markReadError = true;
    const adapter = makeAdapter();
    await expect(adapter.markRead(60638058)).rejects.toThrow(/VK/i);
  });
});

describe('VkAdapter — task-27 recipients (per-call override + captureIds)', () => {
  it('envelope.recipient переопределяет peer_id; head цепочки — троичный ключ', async () => {
    const chain = new ChainRegistry(stateDir);
    const adapter = new VkAdapter({
      groupId: 12345,
      token: 'test-token',
      baseUrl: `${mock.baseUrl}/method/`,
      chain,
      backoffBaseMs: 5,
    } as any);
    const res = await adapter.send({ text: 'в owner', sessionKey: 's27vk', shortId: 'a27', recipient: 60638058 } as any);
    expect(res.msgId).toBeGreaterThan(0);
    const log = mock.logEntries().filter((e: any) => e.type === 'message');
    expect(log[0].peer_id).toBe('60638058');
    expect(chain.current('s27vk', 'vk', 60638058)).toBe(res.msgId);
    expect(chain.current('s27vk', 'vk')).toBeUndefined(); // legacy-ключ не тронут
    // второй получатель — независимый head
    await adapter.send({ text: 'в group', sessionKey: 's27vk', shortId: 'a27', recipient: -12345 } as any);
    const log2 = mock.logEntries().filter((e: any) => e.type === 'message');
    expect(log2[1].peer_id).toBe('-12345');
    expect(chain.current('s27vk', 'vk', -12345)).toBeTruthy();
  });

  it('без envelope.recipient — legacy peerId адаптера', async () => {
    const adapter = makeAdapter();
    await adapter.send({ text: 'дефолт', sessionKey: 's27vk2', shortId: 'a27' } as any);
    const log = mock.logEntries().filter((e: any) => e.type === 'message');
    expect(log[0].peer_id).toBe('12345');
  });

  it('captureIds: апдейт из чужого peer → onUnknownPeer(peerId, text), апдейт отброшен', async () => {
    const captured: Array<{ peerId: string | number; text?: string }> = [];
    const adapter = makeAdapter({ allowedPeerIds: [12345], onUnknownPeer: (p, t) => captured.push({ peerId: p, text: t }) });
    injectMessage(adapter, { id: 90, peer_id: 999, text: 'кандидат пишет' });
    injectMessage(adapter, { id: 91, peer_id: 12345, text: 'свой' });
    const inbound = await adapter.updates();
    expect(inbound.map((i) => i.chatId)).toEqual(['12345']);
    expect(captured).toEqual([{ peerId: '999', text: 'кандидат пишет' }]);
  });
});

describe('Task-37: forwarded messages (vk fwd_messages)', () => {
  it('live-кейс 16975: fwd-only фото → ↪️-текст + media[] (макс. ширина) + forwarded/forwardFrom', async () => {
    const adapter = makeAdapter();
    injectMessage(adapter, {
      id: 16975,
      text: '',
      attachments: [],
      reply_id: undefined,
      fwd_messages: [
        { date: 1766540000, from_id: 555, text: 'Что тут', attachments: [mock.photoAttachment()] },
      ],
    });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1);
    // Пустой верхний text + непустые fwd → текст = собранный ↪️-контент (не пустая строка)
    expect(inbounds[0].text).toBe('↪️ Что тут');
    expect(inbounds[0].media).toHaveLength(1);
    expect(inbounds[0].media![0]!.kind).toBe('photo');
    expect(String(inbounds[0].media![0]!.url)).toContain('photo_x.jpg'); // макс. ширина
    expect(inbounds[0].forwarded).toBe(true);
    expect(inbounds[0].forwardFrom).toBe(555);
  });

  it('гибрид «переслал с подписью»: свой text сохраняется; вложения top-level + fwd собраны', async () => {
    const adapter = makeAdapter();
    injectMessage(adapter, {
      text: 'моя подпись',
      attachments: [mock.photoAttachment()],
      fwd_messages: [{ from_id: 5, text: '', attachments: [mock.photoAttachment()] }],
    });
    const inbounds = await adapter.updates();
    expect(inbounds[0].text).toBe('моя подпись'); // верхний text не подменяется ↪️-контентом
    expect(inbounds[0].media).toHaveLength(2); // разные photo id → оба вложения
    expect(inbounds[0].forwarded).toBe(true);
  });

  it('dedupe: одно и то же фото (identical id) top-level и внутри fwd → одно вложение', async () => {
    const samePhoto = mock.photoAttachment();
    const adapter = makeAdapter();
    injectMessage(adapter, {
      text: '',
      attachments: [samePhoto],
      fwd_messages: [{ from_id: 5, text: 'то же фото', attachments: [samePhoto] }],
    });
    const inbounds = await adapter.updates();
    expect(inbounds[0].media).toHaveLength(1);
    expect(inbounds[0].text).toBe('↪️ то же фото');
  });

  it('несколько fwd_messages подряд → ↪️-строки через перевод строки', async () => {
    const adapter = makeAdapter();
    injectMessage(adapter, {
      text: '',
      attachments: [],
      fwd_messages: [
        { from_id: 1, text: 'первое' },
        { from_id: 2, text: 'второе' },
        { from_id: 3 }, // без текста — не добавляет строку
      ],
    });
    const inbounds = await adapter.updates();
    expect(inbounds[0].text).toBe('↪️ первое\n↪️ второе');
    expect(inbounds[0].forwardFrom).toBe(1);
  });

  it('fwd с doc → media[] document (ownerId/docId) как у обычных входящих', async () => {
    const adapter = makeAdapter();
    injectMessage(adapter, {
      text: '',
      attachments: [],
      fwd_messages: [{ from_id: 5, text: 'файл', attachments: [mock.docAttachment()] }],
    });
    const inbounds = await adapter.updates();
    expect(inbounds[0].media).toHaveLength(1);
    expect(inbounds[0].media![0]!.kind).toBe('document');
    expect(inbounds[0].media![0]!.ownerId).toBe(mock.ownerId);
    expect(typeof inbounds[0].media![0]!.docId).toBe('number');
  });

  it('payload внутри форварда → callbackData декодирован как обычно', async () => {
    const adapter = makeAdapter();
    injectMessage(adapter, { text: 'клик', fwd_messages: [{ from_id: 5, payload: '{"a":"x","d":"y"}' }] });
    const inbounds = await adapter.updates();
    expect(inbounds[0].callbackData).toBe('a:x:y');
    expect(inbounds[0].forwarded).toBe(true);
  });

  it('обычное сообщение без fwd_messages → forwarded не выставлен', async () => {
    const adapter = makeAdapter();
    injectMessage(adapter);
    const inbounds = await adapter.updates();
    expect(inbounds[0].forwarded).toBeUndefined();
    expect(inbounds[0].forwardFrom).toBeUndefined();
  });
});

