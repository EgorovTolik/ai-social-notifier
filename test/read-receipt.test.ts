// test/read-receipt.test.ts — Task-26: ack «прочитано» ПОСЛЕ успешной доставки агенту.
// Семантика: wake.resolve(true)/void → ack; wake resolve(false)/reject/throw → NO ack;
// ошибка самого ack не ломает flow; per-channel config off → нет вызова;
// late-inbox без цепочки → wake не звался → ack не нужен.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AskRegistry } from '../src/core/ask.js';
import { ChainRegistry } from '../src/core/chain.js';
import { SessionRegistry } from '../src/core/session.js';
import { HistoryStore } from '../src/core/history.js';
import { validateConfig } from '../src/config.js';
import { processInbound, type InboundContext } from '../src/daemon.js';
import type { ToolsDeps, Wake } from '../src/mcp/tools.js';
import type { ChannelAdapter, ChannelCapabilities, Inbound, Outbound } from '../src/channels/types.js';

let dir: string;
let deps: ToolsDeps;
let logs: string[];
let warns: string[];
let markReadCalls: Array<{ channel: string; inbound: Inbound }>;
let markReadThrows: boolean;
let markReadRejects: boolean;

/** Дать микротаскам (Promise.resolve(sender).then) выполниться. */
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

function makeCtx(): InboundContext {
  return { deps, warnedNoShortId: new Set(), log: (l) => logs.push(l), warn: (l) => warns.push(l) };
}

/** Завести ask на vk + цепочку сессии (ветка «ответ на ask»). */
function seedAsk(sessionTo = 'agent-1') {
  const reg = deps.sessions.register(sessionTo, 'задача', 1000);
  expect(reg.ok).toBe(true);
  const ask = deps.asks.create(sessionTo, { buttons: [{ label: 'Да', data: 'yes' }], now: 1100 });
  deps.asks.setChannelMsgId(ask.askId, 'vk', 50);
  deps.chain.nextHead(sessionTo, 'vk', 50);
  return ask;
}

class StubVkAdapter implements ChannelAdapter {
  readonly name = 'vk';
  private seq = 100;
  markReadSpy: Array<string | number> = [];
  capabilities(): ChannelCapabilities {
    return { buttons: true, nativeReply: true, edit: false, textLimit: 4000, fileUpload: false };
  }
  async send(_envelope: Outbound): Promise<{ msgId: number }> {
    return { msgId: ++this.seq };
  }
  async updates(): Promise<Inbound[]> {
    return [];
  }
  async markRead(targetId: string | number): Promise<void> {
    this.markReadSpy.push(targetId);
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'receipt-'));
  const config = validateConfig({ stateDir: dir });
  logs = [];
  warns = [];
  markReadCalls = [];
  markReadThrows = false;
  markReadRejects = false;
  deps = {
    config,
    sessions: new SessionRegistry(dir),
    asks: new AskRegistry(dir),
    chain: new ChainRegistry(dir),
    history: new HistoryStore(dir, config.historyDir),
    adapters: new Map<string, ChannelAdapter>(),
    wake: {
      default: 'intercom',
      intercomAvailable: async () => true,
      send: (target, _message) => {
        // дефолт в этих тестах: доставка успешна (true → ack разрешён)
        return true;
      },
    } as Wake,
    stateDir: dir,
    markRead: (channel, inbound) => {
      if (markReadThrows) throw new Error('ack sync boom');
      if (markReadRejects) return Promise.reject(new Error('ack reject boom'));
      markReadCalls.push({ channel, inbound });
    },
  };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('Task-26 read-receipt — ветка «ответ на ask»', () => {
  it('ask закрыт + wake доставлен (resolve true) → ack на канале источника', async () => {
    const ask = seedAsk();
    const inbound: Inbound = { channel: 'vk', chatId: '60638058', msgId: 77, text: 'Да' };
    await processInbound(makeCtx(), inbound);
    expect(deps.asks.get(ask.askId).state).toBe('answered');
    await settle(); // ack идёт микротаской после resolve sender'а
    expect(markReadCalls).toHaveLength(1);
    expect(markReadCalls[0].channel).toBe('vk');
    expect(markReadCalls[0].inbound).toBe(inbound);
  });

  it('plain-inbox записан + wake доставлен → ack', async () => {
    seedAsk(); // цепочка есть → plain-inbox, не skip
    const inbound: Inbound = { channel: 'vk', chatId: '60638058', msgId: 78, text: 'совсем другой текст' };
    await processInbound(makeCtx(), inbound);
    expect(deps.asks.all()[Object.keys(deps.asks.all())[0]].state).toBe('pending');
    await settle();
    expect(markReadCalls).toHaveLength(1);
    expect(markReadCalls[0].channel).toBe('vk');
  });

  it('late-inbox без цепочки сессии → wake не звался → ack НЕ нужен', async () => {
    deps.sessions.register('agent-lonely', 'задача', 1000);
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 79, text: 'осиротевший' });
    await settle();
    expect(markReadCalls).toHaveLength(0);
    expect(logs.some((l) => l.includes('plain inbound (vk) не привязан'))).toBe(true);
  });
});

describe('Task-26 read-receipt — wake не доставлен → NO ack', () => {
  it('wake resolve(false) (недоступен) → ack НЕ шлётся, маршрутизация цела', async () => {
    const ask = seedAsk();
    deps.wake = { ...deps.wake, send: () => false } as Wake;
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 80, text: 'Да' });
    await settle();
    expect(deps.asks.get(ask.askId).state).toBe('answered'); // ask закрыт — flow не сломан
    expect(markReadCalls).toHaveLength(0);
  });

  it('wake reject (async ошибка) → warn 1 строка, ack НЕ шлётся', async () => {
    seedAsk();
    deps.wake = { ...deps.wake, send: () => Promise.reject(new Error('intercom down')) } as Wake;
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 81, text: 'Да' });
    await settle();
    expect(warns.some((w) => w.includes('wake send failed'))).toBe(true);
    expect(markReadCalls).toHaveLength(0);
  });

  it('wake sync throw → warn, ack НЕ шлётся', async () => {
    seedAsk();
    deps.wake = {
      ...deps.wake,
      send: () => {
        throw new Error('spawn boom');
      },
    } as Wake;
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 82, text: 'Да' });
    await settle();
    expect(warns.some((w) => w.includes('wake send threw'))).toBe(true);
    expect(markReadCalls).toHaveLength(0);
  });
});

describe('Task-26 read-receipt — ошибки ack и конфиг', () => {
  it('injected markRead sync throw → warn, processInbound цела', async () => {
    seedAsk();
    markReadThrows = true;
    await expect(
      processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 90, text: 'Да' }),
    ).resolves.toBeUndefined();
    await settle();
    expect(warns.some((w) => w.includes('read-receipt vk') && w.includes('ack sync boom'))).toBe(true);
  });

  it('injected markRead reject → warn, flow не ломается', async () => {
    seedAsk();
    markReadRejects = true;
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 91, text: 'Да' });
    await settle();
    expect(warns.some((w) => w.includes('read-receipt vk') && w.includes('ack reject boom'))).toBe(true);
  });

  it('config channels.vk.readReceipt=false → injected markRead НЕ вызывается', async () => {
    deps.config.channels.vk = { enabled: true, readReceipt: false };
    seedAsk();
    await processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 92, text: 'Да' });
    await settle();
    expect(markReadCalls).toHaveLength(0);
  });

  it('дефолтный путь: adapter.markRead(inbound.chatId) без инъекции deps.markRead', async () => {
    delete deps.markRead;
    const stub = new StubVkAdapter();
    deps.adapters.set('vk', stub);
    seedAsk();
    await processInbound(makeCtx(), { channel: 'vk', chatId: '60638058', msgId: 93, text: 'Да' });
    await settle();
    expect(stub.markReadSpy).toEqual(['60638058']);
    expect(markReadCalls).toHaveLength(0);
  });

  it('дефолтный путь: адаптер без markRead и ошибка его markRead — warn, flow цела', async () => {
    class BoomAdapter extends StubVkAdapter {
      override async markRead(_targetId: string | number): Promise<void> {
        throw new Error('vk ack down');
      }
    }
    delete (deps as Partial<ToolsDeps>).markRead;
    deps.adapters.set('vk', new BoomAdapter());
    seedAsk();
    await expect(
      processInbound(makeCtx(), { channel: 'vk', chatId: '1', msgId: 94, text: 'Да' }),
    ).resolves.toBeUndefined();
    await settle();
    expect(warns.some((w) => w.includes('read-receipt vk') && w.includes('vk ack down'))).toBe(true);

    // адаптер вообще без markRead — тихий NO-OP
    warns = [];
    const plain = new StubVkAdapter();
    delete (plain as unknown as { markRead?: unknown }).markRead;
    deps.adapters.set('vk', plain);
    seedAsk('agent-x');
    await processInbound(makeCtx(), { channel: 'vk', chatId: '2', msgId: 95, text: 'Да' });
    await settle();
    expect(warns.filter((w) => w.includes('read-receipt'))).toHaveLength(0);
  });

  it('ack в TG-канале: injected markRead получает channel=telegram', async () => {
    deps.sessions.register('agent-tg', 'задача tg', 1000);
    deps.chain.nextHead('agent-tg', 'telegram', 60);
    await processInbound(makeCtx(), { channel: 'telegram', chatId: '7', msgId: 96, text: 'привет' });
    await settle();
    expect(markReadCalls).toHaveLength(1);
    expect(markReadCalls[0].channel).toBe('telegram');
  });
});