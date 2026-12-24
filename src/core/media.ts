// src/core/media.ts — Task-33: входящие медиа (user → агент): хранилище downloads/,
// meta.jsonl, dedupe seen.json, TTL-sweep. Скачивание warn-only: ошибка не блокирует
// маршрутизацию входящего (daemon пишет meta-only + warn).
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { InboundMedia, InboundMediaKind } from '../channels/types.js';
import type { MediaRef } from './history.js';

/** Task-33: лимит Bot API getFile — файлы больше 20MB ботом не скачиваются. */
export const TG_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
/** Task-33: кап длины sanitizedName файла в downloads/. */
export const MEDIA_NAME_MAX_LEN = 120;

/** Расширение по mime/kind для файлов без имени/расширения. */
const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.oga',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
};
const KIND_EXT: Record<InboundMediaKind, string> = {
  photo: '.jpg',
  document: '.bin',
  voice: '.oga',
  video: '.mp4',
  animation: '.mp4',
  audio: '.mp3',
  sticker: '.webp',
};

/**
 * Task-33: санитизация имени файла входящего медиа — basename (strip ../ и разделителей),
 * control/unsafe-символы → '_', кап 120 символов (расширение сохраняется), дефолтное
 * расширение по mime/kind если у имени нет расширения.
 */
export function sanitizeMediaName(name: string | undefined, mime?: string, kind?: InboundMediaKind): string {
  let base = typeof name === 'string' ? name : '';
  base = base.replace(/^.*[\\/]/, ''); // basename (обе системы разделителей)
  base = base.replace(/\.\./g, '_').replace(/^\.+/, '_'); // strip ../ и ведущие точки
  base = base.replace(/[\u0000-\u001f\u007f"\\]/g, '_'); // control + кавычки/бэкслеш
  base = base.replace(/[^\p{L}\p{N}._-]/gu, '_');
  if (base === '' || /^_+$/.test(base)) base = `media${kind !== undefined ? `_${kind}` : ''}`;
  // кап 120 символов с сохранением расширения
  if (base.length > MEDIA_NAME_MAX_LEN) {
    const dot = base.lastIndexOf('.');
    const ext = dot > 0 && dot >= base.length - 12 ? base.slice(dot) : '';
    base = `${base.slice(0, MEDIA_NAME_MAX_LEN - ext.length)}${ext}`.slice(0, MEDIA_NAME_MAX_LEN);
  }
  // дефолтное расширение: только если задан mime или kind и у имени нет собственного расширения
  const hasExt = /\.[A-Za-z0-9]{1,8}$/.test(base);
  if (!hasExt && (mime !== undefined || kind !== undefined)) {
    const ext = (mime !== undefined ? MIME_EXT[mime.toLowerCase()] : undefined) ?? (kind !== undefined ? KIND_EXT[kind] : '.bin');
    base += ext;
  }
  return base;
}

/** Ключ dedupe в seen.json: TG file_id / VK ownerId_docId / VK photo url-hash. */
export function mediaDedupeKey(channel: string, item: InboundMedia, idx?: number): string {
  if (channel === 'telegram' && item.fileId !== undefined) return `tg:${item.fileId}`;
  if (channel === 'vk') {
    if (item.kind === 'photo' && item.url !== undefined) {
      return `vk:photo:${createHash('sha1').update(item.url).digest('hex').slice(0, 16)}`;
    }
    if (item.ownerId !== undefined && item.docId !== undefined) return `vk:doc:${item.ownerId}_${item.docId}`;
  }
  // R25#5: fallback — к itemId добавляем индекс элемента в апдейте: разные медиа БЕЗ id
  // (ни fileId/url/owner_doc) в одной пачке больше не коллизируют в один seen-ключ.
  // Индекс стабилен для повторных апдейтов того же сообщения → dedupe по-прежнему работает.
  const raw = `${channel}:${item.kind}:${item.fileId ?? item.url ?? `${item.ownerId}_${item.docId}`}#${idx ?? 0}`;
  return createHash('sha1').update(raw).digest('hex').slice(0, 24);
}

/** Опции канала для скачивания входящего медиа (адаптер демона). */
export interface MediaFetchOps {
  /** TG: getFile(fileId) → file_path (ошибка/отсутствие → meta-only). */
  tgGetFile?(fileId: string): Promise<{ filePath: string; sizeBytes?: number }>;
  /** TG: скачать файл по file_path. */
  tgDownload?(filePath: string): Promise<Buffer>;
  /** VK doc: docs.getById → url или undefined. */
  vkDocUrl?(ownerId: number, docId: number): Promise<string | undefined>;
  /** Общий GET url → Buffer (VK photo/doc прямые ссылки). */
  fetchBuffer(url: string): Promise<Buffer>;
}

/** Дефолтный fetchBuffer (global fetch). */
export async function defaultFetchBuffer(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`download → HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export interface MediaStoreOptions {
  warn?: (line: string) => void;
  /** Инъекция часов (тесты TTL). Default Date.now. */
  now?: () => number;
  /** Инъекция fetch для URL-скачиваний (тесты). Default global fetch. */
  fetchImpl?: (url: string) => Promise<Buffer>;
}

interface SeenEntry {
  localPath: string;
  ts: number;
}

/**
 * Task-33: хранилище входящих медиа — <stateDir>/downloads/<sessionKey>/<ts>_<name>,
 * meta.jsonl (строка на каждый входящий медиа-элемент), seen.json (dedupe).
 */
export class MediaStore {
  private readonly downloadsDir: string;
  private readonly metaPath: string;
  private readonly seenPath: string;
  private readonly warn: (line: string) => void;
  private readonly now: () => number;
  private readonly fetchImpl: (url: string) => Promise<Buffer>;
  private seenCache: Record<string, SeenEntry> | undefined;

  constructor(stateDir: string, opts: MediaStoreOptions = {}) {
    this.downloadsDir = join(stateDir, 'downloads');
    this.metaPath = join(this.downloadsDir, 'meta.jsonl');
    this.seenPath = join(this.downloadsDir, 'seen.json');
    this.warn = opts.warn ?? ((l: string) => console.warn(`[media] ${l}`));
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetchImpl ?? defaultFetchBuffer;
    mkdirSync(this.downloadsDir, { recursive: true });
  }

  /** Корень downloads/ (для тестов/observability). */
  dir(): string {
    return this.downloadsDir;
  }

  /** Каталог сессии внутри downloads/ (sessionKey санитизируется — path traversal невозможен). */
  sessionDir(sessionKey: string): string {
    const safe = String(sessionKey)
      .replace(/[\\/:]/g, '_')
      .replace(/\.\./g, '_')
      .replace(/^[.]+/, '_')
      .replace(/[^A-Za-z0-9._-]/gu, '_')
      .slice(0, 64)
      .replace(/^_+/, '') || 'default';
    return join(this.downloadsDir, safe);
  }

  private loadSeen(): Record<string, SeenEntry> {
    if (this.seenCache !== undefined) return this.seenCache;
    let data: Record<string, SeenEntry> = {};
    try {
      if (existsSync(this.seenPath)) data = JSON.parse(readFileSync(this.seenPath, 'utf8')) as Record<string, SeenEntry>;
    } catch (err) {
      this.warn(`seen.json битый — стартуем с пустого dedupe-сета (${String(err)})`);
    }
    this.seenCache = data;
    return data;
  }

  private saveSeen(seen: Record<string, SeenEntry>): void {
    writeFileSync(this.seenPath, `${JSON.stringify(seen, null, 2)}\n`, 'utf8');
  }

  /**
   * Task-33 §B: скачать входящий медиа-элемент ДО записи inbox/history. Warn-only по контракту:
   * внутренние ошибки гасятся и превращаются в meta-only ref (localPath=undefined).
   * Возвращает MediaRef для HistoryEntry.media[].
   */
  async store(
    ctx: { sessionKey: string; channel: string; msgId: string | number; item: InboundMedia; idx?: number },
    ops: MediaFetchOps,
  ): Promise<MediaRef> {
    const { sessionKey, channel, msgId, item } = ctx;
    // R25#5: idx — позиция элемента в inbound.media (fallback-ключ без id).
    const key = mediaDedupeKey(channel, item, ctx.idx);
    const seen = this.loadSeen();
    const sourceRef =
      channel === 'telegram' ? (item.fileId ?? `msg:${msgId}`)
        : item.kind === 'photo' ? (item.url ?? `vk-doc:${item.ownerId}_${item.docId}`)
          : `${item.ownerId}_${item.docId}`;

    // Dedupe: повторный апдейт → без повторного скачивания; meta ссылается на существующий файл.
    const prior = seen[key];
    if (prior !== undefined && existsSync(prior.localPath)) {
      const ref: MediaRef = {
        kind: item.kind,
        localPath: prior.localPath,
        ...(item.mime !== undefined ? { mime: item.mime } : {}),
        ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
        ...(item.caption !== undefined ? { caption: item.caption } : {}),
        sourceFileId: sourceRef,
      };
      this.appendMeta({ ts: this.now(), sessionKey, channel, msgId, kind: item.kind, localPath: prior.localPath, ...metaExtras(item), sourceRef });
      return ref;
    }

    // 1) Позиция «скачать ли файл»: лимиты TG getFile ≤20MB; остальные источники — прямой GET.
    let buffer: Buffer | undefined;
    try {
      buffer = await this.resolveBuffer(ctx, ops, key);
    } catch (err) {
      this.warn(`${channel} media ${sourceRef}: скачивание не удалось (${err instanceof Error ? err.message : String(err)}) — meta-only`);
    }

    let localPath: string | undefined;
    if (buffer !== undefined) {
      const dir = this.sessionDir(sessionKey);
      mkdirSync(dir, { recursive: true });
      const name = sanitizeMediaName(item.fileName ?? item.url, item.mime, item.kind);
      // уникальность имени: два медиа одной сессии в ту же мс не должны затирать друг друга
      let ts = this.now();
      let candidate = join(dir, `${ts}_${name}`);
      while (existsSync(candidate)) {
        ts += 1;
        candidate = join(dir, `${ts}_${name}`);
      }
      localPath = candidate;
      try {
        writeFileSync(localPath, buffer);
      } catch (err) {
        this.warn(`media ${sourceRef}: запись файла не удалась (${String(err)}) — meta-only`);
        localPath = undefined;
      }
    }

    const seenAfter = this.loadSeen();
    if (localPath !== undefined) seenAfter[key] = { localPath, ts: this.now() };
    else delete seenAfter[key]; // meta-only не dedupe-им: повторный апдейт попробует ещё раз
    this.saveSeen(seenAfter);

    this.appendMeta({
      ts: this.now(),
      sessionKey,
      channel,
      msgId,
      kind: item.kind,
      ...(localPath !== undefined ? { localPath } : {}),
      ...metaExtras(item),
      sourceRef,
    });

    return {
      kind: item.kind,
      ...(localPath !== undefined ? { localPath } : {}),
      ...(item.mime !== undefined ? { mime: item.mime } : {}),
      ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
      ...(item.caption !== undefined ? { caption: item.caption } : {}),
      sourceFileId: sourceRef,
    };
  }

  /** Выбор буфера по каналу/типу: TG getFile+download (лимит 20MB), VK photo/doc прямой GET. */
  private async resolveBuffer(
    ctx: { sessionKey: string; channel: string; msgId: string | number; item: InboundMedia },
    ops: MediaFetchOps,
    key: string,
  ): Promise<Buffer | undefined> {
    const { channel, item } = ctx;
    if (channel === 'telegram') {
      if (item.fileId === undefined) {
        this.warn(`tg media ${key}: без file_id — meta-only`);
        return undefined;
      }
      // Лимит Bot API getFile ≤20MB: file_size больше лимита → meta-only + warn (до запросов).
      if (item.sizeBytes !== undefined && item.sizeBytes > TG_DOWNLOAD_MAX_BYTES) {
        this.warn(`tg media ${key}: размер ${item.sizeBytes}B > лимита getFile 20MB — meta-only`);
        return undefined;
      }
      if (!ops.tgGetFile || !ops.tgDownload) {
        this.warn(`tg media ${key}: адаптер без getFile/download — meta-only`);
        return undefined;
      }
      let ref: { filePath: string; sizeBytes?: number };
      try {
        ref = await ops.tgGetFile(item.fileId);
      } catch (err) {
        this.warn(`tg getFile(${item.fileId}): ${err instanceof Error ? err.message : String(err)} — meta-only`);
        return undefined;
      }
      const declared = ref.sizeBytes ?? item.sizeBytes;
      if (declared !== undefined && declared > TG_DOWNLOAD_MAX_BYTES) {
        this.warn(`tg getFile(${item.fileId}): file_size ${declared}B > лимита 20MB — meta-only`);
        return undefined;
      }
      return await ops.tgDownload(ref.filePath);
    }
    if (channel === 'vk') {
      if (item.kind === 'photo' && item.url !== undefined) {
        return await this.fetchOrWarn(item.url, ops);
      }
      if (item.ownerId !== undefined && item.docId !== undefined) {
        if (!ops.vkDocUrl) {
          this.warn(`vk doc ${item.ownerId}_${item.docId}: адаптер без docs.getById-резолвера — meta-only`);
          return undefined;
        }
        let url: string | undefined;
        try {
          url = await ops.vkDocUrl(item.ownerId, item.docId);
        } catch (err) {
          this.warn(`vk docs.getById(${item.ownerId}_${item.docId}): ${String(err)} — meta-only`);
          return undefined;
        }
        if (url === undefined) {
          this.warn(`vk docs.getById(${item.ownerId}_${item.docId}): URL не получен (метод/права сообщества) — meta-only`);
          return undefined;
        }
        return await this.fetchOrWarn(url, ops);
      }
      this.warn(`vk media ${key}: attachment без url/doc-ссылки — meta-only`);
      return undefined;
    }
    this.warn(`media ${channel}/${item.kind}: неизвестный канал — meta-only`);
    return undefined;
  }

  private async fetchOrWarn(url: string, ops: MediaFetchOps): Promise<Buffer | undefined> {
    try {
      return await ops.fetchBuffer(url);
    } catch (err) {
      this.warn(`media download ${url.slice(0, 120)}: ${err instanceof Error ? err.message : String(err)} — meta-only`);
      return undefined;
    }
  }

  private appendMeta(line: Record<string, unknown>): void {
    mkdirSync(this.downloadsDir, { recursive: true });
    appendFileSync(this.metaPath, `${JSON.stringify(line)}\n`, 'utf8');
  }

  /**
   * Task-33 §B TTL-sweep (при старте демона): удалить файлы старше ttlDays + их meta-строки
   * + seen-записи. Возвращает число удалённых файлов; warn со счётчиком — внутри store'а.
   */
  sweepTtl(ttlDays: number): number {
    if (!Number.isFinite(ttlDays) || ttlDays <= 0) return 0;
    const cutoffMs = this.now() - ttlDays * 24 * 60 * 60 * 1000;
    if (!existsSync(this.downloadsDir)) return 0;
    let removed = 0;
    const removedPaths = new Set<string>();
    for (const session of readdirSync(this.downloadsDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const dir = join(this.downloadsDir, session.name);
      for (const file of readdirSync(dir)) {
        const path = join(dir, file);
        try {
          const st = statSync(path);
          if (!st.isFile()) continue;
          if (st.mtimeMs < cutoffMs) {
            unlinkSync(path);
            removed += 1;
            removedPaths.add(path);
          }
        } catch {
          // гонка (файл уже удалён) — не критично
        }
      }
      // пустой каталог сессии убираем
      try {
        if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
    if (removedPaths.size > 0) {
      // meta.jsonl: выкидываем строки с удалёнными localPath
      if (existsSync(this.metaPath)) {
        const kept = readFileSync(this.metaPath, 'utf8')
          .split('\n')
          .filter((line) => {
            if (line.trim() === '') return false;
            try {
              const parsed = JSON.parse(line) as { localPath?: string };
              return !(parsed.localPath !== undefined && removedPaths.has(parsed.localPath));
            } catch {
              return true; // битую строку не трогаем
            }
          });
        writeFileSync(this.metaPath, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8');
      }
      // seen.json: удаляем записи с удалёнными файлами
      const seen = this.loadSeen();
      let seenChanged = false;
      for (const [k, v] of Object.entries(seen)) {
        if (removedPaths.has(v.localPath)) {
          delete seen[k];
          seenChanged = true;
        }
      }
      if (seenChanged) this.saveSeen(seen);
      this.seenCache = undefined;
    }
    // R25#6: warn только когда что-то реально удалено — на каждом старте «удалено — 0» был шумом.
    if (removed > 0) this.warn(`media TTL sweep (${ttlDays}д): удалено файлов — ${removed}`);
    return removed;
  }
}

function metaExtras(item: InboundMedia): Partial<Record<'mime' | 'sizeBytes' | 'caption', unknown>> {
  const out: Partial<Record<'mime' | 'sizeBytes' | 'caption', unknown>> = {};
  if (item.mime !== undefined) out.mime = item.mime;
  if (item.sizeBytes !== undefined) out.sizeBytes = item.sizeBytes;
  if (item.caption !== undefined) out.caption = item.caption;
  return out;
}