// test/media-outbound.test.ts — Task-32: attachments[] для tg_send/tg_ask → каналы.
// Юниты: TG-адаптер (sendPhoto/sendDocument, caption-cap, цепочка reply_to, per-attachment
// failures), VK-адаптер (doc-пайплайн, single attachment/message, >100MB failures), tools
// (валидация path до публикации; микс валидный+битый; isError при всех битых без текста).
import { mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error — .mjs без типов
import { startMockBot } from './mock-bot-api.mjs';
// @ts-expect-error — .mjs без типов
import { MockVkApi } from './mock-vk-api.mjs';
import { TelegramAdapter, TG_CAPTION_MAX_CHARS, TG_MAX_FILE_BYTES } from '../src/channels/telegram.js';
import { VkAdapter, VK_MAX_FILE_BYTES } from '../src/channels/vk.js';
import { ChainRegistry } from '../src/core/chain.js';
import { AskRegistry } from '../src/core/ask.js';
import { SessionRegistry } from '../src/core/session.js';
import { HistoryStore } from '../src/core/history.js';
import { handleTgAsk, handleTgSend, type ToolsDeps } from '../src/mcp/tools.js';
import type { ChannelAdapter, ChannelCapabilities, Inbound, Outbound } from '../src/channels/types.js';
import type { TgNotifierConfig } from '../src/config.js';

// ------------------------------------------------------------ TG adapter (mock bot)

let bot: { baseUrl: string; port: number; close: () => Promise<void> };
let dir: string;
let warnings: string[];

type TgLogEntry = {
  type: string;
  message_id?: number;
  chat_id?: number | string;
  text?: string;
  reply_to_message?: number | null;
  filename?: string;
  file_id?: string;
  size?: number;
  caption?: string | null;
};

async function tgLog(): Promise<TgLogEntry[]> {
  const res = await fetch(`${bot.baseUrl}/_log`);
  return (await res.json()) as TgLogEntry[];
}

function makeTg(overrides: Partial<ConstructorParameters<typeof TelegramAdapter>[0]> = {}): TelegramAdapter {
  return new TelegramAdapter({
    token: 'test-token',
    baseUrl: bot.baseUrl,
    chatId: -100999,
    pollTimeoutSec: 0.3,
    backoff: { baseMs: 5, capMs: 40, factor: 2, maxRetries: 10 },
    warn: (l) => warnings.push(l),
    log: (l) => warnings.push(l),
    env: {},
    ...overrides,
  });
}

beforeAll(async () => {
  bot = await startMockBot();
  mockVk = new MockVkApi();
  await mockVk.start();
});
afterAll(async () => {
  await bot.close();
  await mockVk.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'media-out-tg-'));
  warnings = [];
  mockVk.reset();
  const res = await fetch(`${bot.baseUrl}/_reset`, { method: 'POST' });
  await res.text();
});

describe('TelegramAdapter — attachments[] (task-32)', () => {
  it('asImage → sendPhoto multipart; иначе sendDocument; цепочка reply_to после text', async () => {
    const img = join(dir, 'pic.bin');
    const doc = join(dir, 'report.txt');
    writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(doc, 'hello attachment');
    const adapter = makeTg();
    const res = await adapter.send({
      text: 'основной текст',
      sessionKey: 'sess-med-1',
      shortId: 'm1a',
      attachments: [
        { path: img, caption: 'подпись фото', asImage: true },
        { path: doc, caption: 'pdf-отчёт' },
      ],
    });
    const log = await tgLog();
    expect(log).toHaveLength(3); // text + photo + document
    const [text, photo, document] = log;
    expect(text?.type).toBe('message');
    expect(photo?.type).toBe('photo');
    expect(photo?.filename).toBe('pic.bin');
    expect(photo?.caption).toBe('подпись фото');
    expect(photo?.reply_to_message).toBe(text?.message_id);
    expect(document?.type).toBe('document');
    expect(document?.filename).toBe('report.txt');
    expect(document?.reply_to_message).toBe(photo?.message_id);
    // mediaMsgIds — id обоих медиа-сообщений; msgId результата — ТЕКстовый путь (якорь ask-матчинга)
    expect(res.mediaMsgIds).toEqual([photo?.message_id, document?.message_id]);
    expect(res.msgId).toBe(text?.message_id);
    expect(res.attachmentFailures).toBeUndefined();
  });

  it('caption > 1024 символов → truncate + warn; без caption → #short', async () => {
    const f = join(dir, 'a.txt');
    writeFileSync(f, 'x');
    const adapter = makeTg();
    await adapter.send({
      text: '',
      sessionKey: 'sess-med-cap',
      shortId: 'c4p',
      attachments: [
        { path: f, caption: 'y'.repeat(TG_CAPTION_MAX_CHARS + 500) },
        { path: f },
      ],
    });
    const log = await tgLog();
    const photos = log.filter((e) => e.type === 'photo' || e.type === 'document');
    expect(photos).toHaveLength(2);
    expect(photos[0]?.caption).toHaveLength(TG_CAPTION_MAX_CHARS);
    expect(warnings.some((w) => w.includes('caption'))).toBe(true);
    expect(photos[1]?.caption).toBe('#c4p'); // дефолтная подпись formatCaption(shortId)
  });

  it('битый путь → attachmentFailures; валидные附件 продолжают цепочку', async () => {
    const good = join(dir, 'good.txt');
    writeFileSync(good, 'ok');
    const adapter = makeTg();
    const res = await adapter.send({
      text: 'текст',
      sessionKey: 'sess-med-mix',
      shortId: 'm1x',
      attachments: [
        { path: join(dir, 'nope.txt') },
        { path: good },
      ],
    });
    expect(res.attachmentFailures).toHaveLength(1);
    expect(res.attachmentFailures![0]).toContain('nope.txt');
    expect(res.mediaMsgIds).toHaveLength(1);
    const log = await tgLog();
    expect(log.filter((e) => e.type === 'message')).toHaveLength(1); // только текст
    expect(log.filter((e) => e.type === 'document')).toHaveLength(1); // один валидный doc
  });

  it('> TG_MAX_FILE_BYTES (50MB) → failures без отправки', async () => {
    const big = join(dir, 'big.bin');
    writeFileSync(big, '');
    truncateSync(big, TG_MAX_FILE_BYTES + 1); // sparse — не пишем 50MB реально
    expect(statSync(big).size).toBe(TG_MAX_FILE_BYTES + 1);
    const adapter = makeTg();
    const res = await adapter.send({
      text: '',
      sessionKey: 'sess-med-big',
      shortId: 'b1g',
      attachments: [{ path: big }],
    });
    expect(res.attachmentFailures?.[0]).toContain('big.bin');
    expect(res.msgId).toBeUndefined(); // ничего не отправлено — msgId нет
    expect(await tgLog()).toHaveLength(0);
  });

  it('empty text + attachments-only → допустимо; msgId = последнее медиа', async () => {
    const f = join(dir, 'only.txt');
    writeFileSync(f, 'content');
    const adapter = makeTg();
    const res = await adapter.send({
      text: '   ',
      sessionKey: 'sess-med-empty',
      shortId: 'e1m',
      attachments: [{ path: f }, { path: f }],
    });
    const log = await tgLog();
    expect(log.filter((e) => e.type === 'message')).toHaveLength(0);
    expect(log.filter((e) => e.type === 'document')).toHaveLength(2);
    expect(res.mediaMsgIds).toHaveLength(2);
    expect(res.msgId).toBe(res.mediaMsgIds![1]);
  });

  it('R24#2: file-mode + attachments → цепочка на LEAD; msgId = lead.message_id (текст-якорь)', async () => {
    writeFileSync(join(dir, 'att-fm.txt'), 'att content');
    const adapter = makeTg({ filesDir: dir, thresholdChars: 50 });
    const longText = 'y'.repeat(300); // > thresholdChars → file-mode (документ + lead)
    const res = await adapter.send({
      text: longText,
      sessionKey: 'sess-med-filemode',
      shortId: 'f1l',
      attachments: [{ path: join(dir, 'att-fm.txt') }],
    });
    const log = await tgLog();
    // порядок: документ-отчёт → lead-text → attachment
    expect(log).toHaveLength(3);
    const [doc, lead, att] = log;
    expect(doc?.type).toBe('document');
    expect(lead?.type).toBe('message');
    expect(att?.type).toBe('document');
    // lead цепочкой на документ (как прежде)
    expect(lead?.reply_to_message).toBe(doc?.message_id);
    // R24#2: attachment цепочкой на LEAD (не на document message_id — был устаревший replyTo)
    expect(att?.reply_to_message).toBe(lead?.message_id);
    // якорь результата — lead (file-mode всегда имеет lead-text), НЕ медиа
    expect(res.msgId).toBe(lead?.message_id);
    expect(res.mediaMsgIds).toEqual([att?.message_id]);
  });
});

// ------------------------------------------------------------ VK adapter (mock vk api)

let mockVk: InstanceType<typeof MockVkApi>;

function makeVk(overrides: Record<string, unknown> = {}): VkAdapter {
  return new VkAdapter({
    groupId: 12345,
    token: 'test-token',
    peerId: 12345,
    baseUrl: `${mockVk.baseUrl}/method/`,
    textLimit: 4000,
    chain: new ChainRegistry(dir),
    backoffBaseMs: 5,
    ...overrides,
  } as never);
}

describe('VkAdapter — attachments[] (task-32)', () => {
  it('doc-пайплайн на каждое вложение; single attachment/message; цепочка reply_to; caption → текст подписи', async () => {
    const f1 = join(dir, 'v1.txt');
    const f2 = join(dir, 'v2.jpg');
    writeFileSync(f1, 'doc content');
    writeFileSync(f2, Buffer.from([0xff, 0xd8, 0xff]));
    const adapter = makeVk();
    const res = await adapter.send({
      text: 'вопрос с вложениями',
      sessionKey: 'sess-vk-med',
      shortId: 'vk1',
      attachments: [
        { path: f1, caption: 'подпись 1' },
        { path: f2 }, // изображение — ТОЖЕ doc-пайплайн (v1)
      ],
    } as never);
    const log = mockVk.logEntries();
    const uploads = log.filter((e) => e.type === 'upload');
    const docs = log.filter((e) => e.type === 'document');
    const msgs = log.filter((e) => e.type === 'message');
    expect(uploads).toHaveLength(2);
    expect(docs).toHaveLength(2);
    // 1 text + 2 attachment-сообщения
    expect(msgs).toHaveLength(3);
    for (const d of docs) expect(String(d.attachment)).toMatch(/^doc\d+_\d+$/);
    // messages.send: attachment по одному на сообщение
    const attachMsgs = msgs.filter((m) => m.attachment !== null);
    expect(attachMsgs).toHaveLength(2);
    expect(attachMsgs[0].attachment).toBe(docs[0].attachment);
    expect(attachMsgs[1].attachment).toBe(docs[1].attachment);
    // caption ушёл в текст сообщения-подписи (VK без native-caption)
    expect(attachMsgs[0].text).toContain('подпись 1');
    // цепочка reply_to: text → первый doc → второй doc
    expect(attachMsgs[0].reply_to).toBe(String(msgs[0].id));
    expect(attachMsgs[1].reply_to).toBe(String(attachMsgs[0].id));
    expect(res.mediaMsgIds).toEqual([attachMsgs[0].id, attachMsgs[1].id]);
    // R24#1 (перепрошит контракт): msgId результата — ТЕКстовый якорь ветки, а не id
    // последнего медиа-сообщения (DESIGN «msgId результата»: reply на текст закрывает ask).
    const textMsg = msgs.find((m) => m.attachment === null);
    expect(res.msgId).toBe(textMsg?.id);
    expect(res.attachmentFailures).toBeUndefined();
  });

  it('> VK_MAX_FILE_BYTES (100MB) → failures без публикации; текст уходит', async () => {
    const big = join(dir, 'huge.bin');
    writeFileSync(big, '');
    truncateSync(big, VK_MAX_FILE_BYTES + 1);
    const ok = join(dir, 'small.txt');
    writeFileSync(ok, 'x');
    const adapter = makeVk();
    const res = await adapter.send({
      text: 'текст',
      sessionKey: 'sess-vk-big',
      shortId: 'vk2',
      attachments: [{ path: big }, { path: ok }],
    } as never);
    expect(res.attachmentFailures).toHaveLength(1);
    expect(res.attachmentFailures![0]).toContain('huge.bin');
    const log = mockVk.logEntries();
    // битый не публиковался: один upload/один doc (только валидный файл)
    expect(log.filter((e) => e.type === 'upload')).toHaveLength(1);
    expect(log.filter((e) => e.type === 'document')).toHaveLength(1);
    expect(res.mediaMsgIds).toHaveLength(1);
  });

  it('битый путь → failures, валидное уходит', async () => {
    const ok = join(dir, 'ok.txt');
    writeFileSync(ok, 'x');
    const adapter = makeVk();
    const res = await adapter.send({
      text: '',
      sessionKey: 'sess-vk-broken',
      shortId: 'vk3',
      attachments: [{ path: join(dir, 'missing.pdf') }, { path: ok }],
    } as never);
    expect(res.attachmentFailures).toHaveLength(1);
    expect(res.msgId).toBeGreaterThan(0); // текст пуст — msgId = медиа (attachments-only якорь)
    expect(mockVk.logEntries().filter((e) => e.type === 'document')).toHaveLength(1);
  });

  it('R24#1: VK ask с attachments → msgId=text-anchor; recordPublication + reply на текст закрывает ask', async () => {
    const f = join(dir, 'ask-vk.txt');
    writeFileSync(f, 'x');
    const adapter = makeVk();
    const asks = new AskRegistry(dir);
    const ask = asks.create('sess-vk-ask-r24', { now: 1000 });
    const res = await adapter.send({
      text: 'вопрос с вложением?',
      sessionKey: 'sess-vk-ask-r24',
      shortId: 'vka',
      askId: ask.askId,
      attachments: [{ path: f }],
    } as never);
    const msgs = mockVk.logEntries().filter((e) => e.type === 'message');
    const textMsg = msgs.find((m) => m.attachment === null);
    // msgId результата — ТЕКстовый якорь (медиа-якорь его больше не перезатирает)
    expect(res.msgId).toBe(textMsg?.id);
    expect(res.mediaMsgIds).toHaveLength(1);
    // tools-контракт: recordPublication пишет text-anchor → reply НА ТЕКСТ матчит ask и закрывает его
    asks.recordPublication(ask.askId, { channel: 'vk', msgId: res.msgId });
    const matched = asks.findByMsgId(String(textMsg!.id));
    expect(matched?.askId).toBe(ask.askId);
    asks.answer(ask.askId, 2000);
    expect(asks.get(ask.askId).state).toBe('answered');
  });
});

// ------------------------------------------------------------ tools layer (mock adapters)

class MediaMockAdapter implements ChannelAdapter {
  readonly name: string;
  envelopes: Outbound[] = [];
  mediaEnabled: boolean;
  private seq = 0;
  private chain?: ChainRegistry;
  constructor(name: string, chain?: ChainRegistry, mediaEnabled = true) {
    this.name = name;
    this.chain = chain;
    this.mediaEnabled = mediaEnabled;
  }
  capabilities(): ChannelCapabilities {
    return { buttons: true, nativeReply: true, edit: false, reactions: false, textLimit: 4000, fileUpload: true };
  }
  async send(envelope: Outbound): Promise<{ msgId: string | number; mediaMsgIds?: Array<string | number>; attachmentFailures?: string[] }> {
    this.envelopes.push(envelope);
    const msgId = ++this.seq;
    this.chain?.nextHead(envelope.sessionKey, this.name, msgId);
    if (this.mediaEnabled && envelope.attachments?.length) {
      const media = envelope.attachments.map(() => ++this.seq);
      return { msgId, mediaMsgIds: media };
    }
    return { msgId };
  }
  async updates(): Promise<Inbound[]> {
    return [];
  }
}

function makeToolsConfig(stateDir: string): TgNotifierConfig {
  return {
    stateDir,
    port: 8787,
    historyDir: join(stateDir, 'history'),
    channels: { telegram: { enabled: true, textLimit: 4096 }, vk: { enabled: true, textLimit: 4000 } },
    defaultChannels: ['telegram', 'vk'],
    largeMessageAsFile: { enabled: true, thresholdChars: 8000 },
    wake: { default: 'intercom' },
  };
}

let tDirs: string[] = [];
function makeToolsDeps(): { deps: ToolsDeps; tg: MediaMockAdapter; vk: MediaMockAdapter; dir: string } {
  const d = mkdtempSync(join(tmpdir(), 'media-tools-'));
  tDirs.push(d);
  const chain = new ChainRegistry(d);
  const tg = new MediaMockAdapter('telegram', chain);
  const vk = new MediaMockAdapter('vk', chain);
  return {
    dir: d,
    tg,
    vk,
    deps: {
      config: makeToolsConfig(d),
      sessions: new SessionRegistry(d),
      asks: new AskRegistry(d),
      chain,
      history: new HistoryStore(d),
      adapters: new Map<string, ChannelAdapter>([
        ['telegram', tg],
        ['vk', vk],
      ]),
      wake: { default: 'intercom', intercomAvailable: async () => true },
      stateDir: d,
    },
  };
}

afterAll(() => {
  for (const d of tDirs) rmSync(d, { recursive: true, force: true });
});

function parseJson(result: { content: Array<{ type: string; text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text);
}

describe('tools — attachments валидация и deliveredTo (task-32)', () => {
  it('валидный+битый микс → текст ушёл, битый путь в failures[], envelope только с валидным', async () => {
    const { deps, tg } = makeToolsDeps();
    const good = join(dir, 't-good.txt');
    writeFileSync(good, 'data');
    const result = await handleTgSend(deps, {
      text: 'отчёт с вложением',
      session_to: 'agent-med-1',
      task: 'задача медиа 1',
      attachments: [
        { path: good },
        { path: join(dir, 't-missing.bin') },
      ],
    });
    expect(result.isError).toBeUndefined();
    const body = parseJson(result);
    // текст доставлен в оба канала
    expect(Object.keys(body.messageIds as object).sort()).toEqual(['telegram', 'vk']);
    // пре-валидация путей — один раз на вызов (не per-channel)
    expect(body.failures).toHaveLength(1);
    expect(String((body.failures as string[])[0])).toContain('t-missing.bin');
    // адаптеры получили только валидное вложение
    expect(tg.envelopes[0]!.attachments).toHaveLength(1);
    expect(tg.envelopes[0]!.attachments![0]!.path).toBe(good);
    // deliveredTo: текст + kind:'media' записи
    const media = (body.deliveredTo as Array<Record<string, unknown>>).filter((d) => d.kind === 'media');
    expect(media.length).toBeGreaterThanOrEqual(2); // tg + vk медиа-доставки
  });

  it('все附件 битые и текста нет → isError', async () => {
    const { deps } = makeToolsDeps();
    const result = await handleTgSend(deps, {
      text: '',
      session_to: 'agent-med-2',
      task: 'задача медиа 2',
      attachments: [{ path: join(dir, 'gone1.txt') }, { path: join(dir, 'gone2.txt') }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/gone1\.txt|gone2\.txt/);
  });

  it('пустой путь в attachment → failures[] (tg_send)', async () => {
    const { deps } = makeToolsDeps();
    const result = await handleTgSend(deps, {
      text: 'текст',
      session_to: 'agent-med-3',
      task: 'задача медиа 3',
      attachments: [{ path: '  ' }],
    });
    expect(parseJson(result).failures).toBeTruthy();
    expect(String((parseJson(result).failures as string[])[0])).toContain('attachment');
  });

  it('tg_ask с attachments: askId + deliveredTo media; recordPublication — только текст', async () => {
    const { deps, tg } = makeToolsDeps();
    const good = join(dir, 'q.txt');
    writeFileSync(good, 'q');
    const result = await handleTgAsk(deps, {
      text: 'вопрос?',
      session_to: 'agent-med-4',
      task: 'задача медиа 4',
      attachments: [{ path: good, caption: 'скрин' }],
    });
    const body = parseJson(result);
    expect(body.askId).toMatch(/^ask_/);
    const media = (body.deliveredTo as Array<Record<string, unknown>>).filter((d) => d.kind === 'media');
    expect(media.length).toBe(2);
    expect(tg.envelopes[0]!.attachments).toHaveLength(1);
    // ask не должен ждать media-сообщений: channelMsgIds — только id ТЕКстовых публикаций
    const ask = deps.asks.get(body.askId as string);
    expect(Object.keys(ask.channelMsgIds).sort()).toEqual(['telegram', 'vk']);
    expect(Object.values(ask.channelMsgIds)).toEqual([1, 1]);
  });

  it('R24#3: blank text + attachments → text-путь пропущен (без «[sess | task]»-спама)', async () => {
    const { deps, tg } = makeToolsDeps();
    const f = join(dir, 'r24-blank.txt');
    writeFileSync(f, 'x');
    const result = await handleTgSend(deps, {
      text: '   ',
      session_to: 'agent-r24-blank',
      task: 'задача r24 blank',
      attachments: [{ path: f }],
    });
    expect(result.isError).toBeUndefined();
    const body = parseJson(result);
    // адаптеры получили пробельный текст БЕЗ header-префикса — text-путь пропускается
    expect(tg.envelopes[0]!.text.trim()).toBe('');
    expect(tg.envelopes[0]!.text).not.toContain('agent-r24-blank');
    // deliveredTo — только kind:'media'; text-history записей нет
    const delivered = body.deliveredTo as Array<Record<string, unknown>>;
    expect(delivered.length).toBeGreaterThanOrEqual(2);
    expect(delivered.every((d) => d.kind === 'media')).toBe(true);
    expect(body.history).toEqual([]);
  });

  it('R24#6a: attachments-only all-fail → failures без дубля «неизвестная ошибка»', async () => {
    const { deps } = makeToolsDeps();
    class FailMediaAdapter implements ChannelAdapter {
      readonly name = 'telegram';
      capabilities(): ChannelCapabilities {
        return { buttons: true, nativeReply: true, edit: false, reactions: false, textLimit: 4096, fileUpload: true };
      }
      async send(envelope: Outbound): Promise<{ msgId: string | number; attachmentFailures?: string[] }> {
        void envelope;
        return { msgId: undefined as unknown as string | number, attachmentFailures: ['x.txt: upload упал'] };
      }
      async updates(): Promise<Inbound[]> {
        return [];
      }
    }
    deps.adapters.set('telegram', new FailMediaAdapter());
    const good = join(dir, 'r24-dedup.txt');
    writeFileSync(good, 'x');
    const result = await handleTgSend(deps, {
      text: '',
      session_to: 'agent-r24-dedup',
      task: 'задача r24 dedup',
      channels: ['telegram'],
      attachments: [{ path: good }],
    });
    expect(result.isError).toBe(true);
    const text = result.content[0]!.text;
    expect(text).toContain('attachment x.txt: upload упал');
    expect(text).not.toContain('неизвестная ошибка');
  });

  it('R24#6: attachments > MEDIA_ATTACHMENTS_MAX_ITEMS → failures «лимит», текст уходит', async () => {
    const { deps, tg } = makeToolsDeps();
    const files: Array<{ path: string }> = [];
    for (let i = 0; i < 11; i++) {
      const p = join(dir, `r24-max-${i}.txt`);
      writeFileSync(p, 'x');
      files.push({ path: p });
    }
    const result = await handleTgSend(deps, {
      text: 'текст с переполненными вложениями',
      session_to: 'agent-r24-max',
      task: 'задача r24 max',
      attachments: files,
    });
    expect(result.isError).toBeUndefined();
    const body = parseJson(result);
    expect(String((body.failures as string[])[0])).toContain('лимит 10');
    // вложения пропущены, текст доставлен
    expect(tg.envelopes[0]!.attachments).toBeUndefined();
    expect(Object.keys(body.messageIds as object)).toContain('telegram');
  });

  it('R24#6: суммарный размер > MEDIA_ATTACHMENTS_MAX_BYTES → failures «бюджет», вложения пропущены', async () => {
    const { deps, tg } = makeToolsDeps();
    const chunkBytes = (70 * 1024 * 1024) | 0; // sparse — statSync.size без записи 210MB
    const files: Array<{ path: string }> = [];
    for (let i = 0; i < 3; i++) {
      const p = join(dir, `r24-big-${i}.bin`);
      writeFileSync(p, '');
      truncateSync(p, chunkBytes);
      files.push({ path: p });
    }
    const result = await handleTgSend(deps, {
      text: 'текст с тяжёлыми вложениями',
      session_to: 'agent-r24-budget',
      task: 'задача r24 budget',
      attachments: files,
    });
    expect(result.isError).toBeUndefined();
    const body = parseJson(result);
    expect(String((body.failures as string[])[0])).toContain('бюджет');
    expect(tg.envelopes[0]!.attachments).toBeUndefined();
  });
});