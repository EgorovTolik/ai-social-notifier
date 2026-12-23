// test/recipients.test.ts — task-27: fan-out по recipients[], to-фильтр, mirror по recipients,
// троичная атрибуция plain-inbound, CandidateStore (captureIds bootstrap).
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import type { ChannelAdapter, ChannelCapabilities, Inbound, Outbound } from '../src/channels/types.js';
import { AskRegistry } from '../src/core/ask.js';
import { CandidateStore } from '../src/core/candidates.js';
import { ChainRegistry } from '../src/core/chain.js';
import { SessionRegistry } from '../src/core/session.js';
import { HistoryStore, taskSlug } from '../src/core/history.js';
import { processInbound, type InboundContext } from '../src/daemon.js';
import { handleTgAsk, handleTgSend, handleTgStatus, publishFanOut, type ToolsDeps, type Wake } from '../src/mcp/tools.js';

let dir: string;
let deps: ToolsDeps;
let wakeCalls: Array<{ target: string; message: string }>;
let logs: string[];
let warns: string[];
let chain: ChainRegistry;

/** Записывающий заглушка-адаптер: фиксирует envelope'ы (вкл. recipient), двигает head цепочки. */
class StubAdapter implements ChannelAdapter {
  readonly name: string;
  sent: Outbound[] = [];
  private seq = 0;
  constructor(name: string, private reg: ChainRegistry) {
    this.name = name;
  }
  capabilities(): ChannelCapabilities {
    return { buttons: true, nativeReply: true, edit: false, textLimit: 4000, fileUpload: false };
  }
  async send(envelope: Outbound): Promise<{ msgId: number }> {
    this.sent.push(envelope);
    const msgId = ++this.seq;
    this.reg.nextHead(envelope.sessionKey, this.name, msgId, envelope.recipient);
    return { msgId };
  }
  async updates(): Promise<Inbound[]> {
    return [];
  }
}

function makeConfig(stateDir: string) {
  return validateConfig(
    {
      stateDir,
      channels: {
        telegram: { enabled: true, recipients: [{ id: -100, label: 'main' }, { id: -200, label: 'second' }] },
        vk: { enabled: true, groupId: 12345, token: 't', recipients: [{ id: -12345, label: 'group' }, { id: 60638058, label: 'owner' }] },
      },
      defaultChannels: ['telegram', 'vk'],
    },
    {},
  );
}

let stubTg: StubAdapter;
let stubVk: StubAdapter;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'recipients-'));
  wakeCalls = [];
  logs = [];
  warns = [];
  const config = makeConfig(dir);
  chain = new ChainRegistry(dir);
  stubTg = new StubAdapter('telegram', chain);
  stubVk = new StubAdapter('vk', chain);
  deps = {
    config,
    sessions: new SessionRegistry(dir),
    asks: new AskRegistry(dir),
    chain,
    history: new HistoryStore(dir, config.historyDir),
    adapters: new Map<string, ChannelAdapter>([
      ['telegram', stubTg],
      ['vk', stubVk],
    ]),
    wake: {
      default: 'poll',
      intercomAvailable: async () => true,
      send: (target, message) => {
        wakeCalls.push({ target, message });
      },
    } as Wake,
    stateDir: dir,
    candidates: new CandidateStore(dir),
  };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeCtx(): InboundContext {
  return { deps, warnedNoShortId: new Set(), log: (l) => logs.push(l), warn: (l) => warns.push(l) };
}

// ------------------------------------------------------------ CandidateStore

describe('CandidateStore (captureIds bootstrap)', () => {
  it('первое появление → true; повтор → false + счётчик; text ≤120 симв', () => {
    const store = new CandidateStore(dir);
    expect(store.record('vk', 999, 'первое сообщение')).toBe(true);
    expect(store.record('vk', 999, 'второе')).toBe(false);
    const [c] = store.all();
    expect(c).toMatchObject({ channel: 'vk', peerId: '999', firstText: 'первое сообщение', count: 2 });
    // первый текст сохраняется, не последний
    expect(c!.firstText).toBe('первое сообщение');

    const long = 'x'.repeat(300);
    const s2 = new CandidateStore(mkdtempSync(join(tmpdir(), 'cand2-')));
    s2.record('telegram', -5, long);
    expect(s2.all()[0]!.firstText).toHaveLength(120);
  });

  it('персистит между экземплярами (candidates.json)', () => {
    const store = new CandidateStore(dir);
    store.record('vk', 42);
    const reloaded = new CandidateStore(dir);
    expect(reloaded.all().map((c) => c.peerId)).toEqual(['42']);
    expect(readFileSync(join(dir, 'candidates.json'), 'utf8')).toContain('"42"');
  });

  it('Task-28 #6: candidates.json пишется с perms 0600', () => {
    const store = new CandidateStore(dir);
    store.record('vk', 77);
    const mode = statSync(join(dir, 'candidates.json')).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('Task-28 #6: кап ≤200 записей — ротация старейших по firstSeenAt + warn', () => {
    let ts = 1000;
    const warns: string[] = [];
    const store = new CandidateStore(dir, { now: () => ++ts, warn: (l) => warns.push(l) });
    for (let i = 0; i < 205; i++) store.record('vk', 1000 + i);
    const all = store.all();
    expect(all).toHaveLength(200);
    // дропнуты 5 самых старых (peerId 1000..1004), свежие остались
    expect(all.some((c) => c.peerId === '1000')).toBe(false);
    expect(all.some((c) => c.peerId === '1204')).toBe(true);
    expect(warns.filter((w) => w.includes('кап'))).toHaveLength(5);
  });
});

// ------------------------------------------------------------ fan-out по recipients

describe('publishFanOut — recipients[] fan-out + deliveredTo', () => {
  it('tg_send → публикация каждому recipients; deliveredTo маппит msgId на получателя', async () => {
    const res = await handleTgSend(deps, { text: 'отчёт', session_to: 'a1', task: 'задача' });
    expect(res.isError).toBeUndefined();
    const body = JSON.parse(res.content[0]!.text);
    expect(Object.keys(body.messageIds).sort()).toEqual(['telegram', 'vk']);
    // 2 tg-recipient + 2 vk-recipient = 4 публикации
    expect(body.deliveredTo).toHaveLength(4);
    const vkOwner = body.deliveredTo.find((d: any) => d.channel === 'vk' && String(d.recipient) === '60638058');
    const tgMain = body.deliveredTo.find((d: any) => d.channel === 'telegram' && String(d.recipient) === '-100');
    expect(vkOwner?.msgId).toBeTruthy();
    expect(tgMain?.msgId).toBeTruthy();
    // каждая ветка получила заголовок первой отправки (head per-recipient пуст)
    for (const env of [...stubTg.sent, ...stubVk.sent]) expect(env.text).toContain('[a1 | задача]');
    // история: recipient в записях, msgIds per публикация
    const entries = deps.history.readSession(taskSlug('задача'));
    expect(entries).toHaveLength(4);
    expect(entries.every((e) => e.recipient !== undefined)).toBe(true);
  });

  it('to-фильтр по label сужает получателей; по id — аналогично', async () => {
    const res = await handleTgSend(deps, { text: 'только owner', session_to: 'a2', task: 'задача 2', to: ['owner'] });
    expect(res.isError).toBeUndefined();
    const body = JSON.parse(res.content[0]!.text);
    expect(body.deliveredTo).toHaveLength(1);
    expect(String(body.deliveredTo[0].recipient)).toBe('60638058');
    expect(stubVk.sent.every((e) => String(e.recipient) === '60638058')).toBe(true);
    expect(stubTg.sent).toHaveLength(0); // telegram-канал отсёкся `to`-фильтром

    stubTg.sent.length = 0;
    stubVk.sent.length = 0;
    const byId = await handleTgSend(deps, { text: 'по id', session_to: 'a3', task: 'задача 3', to: [-200, '-12345'] });
    const b2 = JSON.parse(byId.content[0]!.text);
    expect(b2.deliveredTo.map((d: any) => `${d.channel}:${d.recipient}`).sort()).toEqual(['telegram:-200', 'vk:-12345']);
  });

  it('неизвестный `to` → isError со списком доступных recipients; пустой массив → isError', async () => {
    const res = await handleTgSend(deps, { text: 'хз', session_to: 'a4', task: 'задача 4', to: ['owner', 'нет-такого'] });
    expect(res.isError).toBe(true);
    const text = res.content[0]!.text;
    expect(text).toContain('нет-такого');
    expect(text).toContain('vk/owner=60638058');
    expect(text).toContain('telegram/main=-100');
    const empty = await handleTgAsk(deps, { text: '?', session_to: 'a4', task: 'задача 4', to: [] });
    expect(empty.isError).toBe(true);
    expect(empty.content[0]!.text).toMatch(/пустой массив/);
  });

  it('head цепочки независим per-recipient: повторная отправка — без заголовка у всех', async () => {
    await handleTgSend(deps, { text: 'первое', session_to: 'a5', task: 'задача 5' });
    stubTg.sent.length = 0;
    stubVk.sent.length = 0;
    await handleTgSend(deps, { text: 'второе', session_to: 'a5' });
    // (#short-подпись проставляет адаптер через captionChunks — здесь проверяем отсутствие заголовка)
    for (const env of [...stubTg.sent, ...stubVk.sent]) {
      expect(env.text).not.toContain('[a5 | задача 5]');
      expect(env.text).toBe('второе');
    }
    expect([...stubTg.sent, ...stubVk.sent]).toHaveLength(4);
  });
});

// ------------------------------------------------------------ ask + mirror по recipients

describe('ask: публикация по получателям, reply на любого, mirror во все recipients чужих каналов', () => {
  it('reply на сообщение ПЕРВОГО vk-получателя закрывает ask; mirror уходит в оба tg-recipient', async () => {
    deps.sessions.register('ag1', 'задача зеркала', 1000);
    const askRes = await handleTgAsk(deps, { text: 'вопрос?', session_to: 'ag1', buttons: [{ label: 'Да', data: 'yes' }] });
    const body = JSON.parse(askRes.content[0]!.text);
    const askId: string = body.askId;
    // vk опубликован у двух получателей — msgIds разные
    const vkPubs = (body.deliveredTo as any[]).filter((d) => d.channel === 'vk');
    expect(vkPubs).toHaveLength(2);
    // findByMsgId матчит ЛЮБОГО получателя (не только последнего в channelMsgIds)
    expect(deps.asks.findByMsgId(vkPubs[0].msgId)?.askId).toBe(askId);
    expect(deps.asks.get(askId).publishedMsgIds?.length).toBe(4);

    stubVk.sent.length = 0;
    stubTg.sent.length = 0;
    // ответ пользователя reply'ом на сообщение group-получателя
    await processInbound(makeCtx(), {
      channel: 'vk',
      chatId: '-12345',
      msgId: 777,
      replyToMsgId: vkPubs[0].msgId,
      text: 'да, отправь',
    });
    expect(deps.asks.get(askId).state).toBe('answered');
    // mirror «👤 user: …» — ВО ВСЕ recipients telegram-канала (канал-источник vk исключён)
    const mirrors = stubTg.sent.filter((e) => e.text.includes('да, отправь'));
    expect(mirrors.map((e) => String(e.recipient)).sort()).toEqual(['-100', '-200']);
    expect(stubVk.sent.some((e) => e.text.includes('да, отправь'))).toBe(false); // зеркало в источник не дублируется
    // head двинулся троичным ключом получателя-источника
    expect(chain.current('ag1', 'vk', '-12345')).toBe(777);
    // wake вызван
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0].message).toContain(`[ask ${askId}]`);
  });
});

// ------------------------------------------------------------ plain-inbound атрибуция (троичный ключ)

describe('plain-inbound атрибуция по троичному ключу', () => {
  it('head следующего сообщения берётся из triple ключа кандидата', async () => {
    deps.sessions.register('ag2', 'задача plain', 1000);
    chain.nextHead('ag2', 'vk', 50, -12345);
    await processInbound(makeCtx(), { channel: 'vk', chatId: '-12345', msgId: 60, text: 'свободный текст' });
    expect(chain.current('ag2', 'vk', '-12345')).toBe(60);
    // старый 2-сегментный ключ не создавался
    expect(chain.current('ag2', 'vk')).toBeUndefined();
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0].message).not.toContain('[ask ');
  });

  it('legacy 2-сегментная цепочка атрибутируется как прежде (backward-compat)', async () => {
    deps.sessions.register('ag3', 'задача legacy', 1000);
    chain.nextHead('ag3', 'telegram', 30); // 2-сегментный ключ (без recipients)
    await processInbound(makeCtx(), { channel: 'telegram', chatId: -100, msgId: 31, text: 'привет' });
    expect(chain.current('ag3', 'telegram')).toBe(31);
    expect(wakeCalls).toHaveLength(1);
  });

  it('label-матч VK работает при троичных ключах цепочки (chain.has)', async () => {
    deps.config.defaultChannels = ['vk'];
    deps.sessions.register('ag4', 'кнопочная задача', 1000);
    const askRes = await handleTgAsk(deps, {
      text: 'вопрос с кнопкой?',
      session_to: 'ag4',
      buttons: [{ label: '✅ Да, работает', data: 'yes' }],
    });
    const askId = JSON.parse(askRes.content[0]!.text).askId;
    // цепочка сессии existe только как троичный ключ vk-получателя
    expect(chain.current('ag4', 'vk')).toBeUndefined();
    expect(chain.has('ag4', 'vk')).toBe(true);
    stubVk.sent.length = 0;
    await processInbound(makeCtx(), { channel: 'vk', chatId: '60638058', msgId: 80, text: '✅ Да, работает' });
    expect(deps.asks.get(askId).state).toBe('answered');
    expect(logs.some((l) => l.includes(`ask ${askId} answered via VK button-label match`))).toBe(true);
  });
});

// ------------------------------------------------------------ tg_status recipients + candidates

describe('tg_status — recipients по каналам + candidates[] (captureIds)', () => {
  it('показывает recipients каналов и кандидатов при captureIds', async () => {
    deps.config.channels.vk!.captureIds = true;
    deps.candidates!.record('vk', 999, 'кандидат пишет');
    deps.candidates!.record('vk', 999, 'ещё раз');
    const status = JSON.parse((await handleTgStatus(deps)).content[0]!.text);
    expect(status.channels.telegram.recipients).toEqual([{ id: -100, label: 'main' }, { id: -200, label: 'second' }]);
    expect(status.channels.vk.recipients).toHaveLength(2);
    expect(status.candidates).toHaveLength(1);
    expect(status.candidates[0]).toMatchObject({ channel: 'vk', peerId: '999', count: 2 });
  });

  it('без captureIds — поле candidates не показывается', async () => {
    deps.candidates!.record('vk', 999);
    const status = JSON.parse((await handleTgStatus(deps)).content[0]!.text);
    expect(status.candidates).toBeUndefined();
  });
});

// ------------------------------------------------------------ publishFanOut direct (unit)

describe('publishFanOut — прямой вызов', () => {
  it('to сузил канал до нуля → канал пропускается без legacy-отправки', async () => {
    const res = await publishFanOut(deps, {
      sessionKey: 'a6',
      text: 'x',
      channels: ['telegram'],
      to: ['owner'], // есть только в vk
    });
    expect(res.publications).toHaveLength(0);
    expect(stubTg.sent).toHaveLength(0);
    expect(res.failures).toHaveLength(0); // сужение — не failure
  });
});

// ------------------------------------------------------------ Task-28 #1: тихий no-op закрыт

describe('Task-28 #1 — нулевая доставка явный отказ (не okJson)', () => {
  it('tg_send: to+channels сужают набор до нуля → isError «recipient(s) недоступны»', async () => {
    const res = await handleTgSend(deps, { text: 'в пустоту', session_to: 't28s', task: 'задача t28', channels: ['telegram'], to: ['owner'] });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('recipient(s) недоступны');
    expect(stubTg.sent).toHaveLength(0);
    expect(stubVk.sent).toHaveLength(0);
  });

  it('tg_ask: нулевая публикация → ask НЕ создаётся (fail-result как полный отказ)', async () => {
    const res = await handleTgAsk(deps, { text: '?', session_to: 't28a', task: 'задача t28 ask', channels: ['telegram'], to: ['owner'] });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('recipient(s) недоступны');
    // ask не висит pending до timeout — его просто нет
    expect(Object.keys(deps.asks.all())).toHaveLength(0);
  });

  it('to валидируется только по ПОСТРОЕННЫМ каналам: recipient disabled-канала → isError', async () => {
    deps.config.channels.discord = { enabled: true, recipients: [{ id: -777, label: 'dc' }] } as never;
    deps.sessions.register('t28d', 'задача t28 disc', 1000); // канал discord НЕ построен (нет адаптера)
    const res = await handleTgSend(deps, { text: 'x', session_to: 't28d', task: 'задача t28 disc', to: ['dc'] });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('dc');
    expect(res.content[0]!.text).toMatch(/неизвестный получатель/);
  });
});

// ------------------------------------------------------------ Task-28 #3: headRecipient без осиротевших ключей

describe('Task-28 #3 — reply от peer вне recipients не создаёт осиротевший ключ', () => {
  it('head двигается по recipient публикации ask, а не по ib.chatId чужого peer', async () => {
    deps.sessions.register('ag-t28', 'задача t28 head', 1000);
    const askRes = await handleTgAsk(deps, { text: 'вопрос?', session_to: 'ag-t28', task: 'задача t28 head' });
    const body = JSON.parse(askRes.content[0]!.text);
    const vkPubs = (body.deliveredTo as any[]).filter((d) => d.channel === 'vk');
    // входящий reply от ПЕЙРА вне recipients[] (чат-группы vk нет в конфиге)
    await processInbound(makeCtx(), {
      channel: 'vk',
      chatId: '999999',
      msgId: 555,
      replyToMsgId: vkPubs[0].msgId,
      text: 'ответ из чужого пира',
    });
    expect(deps.asks.get(body.askId).state).toBe('answered');
    // head двинулся троичным ключом публикации (group), а не ключом чужого peer'а
    expect(chain.current('ag-t28', 'vk', String(vkPubs[0].recipient))).toBe(555);
    // осиротевший ключ sk|ch|999999 не создан
    expect(Object.keys(chain.all()).some((k) => k.endsWith('|999999'))).toBe(false);
  });

  it('plain-inbox от чужого peer при троичных ключах: head идёт по ключу цепочки, не ib.chatId', async () => {
    deps.sessions.register('ag-t28p', 'задача t28 plain', 1000);
    chain.nextHead('ag-t28p', 'vk', 40, -12345);
    await processInbound(makeCtx(), { channel: 'vk', chatId: '888888', msgId: 41, text: 'свободный текст' });
    expect(chain.current('ag-t28p', 'vk', '-12345')).toBe(41);
    expect(Object.keys(chain.all()).some((k) => k.endsWith('|888888'))).toBe(false);
  });
});

// ------------------------------------------------------------ Task-28 #7: косметика tg_status

describe('Task-28 #7 — tg_status не печатает recipients disabled-каналов и id=0', () => {
  it('disabled-канал с legacy-wrap recipients → без поля recipients', async () => {
    deps.config.channels.telegram.enabled = false;
    deps.config.channels.telegram.recipients = [{ id: 0, label: 'default' }] as never;
    const status = JSON.parse((await handleTgStatus(deps)).content[0]!.text);
    expect(status.channels.telegram.enabled).toBe(false);
    expect(status.channels.telegram.recipients).toBeUndefined();
  });

  it('enabled-канал: плейсхолдер id=0 отфильтрован, валидные получатели показаны', async () => {
    deps.config.channels.vk.recipients = [{ id: 0, label: 'default' }, { id: 60638058, label: 'owner' }] as never;
    const status = JSON.parse((await handleTgStatus(deps)).content[0]!.text);
    expect(status.channels.vk.recipients).toEqual([{ id: 60638058, label: 'owner' }]);
  });
});