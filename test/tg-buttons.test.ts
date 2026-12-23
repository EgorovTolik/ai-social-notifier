// test/tg-buttons.test.ts — Task-30: inline-кнопки TG.
// (1) спиннер гасится СРАЗУ после decode callbackData (deps.tgAck → до зеркал/wake);
// (2) при закрытии ask'а кнопки TG-сообщений скрываются editMessageReplyMarkup (known-published);
// (3) late-inbox (ask уже закрыт) → edit НЕ зовётся;
// (4) ошибки ack/edit → warn, flow не роняют.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionRegistry } from '../src/core/session.js';
import { ChainRegistry } from '../src/core/chain.js';
import { AskRegistry } from '../src/core/ask.js';
import { HistoryStore } from '../src/core/history.js';
import { validateConfig } from '../src/config.js';
import { processInbound, type InboundContext } from '../src/daemon.js';
import type { ToolsDeps, Wake } from '../src/mcp/tools.js';
import type { ChannelAdapter, ChannelCapabilities, Inbound, Outbound } from '../src/channels/types.js';

let dir: string;
let deps: ToolsDeps;
let logs: string[];
let warns: string[];
let tgAckCalls: Inbound[];
let tgAckThrows: boolean;
let tgAckRejects: boolean;
const events: string[] = [];

/** Дать микротаскам (fire-and-forget tgAck/wake) выполниться. */
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

function makeCtx(): InboundContext {
  return { deps, warnedNoShortId: new Set(), log: (l) => logs.push(l), warn: (l) => warns.push(l) };
}

/** Стаб TG-адаптера со шпионами answerCallbackQuery/editMessageReplyMarkup + send для зеркал. */
class StubTgAdapter implements ChannelAdapter {
  readonly name = 'telegram';
  private seq = 200;
  ackSpy: Array<{ id: string; text?: string }> = [];
  ackFails = false;
  editSpy: Array<{ chatId: string | number; msgId: string | number }> = [];
  editFails = false;

  capabilities(): ChannelCapabilities {
    return { buttons: true, nativeReply: true, edit: false, textLimit: 4096, fileUpload: true };
  }
  async send(_envelope: Outbound): Promise<{ msgId: number }> {
    events.push('send');
    return { msgId: ++this.seq };
  }
  async updates(): Promise<Inbound[]> {
    return [];
  }
  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    this.ackSpy.push({ id: callbackQueryId, text });
    if (this.ackFails) throw new Error('ack boom');
  }
  async editMessageReplyMarkup(chatId: string | number, messageId: string | number): Promise<void> {
    this.editSpy.push({ chatId, msgId: messageId });
    if (this.editFails) throw new Error('edit boom (message deleted?)');
  }
}

let tgAdapter: StubTgAdapter;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tg-buttons-'));
  logs = [];
  warns = [];
  tgAckCalls = [];
  tgAckThrows = false;
  tgAckRejects = false;
  events.length = 0;
  tgAdapter = new StubTgAdapter();
  const config = validateConfig({ stateDir: dir, channels: { telegram: { enabled: true, token: 't', chatId: -100777 } } });
  deps = {
    config,
    sessions: new SessionRegistry(dir),
    asks: new AskRegistry(dir),
    chain: new ChainRegistry(dir),
    history: new HistoryStore(dir, config.historyDir),
    adapters: new Map<string, ChannelAdapter>([['telegram', tgAdapter]]),
    wake: {
      default: 'intercom',
      intercomAvailable: async () => true,
      send: (_target, _message) => {
        events.push('wake');
        return true;
      },
    } as Wake,
    stateDir: dir,
  };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Завести session + ask с публикациями в TG (несколько получателей) + VK. */
function seedAskWithTgPubs(sessionTo = 'agent-btn') {
  deps.sessions.register(sessionTo, 'задача', 1000);
  const ask = deps.asks.create(sessionTo, { buttons: [{ label: 'Да', data: 'yes' }], now: 1100 });
  deps.asks.recordPublication(ask.askId, { channel: 'telegram', recipient: -100777, msgId: 11 });
  deps.asks.recordPublication(ask.askId, { channel: 'telegram', recipient: -200888, msgId: 12 });
  deps.asks.recordPublication(ask.askId, { channel: 'vk', recipient: 60638058, msgId: 21 });
  return ask;
}

describe('Task-30 — спиннер гасится при decode callbackData', () => {
  it('deps.tgAck вызван С РАЗУ после decode (до зеркал send / wake)', async () => {
    deps.tgAck = (inbound) => {
      events.push('tg-ack');
      tgAckCalls.push(inbound);
    };
    const ask = seedAskWithTgPubs();
    const inbound: Inbound = {
      channel: 'telegram', chatId: -100777, msgId: 11,
      callbackData: `a:${ask.askId}:yes`, callbackQueryId: 'cbq-1', author: 'user',
    };
    await processInbound(makeCtx(), inbound);
    await settle();
    expect(tgAckCalls).toHaveLength(1);
    expect(tgAckCalls[0]).toBe(inbound);
    // порядок: ack ПЕРВЫМ — до send (зеркало) и wake
    expect(events[0]).toBe('tg-ack');
    expect(deps.asks.get(ask.askId).state).toBe('answered');
  });

  it('путь по адаптеру: answerCallbackQuery(callbackQueryId, "✅") когда нет инъекции', async () => {
    const ask = seedAskWithTgPubs('agent-btn2');
    const inbound: Inbound = {
      channel: 'telegram', chatId: -100777, msgId: 11,
      callbackData: `a:${ask.askId}:yes`, callbackQueryId: 'cbq-2',
    };
    await processInbound(makeCtx(), inbound);
    await settle();
    expect(tgAdapter.ackSpy).toEqual([{ id: 'cbq-2', text: '✅' }]);
  });

  it('без callbackQueryId (reply/label/plain) → ack НЕ зовётся', async () => {
    seedAskWithTgPubs();
    await processInbound(makeCtx(), { channel: 'telegram', chatId: -100777, msgId: 99, replyToMsgId: 11, text: 'да' });
    await settle();
    expect(tgAdapter.ackSpy).toHaveLength(0);
  });

  it('ошибка tgAck (reject) → warn, маршрутизация/закрытие ask цела', async () => {
    deps.tgAck = () => Promise.reject(new Error('ack reject boom'));
    const ask = seedAskWithTgPubs('agent-btn3');
    await processInbound(makeCtx(), {
      channel: 'telegram', chatId: -100777, msgId: 11,
      callbackData: `a:${ask.askId}:yes`, callbackQueryId: 'cbq-3',
    });
    await settle();
    expect(warns.some((w) => w.includes('tg-ack') && w.includes('ack reject boom'))).toBe(true);
    expect(deps.asks.get(ask.askId).state).toBe('answered');
  });

  it('sync throw tgAck → warn, flow не падает', async () => {
    deps.tgAck = () => {
      throw new Error('ack sync boom');
    };
    const ask = seedAskWithTgPubs('agent-btn4');
    await processInbound(makeCtx(), {
      channel: 'telegram', chatId: -100777, msgId: 11,
      callbackData: `a:${ask.askId}:yes`, callbackQueryId: 'cbq-4',
    });
    expect(warns.some((w) => w.includes('tg-ack') && w.includes('ack sync boom'))).toBe(true);
    expect(deps.asks.get(ask.askId).state).toBe('answered');
  });
});

describe('Task-30 — скрытие кнопок после закрытия ask\'а', () => {
  it('клик по TG-кнопке → editMessageReplyMarkup на ВСЕХ published tg-msgIds ( VK не трогается)', async () => {
    const ask = seedAskWithTgPubs();
    await processInbound(makeCtx(), {
      channel: 'telegram', chatId: -100777, msgId: 11,
      callbackData: `a:${ask.askId}:yes`, callbackQueryId: 'cbq-5',
    });
    expect(tgAdapter.editSpy).toEqual([
      { chatId: -100777, msgId: 11 },
      { chatId: -200888, msgId: 12 },
    ]);
    expect(deps.asks.get(ask.askId).state).toBe('answered');
  });

  it('ответ через replyTo из VK (зеркало TG-кнопок ask\'а) → edit зовётся тоже', async () => {
    const ask = seedAskWithTgPubs('agent-btn5');
    await processInbound(makeCtx(), { channel: 'vk', chatId: 60638058, msgId: 21, replyToMsgId: 21, text: 'Да' });
    // msgId 21 — vk-публикация; replyTo 21 матчит ask через publishedMsgIds → закрытие + скрытие TG-кнопок
    expect(deps.asks.get(ask.askId).state).toBe('answered');
    expect(tgAdapter.editSpy.map((e) => e.msgId)).toEqual([11, 12]);
  });

  it('late-inbox (ask уже закрыт заранее) → edit НЕ зовётся (known-published)', async () => {
    const ask = seedAskWithTgPubs('agent-late');
    deps.asks.answer(ask.askId, 1200); // закрыт ДО входящего
    await processInbound(makeCtx(), {
      channel: 'telegram', chatId: -100777, msgId: 11,
      callbackData: `a:${ask.askId}:yes`, callbackQueryId: 'cbq-6',
    });
    await settle();
    expect(tgAdapter.editSpy).toHaveLength(0);
    expect(logs.some((l) => l.includes('late-ответ'))).toBe(true);
    // спиннер при этом всё равно гасится (decode состоялся)
    expect(tgAdapter.ackSpy).toEqual([{ id: 'cbq-6', text: '✅' }]);
  });

  it('ошибка edit → warn по каждому сообщению, continue + flow цела', async () => {
    tgAdapter.editFails = true;
    const ask = seedAskWithTgPubs('agent-editfail');
    await processInbound(makeCtx(), {
      channel: 'telegram', chatId: -100777, msgId: 11,
      callbackData: `a:${ask.askId}:yes`, callbackQueryId: 'cbq-7',
    });
    await settle();
    // оба сообщения попробовали edit, оба упали с warn
    expect(tgAdapter.editSpy).toHaveLength(2);
    expect(warns.filter((w) => w.includes('hide-buttons') && w.includes('edit boom'))).toHaveLength(2);
    expect(deps.asks.get(ask.askId).state).toBe('answered');
    expect(logs.some((l) => l.includes(`ask ${ask.askId} answered`))).toBe(true);
  });

  it('legacy-ask без publishedMsgIds → edit по channelMsgIds.telegram с default-chat из конфига', async () => {
    deps.sessions.register('agent-legacy', 'задача', 1000);
    const ask = deps.asks.create('agent-legacy', { now: 1100 });
    deps.asks.setChannelMsgId(ask.askId, 'telegram', 33);
    await processInbound(makeCtx(), {
      channel: 'telegram', chatId: -100777, msgId: 33, replyToMsgId: 33, text: 'да',
    });
    expect(tgAdapter.editSpy).toEqual([{ chatId: -100777, msgId: 33 }]);
  });
});