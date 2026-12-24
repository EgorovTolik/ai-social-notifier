// test/media-inbound.test.ts — Task-33: входящие медиа (user → агент).
// A: mapUpdate media (TG + VK); B: download-пайплайн MediaStore (>20MB meta-only,
// dedupe, sanitize path-traversal, TTL sweep); C: history media-поле через processInbound;
// D: tg_check рендер media-строк.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error — .mjs без типов
import { startMockBot } from './mock-bot-api.mjs';
// @ts-expect-error — .mjs без типов
import { MockVkApi } from './mock-vk-api.mjs';
import { TelegramAdapter } from '../src/channels/telegram.js';
import { VkAdapter } from '../src/channels/vk.js';
import type { Inbound } from '../src/channels/types.js';
import { MediaStore, TG_DOWNLOAD_MAX_BYTES, mediaDedupeKey, sanitizeMediaName, type MediaFetchOps } from '../src/core/media.js';
import { AskRegistry } from '../src/core/ask.js';
import { ChainRegistry } from '../src/core/chain.js';
import { SessionRegistry } from '../src/core/session.js';
import { HistoryStore, taskSlug } from '../src/core/history.js';
import { validateConfig } from '../src/config.js';
import { downloadInboundMedia, processInbound, type InboundContext } from '../src/daemon.js';
import { handleTgCheck, type ToolsDeps, type Wake } from '../src/mcp/tools.js';

const CHAT = -1001234567890;

let bot: { baseUrl: string; port: number; close: () => Promise<void> };
let vk: InstanceType<typeof MockVkApi>;
let stateDir: string;

beforeAll(async () => {
  bot = await startMockBot();
  vk = new MockVkApi();
  await vk.start();
});

afterAll(async () => {
  await bot.close();
  await vk.close();
});

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'media-inbound-'));
  (vk as any).queue.length = 0;
  (vk as any).log.length = 0;
  (vk as any).docGetByIdMode = 'url';
});

afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

async function injectTg(update: Record<string, unknown>): Promise<void> {
  await fetch(`${bot.baseUrl}/_inject`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ update }),
  });
}

function makeTgAdapter(warnings: string[] = []): TelegramAdapter {
  return new TelegramAdapter({
    token: 'test-token',
    baseUrl: bot.baseUrl,
    chatId: CHAT,
    stateDir,
    pollTimeoutSec: 0.2,
    backoff: { baseMs: 5, capMs: 40, factor: 2, maxRetries: 3 },
    warn: (l) => warnings.push(l),
    log: () => {},
  });
}

// ============================================================ A. mapUpdate media

describe('A: TG mapUpdate — медиа из входящих апдейтов', () => {
  it('photo: берётся ПОСЛЕДНИЙ элемент массива (самый большой) + caption', async () => {
    const warns: string[] = [];
    const adapter = makeTgAdapter(warns);
    await injectTg({
      update_id: 100,
      message: {
        message_id: 10,
        chat: { id: CHAT },
        date: Math.floor(Date.now() / 1000),
        photo: [
          { file_id: 'small', file_unique_id: 's1', width: 90, height: 67 },
          { file_id: 'mid', file_unique_id: 'm1', width: 320, height: 240 },
          { file_id: 'best', file_unique_id: 'b1', width: 1280, height: 960, file_size: 45678 },
        ],
        caption: 'график сборки',
      },
    });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].media).toHaveLength(1);
    expect(inbounds[0].media![0]).toEqual({ kind: 'photo', fileId: 'best', sizeBytes: 45678, caption: 'график сборки' });
  });

  it('document/voice/video/animation/sticker/audio → все kind с полями; text не ломается', async () => {
    const warns: string[] = [];
    const adapter = makeTgAdapter(warns);
    await injectTg({
      update_id: 101,
      message: {
        message_id: 11,
        chat: { id: CHAT },
        document: { file_id: 'doc1', file_name: 'otchyot.pdf', mime_type: 'application/pdf', file_size: 999 },
        voice: { file_id: 'v1', mime_type: 'audio/ogg', file_size: 500 },
        video: { file_id: 'vid1', mime_type: 'video/mp4', file_size: 700 },
        animation: { file_id: 'an1', file_name: 'clip.gif', mime_type: 'video/mp4' },
        sticker: { file_id: 'st1' },
        audio: { file_id: 'au1', file_name: 'track.mp3', mime_type: 'audio/mpeg', file_size: 300 },
        caption: 'набор',
      },
    });
    // текст + медиа сосуществуют (отдельный апдейт с text+caption)
    await injectTg({
      update_id: 102,
      message: { message_id: 12, chat: { id: CHAT }, text: 'привет', caption: undefined },
    });
    const inbounds = await adapter.updates();
    const mediaIb = inbounds.find((i) => i.msgId === 11)!;
    expect(mediaIb.media!.map((m) => m.kind)).toEqual(['document', 'voice', 'video', 'animation', 'sticker', 'audio']);
    const doc = mediaIb.media![0];
    expect(doc).toMatchObject({ kind: 'document', fileId: 'doc1', fileName: 'otchyot.pdf', mime: 'application/pdf', sizeBytes: 999 });
    const textIb = inbounds.find((i) => i.msgId === 12)!;
    expect(textIb.text).toBe('привет');
    expect(textIb.media).toBeUndefined();
  });

  it('getFileRef/downloadFile: getFile → file_path → GET /file/bot<token>/<path>', async () => {
    const adapter = makeTgAdapter();
    const ref = await adapter.getFileRef('f-42');
    expect(ref.filePath).toBe('photos/f-42.jpg');
    const buf = await adapter.downloadFile(ref.filePath);
    expect(buf.toString('utf8')).toBe(`mockmedia:${ref.filePath}`);
  });
});

describe('A: VK mapUpdate — attachments[] медиа', () => {
  it('photo (max width sizes[].url) + doc (owner_id/doc_id/title/ext/size)', async () => {
    const warns: string[] = [];
    const adapter = new VkAdapter({
      groupId: 12345,
      token: 'vk-token',
      baseUrl: `${vk.baseUrl}/method/`,
      warn: (l) => warns.push(l),
      log: () => {},
    });
    // Task-41: инъекция через шов буфера адаптера (без фонового lp-поллинга против мока).
    adapter.pushRawUpdate({
      group_id: 12345,
      type: 'message_new',
      object: {
        message: {
          date: Math.floor(Date.now() / 1000),
          from_id: 60638058,
          id: 500,
          out: 0,
          peer_id: 60638058,
          text: 'вот файлы',
          attachments: [
            vk.photoAttachment(),
            vk.docAttachment({ title: 'otchyot.pdf', ext: 'pdf', size: 4321 }),
          ],
        },
      },
    });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].text).toBe('вот файлы');
    expect(inbounds[0].media).toHaveLength(2);
    // photo: прямая ссылка на макс. ширину (w=604)
    expect(inbounds[0].media![0]).toMatchObject({ kind: 'photo', url: `${vk.baseUrl}/download/photo_x.jpg` });
    expect(inbounds[0].media![1]).toMatchObject({
      kind: 'document',
      ownerId: vk.ownerId,
      mime: 'application/pdf',
      fileName: 'otchyot.pdf',
      sizeBytes: 4321,
    });
    expect(typeof inbounds[0].media![1].docId).toBe('number');
  });

  it('прочие типы (audio/video/link…) — пропуск с warn «пока не поддерживается» (1 строка)', async () => {
    const warns: string[] = [];
    const adapter = new VkAdapter({
      groupId: 12345,
      token: 'vk-token',
      baseUrl: `${vk.baseUrl}/method/`,
      warn: (l) => warns.push(l),
      log: () => {},
    });
    // Task-41: инъекция через шов буфера адаптера (без фонового lp-поллинга против мока).
    adapter.pushRawUpdate({
      group_id: 12345,
      type: 'message_new',
      object: {
        message: {
          date: Math.floor(Date.now() / 1000),
          from_id: 60638058,
          id: 501,
          out: 0,
          peer_id: 60638058,
          attachments: [
            { type: 'audio', audio: { id: 1 } },
            { type: 'audio', audio: { id: 2 } }, // второй аудио — тот же warn НЕ дублируется
            { type: 'video', video: { id: 3 } },
            { type: 'link', link: { url: 'https://example.com' } },
          ],
        },
      },
    });
    const inbounds = await adapter.updates();
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].media).toBeUndefined();
    const mediaWarns = warns.filter((w) => w.includes('пока не поддерживается'));
    expect(mediaWarns.sort()).toEqual([
      'media kind audio: пока не поддерживается',
      'media kind link: пока не поддерживается',
      'media kind video: пока не поддерживается',
    ]);
  });

  it('resolveDocUrl: docs.getById → items[0].url; режимы no_url/error → undefined', async () => {
    const adapter = new VkAdapter({ groupId: 12345, token: 'vk-token', baseUrl: `${vk.baseUrl}/method/`, log: () => {}, warn: () => {} });
    expect(await adapter.resolveDocUrl(vk.ownerId, 7)).toBe(`${vk.baseUrl}/download/report.pdf`);
    vk.docGetByIdMode = 'no_url';
    expect(await adapter.resolveDocUrl(vk.ownerId, 8)).toBeUndefined();
    vk.docGetByIdMode = 'error';
    expect(await adapter.resolveDocUrl(vk.ownerId, 9)).toBeUndefined();
    vk.docGetByIdMode = 'url';
  });
});

// ============================================================ B. download-пайплайн

function fakeOps(over: Partial<MediaFetchOps> = {}): MediaFetchOps {
  return {
    tgGetFile: async (fileId) => ({ filePath: `photos/${fileId}.jpg` }),
    tgDownload: async (p) => Buffer.from(`body:${p}`, 'utf8'),
    vkDocUrl: async () => 'https://cdn.example/doc.pdf',
    fetchBuffer: async (url) => Buffer.from(`vkbody:${url}`, 'utf8'),
    ...over,
  };
}

describe('B: MediaStore — скачивание, dedupe, sanitize, TTL', () => {
  it('sanitizeMediaName: basename + strip ../ + кап 120 + дефолтное расширение по mime/kind', () => {
    expect(sanitizeMediaName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeMediaName('..\\..\\evil.doc', undefined, 'document')).toBe('evil.doc');
    expect(sanitizeMediaName('a b/../../../shot.png')).toBe('shot.png');
    // кап 120 символов (расширение сохраняется)
    const long = sanitizeMediaName(`${'x'.repeat(200)}.pdf`);
    expect(long.length).toBeLessThanOrEqual(120);
    expect(long.endsWith('.pdf')).toBe(true);
    // дефолтное расширение: mime или kind
    expect(sanitizeMediaName(undefined, 'image/png')).toMatch(/\.png$/);
    expect(sanitizeMediaName(undefined, undefined, 'voice')).toMatch(/\.oga$/);
    expect(sanitizeMediaName('', 'audio/mpeg', 'audio')).toMatch(/\.mp3$/);
    // без mime/kind расширение не навязывается
    expect(sanitizeMediaName('notes')).toBe('notes');
    // control/unsafe-символы → '_'
    expect(sanitizeMediaName('re\u0000port\u001b[1m.txt')).toBe('re_port__1m.txt');
  });

  it('download-пайплайн: TG getFile+download → файл на диске + meta.jsonl + seen.json', async () => {
    const store = new MediaStore(stateDir, { warn: () => {} });
    const warns: string[] = [];
    const ref = await store.store(
      { sessionKey: 'agent-1', channel: 'telegram', msgId: 10, item: { kind: 'photo', fileId: 'file-a', sizeBytes: 100 } },
      fakeOps(),
    );
    expect(ref.localPath).toBeDefined();
    expect(existsSync(ref.localPath!)).toBe(true);
    expect(readFileSync(ref.localPath!, 'utf8')).toBe('body:photos/file-a.jpg');
    expect(ref.sourceFileId).toBe('file-a');
    // meta-строка
    const meta = readFileSync(join(store.dir(), 'meta.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(meta).toHaveLength(1);
    expect(meta[0]).toMatchObject({ sessionKey: 'agent-1', channel: 'telegram', msgId: 10, kind: 'photo', localPath: ref.localPath, sourceRef: 'file-a' });
    // seen
    const seen = JSON.parse(readFileSync(join(store.dir(), 'seen.json'), 'utf8'));
    expect(seen[mediaDedupeKey('telegram', { kind: 'photo', fileId: 'file-a' })].localPath).toBe(ref.localPath);
    void warns;
  });

  it('>20MB: file_size больше лимита getFile → meta-only + warn (без скачивания)', async () => {
    const warns: string[] = [];
    const store = new MediaStore(stateDir, { warn: (l) => warns.push(l) });
    let downloaded = 0;
    const ops = fakeOps({ tgDownload: async (p) => { downloaded++; return Buffer.from(p); } });
    const ref = await store.store(
      { sessionKey: 's', channel: 'telegram', msgId: 11, item: { kind: 'document', fileId: 'big', sizeBytes: TG_DOWNLOAD_MAX_BYTES + 1 } },
      ops,
    );
    expect(downloaded).toBe(0);
    expect(ref.localPath).toBeUndefined();
    expect(warns.some((w) => w.includes('20MB'))).toBe(true);
    const meta = readFileSync(join(store.dir(), 'meta.jsonl'), 'utf8');
    expect(meta).toContain('"kind":"document"');
    expect(meta).not.toContain('localPath');
  });

  it('getFile-ошибка → meta-only + warn (входящее не блокируется)', async () => {
    const warns: string[] = [];
    const store = new MediaStore(stateDir, { warn: (l) => warns.push(l) });
    const ref = await store.store(
      { sessionKey: 's', channel: 'telegram', msgId: 12, item: { kind: 'photo', fileId: 'missing-x' } },
      fakeOps({ tgGetFile: async () => { throw new Error('file id is invalid'); } }),
    );
    expect(ref.localPath).toBeUndefined();
    expect(warns.some((w) => w.includes('getFile') || w.includes('meta-only'))).toBe(true);
  });

  it('dedupe: повторный апдейт с тем же fileId → БЕЗ повторного скачивания, meta ссылается на файл', async () => {
    const store = new MediaStore(stateDir, { warn: () => {} });
    let downloads = 0;
    const ops = fakeOps({ tgDownload: async (p) => { downloads++; return Buffer.from(p); } });
    const first = await store.store({ sessionKey: 's', channel: 'telegram', msgId: 20, item: { kind: 'photo', fileId: 'dup-1' } }, ops);
    const second = await store.store({ sessionKey: 's', channel: 'telegram', msgId: 20, item: { kind: 'photo', fileId: 'dup-1' } }, ops);
    expect(downloads).toBe(1);
    expect(second.localPath).toBe(first.localPath);
    // две meta-строки с одинаковым localPath
    const lines = readFileSync(join(store.dir(), 'meta.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!).localPath).toBe(first.localPath);
    // files on disk — один
    const files = readFileSync(join(store.dir(), 'seen.json'), 'utf8');
    expect(files).toContain(first.localPath);
  });

  it('VK photo: прямой GET url; VK doc: docs.getById → url → GET; без URL → meta-only', async () => {
    const warns: string[] = [];
    const store = new MediaStore(stateDir, { warn: (l) => warns.push(l) });
    // photo — прямая ссылка
    const photoRef = await store.store(
      { sessionKey: 'vk-sess', channel: 'vk', msgId: 30, item: { kind: 'photo', url: 'https://cdn.example/photo_x.jpg' } },
      fakeOps(),
    );
    expect(photoRef.localPath).toBeDefined();
    expect(readFileSync(photoRef.localPath!, 'utf8')).toContain('vkbody:https://cdn.example/photo_x.jpg');
    // doc — docs.getById даёт url
    const docRef = await store.store(
      { sessionKey: 'vk-sess', channel: 'vk', msgId: 31, item: { kind: 'document', ownerId: 12345, docId: 77, mime: 'application/pdf', fileName: 'report.pdf' } },
      fakeOps(),
    );
    expect(docRef.localPath).toBeDefined();
    expect(existsSync(docRef.localPath!)).toBe(true);
    // docs.getById без URL → meta-only + warn
    const noUrlRef = await store.store(
      { sessionKey: 'vk-sess', channel: 'vk', msgId: 32, item: { kind: 'document', ownerId: 12345, docId: 78 } },
      fakeOps({ vkDocUrl: async () => undefined }),
    );
    expect(noUrlRef.localPath).toBeUndefined();
    expect(warns.some((w) => w.includes('meta-only'))).toBe(true);
  });

  it('path traversal: sessionKey/fileName с ../ не вырываются за downloads/', async () => {
    const store = new MediaStore(stateDir, { warn: () => {} });
    const ref = await store.store(
      { sessionKey: '../../../escape', channel: 'telegram', msgId: 40, item: { kind: 'photo', fileId: 'trav-1' } },
      fakeOps(),
    );
    expect(ref.localPath).toBeDefined();
    expect(ref.localPath!.startsWith(store.dir() + '/')).toBe(true);
    expect(existsSync(ref.localPath!)).toBe(true);
  });

  it('TTL sweep: файлы старше TTL удаляются + meta-строки и seen-записи чистятся, warn со счётчиком', async () => {
    const warns: string[] = [];
    const dayMs = 24 * 60 * 60 * 1000;
    // «сейчас» демона — через 8 дней после реального времени файла
    const realNow = Date.now();
    const store = new MediaStore(stateDir, { warn: (l) => warns.push(l), now: () => realNow + 8 * dayMs });
    const ref = await store.store({ sessionKey: 'ttl-s', channel: 'telegram', msgId: 50, item: { kind: 'photo', fileId: 'old-1' } }, fakeOps());
    expect(ref.localPath).toBeDefined();
    // свежий файл для проверки «не снести всё подряд»
    const fresh = await store.store({ sessionKey: 'ttl-s', channel: 'telegram', msgId: 51, item: { kind: 'photo', fileId: 'fresh-1' } }, fakeOps());
    // mtime файлов = реальное сейчас (≈ realNow); cutoff = realNow + 8d - 7d = realNow + 1d → оба старше? нет:
    // fresh тоже старше. Для дифференциации ставим fresh-файлу mtime = «сейчас демона».
    utimesSync(fresh.localPath!, new Date(realNow + 8 * dayMs), new Date(realNow + 8 * dayMs));
    const removed = store.sweepTtl(7);
    expect(removed).toBe(1);
    expect(existsSync(ref.localPath!)).toBe(false); // старый удалён
    expect(existsSync(fresh.localPath!)).toBe(true); // свежий жив
    const meta = readFileSync(join(store.dir(), 'meta.jsonl'), 'utf8');
    expect(meta).not.toContain(ref.localPath);
    expect(meta).toContain(fresh.localPath);
    const seen = JSON.parse(readFileSync(join(store.dir(), 'seen.json'), 'utf8'));
    const staleKey = mediaDedupeKey('telegram', { kind: 'photo', fileId: 'old-1' });
    expect(seen[staleKey]).toBeUndefined();
    expect(warns.some((w) => w.includes('удалено файлов — 1'))).toBe(true);
  });
});

// ============================================================ C. processInbound — history media

describe('C: processInbound — media в user-записи истории + wake', () => {
  let deps: ToolsDeps;
  let wakeCalls: Array<{ target: string; message: string }>;
  let warns: string[];
  let store: MediaStore;

  function makeCtx(): InboundContext {
    return { deps, warnedNoShortId: new Set(), log: () => {}, warn: (l) => warns.push(l), media: store };
  }

  beforeEach(() => {
    const config = validateConfig({ stateDir });
    wakeCalls = [];
    warns = [];
    store = new MediaStore(stateDir, { warn: (l) => warns.push(l) });
    deps = {
      config,
      sessions: new SessionRegistry(stateDir),
      asks: new AskRegistry(stateDir),
      chain: new ChainRegistry(stateDir),
      history: new HistoryStore(stateDir, config.historyDir),
      adapters: new Map(),
      wake: {
        default: 'poll',
        intercomAvailable: async () => true,
        send: (target: string, message: string) => { wakeCalls.push({ target, message }); },
      } as Wake,
      stateDir,
    };
  });

  /** Стаб TG-адаптер с media-операциями для downloadInboundMedia. */
  function stubTgAdapter(): any {
    return {
      name: 'telegram',
      capabilities: () => ({ buttons: true, nativeReply: true, edit: false, textLimit: 4096, fileUpload: true }),
      send: async () => ({ msgId: 1 }),
      updates: async () => [] as Inbound[],
      getFileRef: async (fileId: string) => ({ filePath: `photos/${fileId}.jpg` }),
      downloadFile: async (p: string) => Buffer.from(`stub:${p}`, 'utf8'),
    };
  }

  it('входящее фото → user-запись истории с media[].localPath существующего файла; wake содержит media-строку', async () => {
    deps.sessions.register('agent-m', 'медиа задача', 1000);
    deps.chain.nextHead('agent-m', 'telegram', 10);
    deps.adapters.set('telegram', stubTgAdapter());

    await processInbound(makeCtx(), {
      channel: 'telegram',
      chatId: CHAT,
      msgId: 60,
      media: [{ kind: 'photo', fileId: 'ph-1', caption: 'скриншот' }],
    });

    const entries = deps.history.readSession(taskSlug('медиа задача'));
    const userEntry = entries.find((e) => e.from === 'user');
    expect(userEntry).toBeDefined();
    expect(userEntry!.media).toHaveLength(1);
    expect(userEntry!.media![0].kind).toBe('photo');
    expect(userEntry!.media![0].caption).toBe('скриншот');
    expect(existsSync(userEntry!.media![0].localPath!)).toBe(true);
    // media-only входящее → wake-текст с media-строкой
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0].message).toContain('📎 photo');
    expect(wakeCalls[0].message).toContain(userEntry!.media![0].localPath!);
  });

  it('скачивание упало (адаптер без getFile) → запись истории всё равно сделана, meta-only', async () => {
    deps.sessions.register('agent-m2', 'задача', 1000);
    deps.chain.nextHead('agent-m2', 'telegram', 11);
    // адаптер WITHOUT media-операциями
    deps.adapters.set('telegram', {
      name: 'telegram',
      capabilities: () => ({ buttons: true, nativeReply: true, edit: false, textLimit: 4096, fileUpload: true }),
      send: async () => ({ msgId: 1 }),
      updates: async () => [] as Inbound[],
    } as any);

    await processInbound(makeCtx(), {
      channel: 'telegram',
      chatId: CHAT,
      msgId: 61,
      text: 'текст+фото',
      media: [{ kind: 'photo', fileId: 'ph-x' }],
    });

    const entries = deps.history.readSession(taskSlug('задача'));
    const userEntry = entries.find((e) => e.from === 'user');
    expect(userEntry!.text).toBe('текст+фото');
    expect(userEntry!.media![0].localPath).toBeUndefined(); // meta-only
    expect(warns.some((w) => w.includes('getFile/download'))).toBe(true);
  });

  it('без ctx.media — скачивание пропускается warn-ом, маршрутизация не ломается', async () => {
    deps.sessions.register('agent-m3', 'задача 3', 1000);
    deps.chain.nextHead('agent-m3', 'telegram', 12);
    const ctx: InboundContext = { deps, warnedNoShortId: new Set(), log: () => {}, warn: (l) => warns.push(l) };
    await processInbound(ctx, { channel: 'telegram', chatId: CHAT, msgId: 62, media: [{ kind: 'photo', fileId: 'z' }] });
    expect(warns.some((w) => w.includes('хранилище downloads недоступно'))).toBe(true);
  });

  it('R25#4: бюджет — медленный адаптер не укладывается → refs урезаны + warn «бюджет», безthrow', async () => {
    deps.adapters.set('telegram', {
      ...stubTgAdapter(),
      getFileRef: async (fileId: string) => {
        await new Promise((r) => setTimeout(r, 40)); // медленнее бюджета 10мс
        return { filePath: `photos/${fileId}.jpg` };
      },
    } as any);
    const inbound: Inbound = {
      channel: 'telegram',
      chatId: CHAT,
      msgId: 70,
      media: [
        { kind: 'photo', fileId: 'ph-budget-1' },
        { kind: 'photo', fileId: 'ph-budget-2' },
        { kind: 'photo', fileId: 'ph-budget-3' },
      ],
    };
    const started = Date.now();
    const refs = await downloadInboundMedia(makeCtx(), inbound, 'agent-m-budget', 10);
    expect(Date.now() - started).toBeLessThan(2_000); // не ждём 3×40мс+ хвосты
    expect(refs === undefined || refs.length < 3).toBe(true);
    expect(warns.some((w) => w.includes('бюджет'))).toBe(true);
  });
});

// ============================================================ D. tg_check рендер media

describe('D: tg_check — media-строки в inbox', () => {
  it('inbox-запись с media показывает kind + localPath + caption', async () => {
    const config = validateConfig({ stateDir });
    const deps: ToolsDeps = {
      config,
      sessions: new SessionRegistry(stateDir),
      asks: new AskRegistry(stateDir),
      chain: new ChainRegistry(stateDir),
      history: new HistoryStore(stateDir, config.historyDir),
      adapters: new Map(),
      wake: { default: 'poll', intercomAvailable: async () => false },
      stateDir,
    };
    deps.sessions.register('agent-check', 'чек медиа', 1000);
    const fakePath = join(stateDir, 'downloads', 'agent-check', '123_photo.jpg');
    mkdirSync(join(stateDir, 'downloads', 'agent-check'), { recursive: true });
    writeFileSync(fakePath, 'x');
    deps.history.write(taskSlug('чек медиа'), 'inbound_x', {
      ts: 5000,
      channel: 'telegram',
      from: 'user',
      text: 'вот скрин',
      msgIds: [9],
      media: [{ kind: 'photo', localPath: fakePath, mime: 'image/jpeg', caption: 'скриншот упавшего теста' }],
    });

    const res = await handleTgCheck(deps, { session_to: 'agent-check' });
    const body = JSON.parse((res.content[0] as { text: string }).text) as { inbox: Array<{ text: string; media?: unknown[] }> };
    expect(body.count).toBe(1);
    expect(body.inbox[0].text).toContain('📎 photo');
    expect(body.inbox[0].text).toContain(fakePath);
    expect(body.inbox[0].text).toContain('скриншот упавшего теста');
    // структурное поле media не потеряно
    expect(body.inbox[0].media).toHaveLength(1);
  });
});

// ============================================================ e2e-задел: mock getFile/download

describe('mock TG API: getFile + /file/ (для e2e)', () => {
  it('getFile → file_path; /file/ отдаёт байты; missing-* → 404', async () => {
    const res = await fetch(`${bot.baseUrl}/bot-test-token/getFile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file_id: 'e2e-file-1' }),
    });
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.result.file_path).toBe('photos/e2e-file-1.jpg');
    const dl = await fetch(`${bot.baseUrl}/file/bot-test-token/${body.result.file_path}`);
    expect(dl.ok).toBe(true);
    expect(await dl.text()).toBe('mockmedia:photos/e2e-file-1.jpg');
    const miss = await fetch(`${bot.baseUrl}/bot-test-token/getFile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file_id: 'missing-1' }),
    });
    expect(miss.status).toBe(404);
  });
});