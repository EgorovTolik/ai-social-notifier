// test/inbound.test.ts — юнит processInbound (task-21): VK button-label match + intercom-wake.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AskRegistry } from '../src/core/ask.js';
import { ChainRegistry } from '../src/core/chain.js';
import { SessionRegistry } from '../src/core/session.js';
import { HistoryStore, taskSlug } from '../src/core/history.js';
import { validateConfig } from '../src/config.js';
import { processInbound, type InboundContext } from '../src/daemon.js';
import { handleTgAsk, type ToolsDeps, type Wake } from '../src/mcp/tools.js';
import type { ChannelAdapter, ChannelCapabilities, Inbound, Outbound } from '../src/channels/types.js';

let dir: string;
let deps: ToolsDeps;
let wakeCalls: Array<{ target: string; message: string }>;
let logs: string[];
let warns: string[];

function makeCtx(): InboundContext {
  return { deps, warnedNoShortId: new Set(), log: (l) => logs.push(l), warn: (l) => warns.push(l) };
}

/** Завести ask с кнопкой на канале vk + цепочку сессии (кандидат label-матча). */
function seedAsk(opts: { sessionTo?: string; label?: string; data?: string; now?: number } = {}) {
  const sessionTo = opts.sessionTo ?? 'agent-1';
  const reg = deps.sessions.register(sessionTo, 'задача', 1000);
  expect(reg.ok).toBe(true);
  const ask = deps.asks.create(sessionTo, {
    buttons: [{ label: opts.label ?? '✅ Да, работает', data: opts.data ?? 'yes' }],
    now: opts.now ?? 1100,
  });
  deps.asks.setChannelMsgId(ask.askId, 'vk', 50);
  deps.chain.nextHead(sessionTo, 'vk', 50);
  return ask;
}

/** Минимальный VK-адаптер для handleTgAsk в юнит-тестах label-cutoff (R16#4). */
class StubVkAdapter implements ChannelAdapter {
  readonly name = 'vk';
  private seq = 100;
  capabilities(): ChannelCapabilities {
    return { buttons: true, nativeReply: true, edit: false, textLimit: 4000, fileUpload: false };
  }
  async send(_envelope: Outbound): Promise<{ msgId: number }> {
    return { msgId: ++this.seq };
  }
  async updates(): Promise<Inbound[]> {
    return [];
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'inbound-'));
  const config = validateConfig({ stateDir: dir });
  wakeCalls = [];
  logs = [];
  warns = [];
  deps = {
    config,
    sessions: new SessionRegistry(dir),
    asks: new AskRegistry(dir),
    chain: new ChainRegistry(dir),
    history: new HistoryStore(dir, config.historyDir),
    adapters: new Map<string, ChannelAdapter>(),
    wake: {
      default: 'poll',
      intercomAvailable: async () => true,
      send: (target, message) => {
        wakeCalls.push({ target, message });
      },
    } as Wake,
    stateDir: dir,
  };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('processInbound — VK button-label match (task-21 #2c)', () => {
  it("label кнопки ПЕНДИНГОВОГО ask'а → ask закрыт, история + wake с [ask <id>]", async () => {
    const ask = seedAsk();
    await processInbound(makeCtx(), {
      channel: 'vk',
      chatId: '60638058',
      msgId: 77,
      text: '  ✅ Да, работает  ', // trim на входе
    });
    expect(deps.asks.get(ask.askId).state).toBe('answered');
    expect(logs.some((l) => l.includes(`ask ${ask.askId} answered via VK button-label match`))).toBe(true);

    // история: user-запись с label (data доступна агенту через ask registry/кнопки)
    const entries = deps.history.readAsk(taskSlug('задача'), ask.askId);
    const userEntry = entries.find((e) => e.from === 'user');
    expect(userEntry?.text).toBe('✅ Да, работает');

    // wake: target = sessionKey (fallback), формат из спеки
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0].target).toBe('agent-1');
    expect(wakeCalls[0].message).toContain('(vk)');
    expect(wakeCalls[0].message).toContain('✅ Да, работает');
    expect(wakeCalls[0].message).toContain(`[ask ${ask.askId}]`);
    expect(wakeCalls[0].message).toContain('session_to=agent-1');
    // Task-38: ack-first инструкция в конце wake-текста
    expect(wakeCalls[0].message).toContain('⚡ Инструктаж');
    expect(wakeCalls[0].message).toContain('tg_send');
  });

  it('negative: label не совпал → plain-inbox (ask остаётся pending, wake без [ask])', async () => {
    const ask = seedAsk();
    await processInbound(makeCtx(), { channel: 'vk', chatId: '60638058', msgId: 78, text: 'совсем другой текст' });
    expect(deps.asks.get(ask.askId).state).toBe('pending');
    expect(logs.some((l) => l.includes('plain inbound'))).toBe(false); // цепочка есть → inbox, не skip
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0].message).not.toContain('[ask ');
    expect(wakeCalls[0].message).toContain('совсем другой текст');
    // Task-38: инструкция и в wake после plain-inbox
    expect(wakeCalls[0].message).toContain('⚡ Инструктаж');
  });

  it('negative: нет ПЕНДИНГОВЫХ кнопок на канале → inbox; закрытый ask с тем же label не матчится', async () => {
    const ask = seedAsk({ label: 'Да', data: 'yes' });
    deps.asks.answer(ask.askId, 1200); // тот же label, но ask уже answered
    await processInbound(makeCtx(), { channel: 'vk', chatId: '60638058', msgId: 79, text: 'Да' });
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0].message).not.toContain('[ask ');
  });

  it('label-матч отсёкся без цепочки сессии этого канала (sessionOk)', async () => {
    // ask опубликован на vk, но chain.nextHead НЕ вызывали → сессия не кандидат
    deps.sessions.register('agent-lonely', 'задача', 1000);
    const ask = deps.asks.create('agent-lonely', { buttons: [{ label: 'Да', data: 'yes' }], now: 1100 });
    deps.asks.setChannelMsgId(ask.askId, 'vk', 50);
    await processInbound(makeCtx(), { channel: 'vk', chatId: '60638058', msgId: 80, text: 'Да' });
    expect(deps.asks.get(ask.askId).state).toBe('pending');
    expect(logs.some((l) => l.includes('plain inbound (vk) не привязан'))).toBe(true);
  });

  it('R16#5: TG-текст, равный label кнопки → ask остаётся pending (label-матч только для vk)', async () => {
    deps.sessions.register('agent-tg', 'задача tg', 1000);
    const ask = deps.asks.create('agent-tg', { buttons: [{ label: '✅ Да, работает', data: 'yes' }], now: 1100 });
    deps.asks.setChannelMsgId(ask.askId, 'telegram', 60);
    deps.chain.nextHead('agent-tg', 'telegram', 60);
    await processInbound(makeCtx(), { channel: 'telegram', chatId: '7', msgId: 61, text: '✅ Да, работает' });
    // R16#5: в TG реальный клик = callbackData; ручной ввод text==label ask НЕ закрывает
    expect(deps.asks.get(ask.askId).state).toBe('pending');
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0].message).not.toContain('[ask '); // plain-inbox, не ответ на ask
  });

  it('R16#4: кнопка 50 симв — registry хранит обрезанный label; клик текстом обрезанного label матчит и закрывает ask', async () => {
    deps.sessions.register('agent-long', 'задача long', 1000);
    deps.config.defaultChannels = ['vk'];
    deps.adapters.set('vk', new StubVkAdapter());
    const longLabel = 'L'.repeat(50);
    const res = await handleTgAsk(deps, {
      text: 'длинный label?',
      session_to: 'agent-long',
      task: 'задача long',
      buttons: [{ label: longLabel, data: 'yes' }],
    });
    expect(res.isError).toBeFalsy();
    const askId = (res.structuredContent as { askId: string }).askId;
    // R16#4: в Ask Registry уже обрезанный label (синхронно с клавиатурой VK ≤40)
    expect(deps.asks.get(askId).buttons![0].label).toBe('L'.repeat(40));
    deps.chain.nextHead('agent-long', 'vk', 101);
    // клик текстом ОБРЕЗАННОГО label (форма, которую реально отправляет клавиатура)
    await processInbound(makeCtx(), { channel: 'vk', chatId: '60638058', msgId: 120, text: 'L'.repeat(40) });
    expect(deps.asks.get(askId).state).toBe('answered');
    expect(logs.some((l) => l.includes(`ask ${askId} answered via VK button-label match`))).toBe(true);
  });

  it('R16#2: message_event (eventId) закрывает ask, но head цепочки НЕ двигается; history — eventIds', async () => {
    const ask = seedAsk();
    await processInbound(makeCtx(), {
      channel: 'vk',
      chatId: '60638058',
      msgId: 'evt-9', // message_event: msgId = String(event_id), НЕ id сообщения
      eventId: 'evt-9',
      peerId: 60638058,
      callbackData: `a:${ask.askId}:yes`,
    });
    expect(deps.asks.get(ask.askId).state).toBe('answered');
    // head цепочки остался прежним — event_id не двигает reply-цепочку
    expect(deps.chain.current('agent-1', 'vk')).toBe(50);
    const entries = deps.history.readAsk(taskSlug('задача'), ask.askId);
    const userEntry = entries.find((e) => e.from === 'user');
    expect(userEntry?.eventIds).toEqual(['evt-9']);
    expect(userEntry?.msgIds).toBeUndefined();
    expect(wakeCalls.some((w) => w.message.includes(`[ask ${ask.askId}]`))).toBe(true);
  });

  it('R16#2: plain-inbox с eventId — head цепочки НЕ двигается; history — eventIds', async () => {
    seedAsk();
    await processInbound(makeCtx(), { channel: 'vk', chatId: '60638058', msgId: 'evt-5', eventId: 'evt-5' });
    expect(deps.chain.current('agent-1', 'vk')).toBe(50);
    const entries = deps.history.readSession(taskSlug('задача'));
    const evEntry = entries.find((e) => e.eventIds !== undefined);
    expect(evEntry?.eventIds).toEqual(['evt-5']);
    expect(evEntry?.msgIds).toBeUndefined();
  });
});

describe('processInbound — intercom wake (task-21 #5/#6)', () => {
  it('wake при plain inbound; target = sessionWakeName записи сессии (первый в fallback-цепочке)', async () => {
    deps.sessions.register('agent-2', 'задача', 1000);
    const rec = deps.sessions.get('agent-2')!;
    rec.sessionWakeName = 'wake-x';
    deps.config.wake.sessionName = 'cfg-wake';
    deps.chain.nextHead('agent-2', 'vk', 5);
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 90, text: 'привет' });
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0].target).toBe('wake-x');
  });

  it('fallback-цепочка: без sessionWakeName → wake.sessionName; без него → sessionKey', async () => {
    deps.sessions.register('agent-3', 'задача', 1000);
    deps.config.wake.sessionName = 'cfg-wake';
    deps.chain.nextHead('agent-3', 'vk', 5);
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 91, text: 'хелло' });
    expect(wakeCalls.at(-1)?.target).toBe('cfg-wake');

    deps.config.wake.sessionName = undefined;
    deps.chain.nextHead('agent-3', 'vk', 6);
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 92, text: 'хелло 2' });
    expect(wakeCalls.at(-1)?.target).toBe('agent-3');
  });

  it('text обрезается до 200 символов в wake-сообщении', async () => {
    deps.sessions.register('agent-4', 'задача', 1000);
    deps.chain.nextHead('agent-4', 'vk', 5);
    const long = 'д'.repeat(300);
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 93, text: long });
    expect(wakeCalls.at(-1)?.message).toContain('д'.repeat(200));
    expect(wakeCalls.at(-1)?.message).not.toContain('д'.repeat(201));
  });

  it('ошибка send (sync throw) не роняет handleInbound — только warn', async () => {
    seedAsk();
    deps.wake.send = () => {
      throw new Error('spawn boom');
    };
    await expect(
      processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 94, text: '✅ Да, работает' }),
    ).resolves.toBeUndefined();
    expect(deps.asks.get(Object.keys(deps.asks.all())[0]).state).toBe('answered');
    expect(warns.some((w) => w.includes('wake send threw'))).toBe(true);
  });

  it('ошибка send (async reject) не роняет handleInbound — warn в микротаске', async () => {
    seedAsk();
    deps.wake.send = () => Promise.reject(new Error('intercom down'));
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 95, text: '✅ Да, работает' });
    await new Promise((r) => setImmediate(r)); // дать микротаске catch'а выполниться
    expect(warns.some((w) => w.includes('wake send failed'))).toBe(true);
  });

  it('без sender (wake.send отсутствует) — processInbound работает тихо', async () => {
    delete (deps.wake as Partial<Wake>).send;
    deps.sessions.register('agent-5', 'задача', 1000);
    deps.chain.nextHead('agent-5', 'vk', 5);
    await expect(
      processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 96, text: 'тишина' }),
    ).resolves.toBeUndefined();
    expect(warns).toHaveLength(0);
  });
});
describe('processInbound — Task-37: пересланное сообщение (forwarded)', () => {
  it('fwd с текстом == label кнопки → ask НЕ закрывается; history forwarded:true; head не двигается', async () => {
    const ask = seedAsk();
    await processInbound(makeCtx(), {
      channel: 'vk',
      chatId: '60638058',
      msgId: 130,
      text: '✅ Да, работает',
      forwarded: true,
      forwardFrom: 555,
    });
    // label-матч fwd игнорирует — ask остаётся pending
    expect(deps.asks.get(ask.askId).state).toBe('pending');
    // head reply-цепочки fwd не двигает
    expect(deps.chain.current('agent-1', 'vk')).toBe(50);
    // history user-запись несёт маркер (tg_check.inbox[] рендерит те же поля)
    const entries = deps.history.readSession(taskSlug('задача'));
    const userEntry = entries.find((e) => e.from === 'user');
    expect(userEntry?.forwarded).toBe(true);
    expect(userEntry?.forwardFrom).toBe(555);
    expect(wakeCalls.at(-1)?.message).not.toContain('[ask ');
  });

  it('fwd с replyToMsgId на ask → тоже plain-inbox (пересланное — не ответ на ask)', async () => {
    const ask = seedAsk();
    await processInbound(makeCtx(), {
      channel: 'vk',
      chatId: '60638058',
      msgId: 131,
      text: '↪️ чужое сообщение',
      replyToMsgId: 50, // id публикации ask'а
      forwarded: true,
    });
    expect(deps.asks.get(ask.askId).state).toBe('pending');
    expect(wakeCalls.at(-1)?.message).not.toContain(`[ask ${ask.askId}]`);
    const entries = deps.history.readSession(taskSlug('задача'));
    const userEntry = entries.find((e) => e.msgIds?.includes(131));
    expect(userEntry?.forwarded).toBe(true);
  });

  it('fwd с payload/callbackData обрабатывается как обычно (payload в форварде — редкий случай)', async () => {
    const ask = seedAsk();
    await processInbound(makeCtx(), {
      channel: 'vk',
      chatId: '60638058',
      msgId: 'evt-77',
      eventId: 'evt-77',
      callbackData: `a:${ask.askId}:yes`,
      forwarded: true,
    });
    expect(deps.asks.get(ask.askId).state).toBe('answered');
    expect(wakeCalls.some((w) => w.message.includes(`[ask ${ask.askId}]`))).toBe(true);
  });

  it('обычное сообщение без fwd → history-запись без полей forwarded/forwardFrom', async () => {
    deps.sessions.register('agent-fwd0', 'задача', 1000);
    deps.chain.nextHead('agent-fwd0', 'vk', 5);
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 140, text: 'привет' });
    const entries = deps.history.readSession(taskSlug('задача'));
    const userEntry = entries.find((e) => e.from === 'user' && e.text === 'привет');
    expect(userEntry?.forwarded).toBeUndefined();
    expect(userEntry?.forwardFrom).toBeUndefined();
  });
});
