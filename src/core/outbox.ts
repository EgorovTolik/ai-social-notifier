import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TgNotifierError } from './errors.js';

export const CHUNK_SAFETY = 0.95; // запас 5% от лимита канала
export const DEFAULT_FILE_THRESHOLD_CHARS = 8000;

/**
 * Surrogate-safe hard cut by UTF-16 code unit index (Telegram counts the limit in UTF-16 units).
 * If the boundary at `end` splits a surrogate pair (the char AT `end` is a low surrogate,
 * i.e. `end - 1` is its high partner), the boundary moves back by one code unit so no
 * chunk ends with a lone high surrogate and none starts with a lone low surrogate.
 * Lone surrogate во входе останется lone surrogate (garbage-in — не чиним): мы гарантируем
 * корректность только границ разреза, а не валидность самих данных.
 */
export function safeCut(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return Math.min(Math.max(end, 0), text.length);
  const ch = text.charCodeAt(end);
  return ch >= 0xdc00 && ch <= 0xdfff ? end - 1 : end;
}

/** Caption for chunk n of N: `#a3f (2/5)`; single chunk without total → `#a3f`. */
export function formatCaption(shortId: string, index?: number, total?: number): string {
  if (index !== undefined && total !== undefined && total > 1) return `#${shortId} (${index}/${total})`;
  return `#${shortId}`;
}

/**
 * Pure chunker: split text into chunks ≤ floor(limit * 0.95).
 * Boundaries preferred: blank lines (paragraphs) → newlines → hard cut.
 * Empty input → [].
 */
export function chunk(text: string, limit: number): string[] {
  if (text === '') return [];
  const effective = Math.floor(limit * CHUNK_SAFETY);
  // Честнее, чем молча клампнуть: effective < 2 ломает progress-гард hard-cut'а.
  if (effective < 2) {
    throw new TgNotifierError('VALIDATION', `textLimit слишком мал: ${limit} (effective=${effective} < 2).`);
  }

  // atomic units: each line keeps its separator ('' first ever, '\n\n' after blank line, '\n' inside paragraph)
  type Unit = { sep: string; piece: string };
  const units: Unit[] = [];
  const paragraphs = text.split(/\n[ \t]*\n/).filter((p) => p !== '');
  paragraphs.forEach((para, pi) => {
    para.split('\n').forEach((line, li) => {
      const sep = li === 0 ? (pi === 0 ? '' : '\n\n') : '\n';
      units.push({ sep, piece: line });
    });
  });

  const result: string[] = [];
  let current = '';

  for (const unit of units) {
    if (unit.piece.length > effective) {
      // oversized block → hard cut into effective-size slices
      if (current !== '') {
        result.push(current);
        current = '';
      }
      let rest = unit.piece;
      while (rest.length > effective) {
        let cut = safeCut(rest, effective);
        // Progress-гард: на границе lone low surrogate safeCut может опуститься до 0 —
        // иначе срез не продвигается и цикл вечный.
        if (cut <= 0) cut = Math.min(1, effective);
        result.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      current = rest;
      continue;
    }
    const candidate = current === '' ? unit.piece : `${current}${unit.sep}${unit.piece}`;
    if (candidate.length <= effective) {
      current = candidate;
    } else {
      if (current !== '') result.push(current);
      current = unit.piece;
    }
  }
  if (current !== '') result.push(current);
  return result;
}

export interface OutboundPlanOptions {
  text: string;
  shortId: string;
  /** Channel textLimit. */
  limit: number;
  /** thresholdChars from largeMessageAsFile config. */
  thresholdChars?: number;
  fileModeEnabled?: boolean;
  asFile?: boolean;
  now?: number;
  /** Ask id used in the default file name to avoid collisions. */
  askId?: string;
  filesDir?: string; // where to write the attachment when mode === 'file'
  fileName?: string;
}

export interface OutboundPlan {
  mode: 'chunks' | 'file';
  chunks: string[];
  fileName?: string;
  filePath?: string;
  leadText?: string;
}

/** Decide chunks vs file-mode and prepare message bodies (+ file on disk in file-mode). */
export function planOutbound(opts: OutboundPlanOptions): OutboundPlan {
  const threshold = opts.thresholdChars ?? DEFAULT_FILE_THRESHOLD_CHARS;
  const fileModeEnabled = opts.fileModeEnabled ?? true;
  const wantsFile = (opts.asFile === true) || (opts.text.length > threshold && fileModeEnabled);

  if (wantsFile) {
    // askId + random suffix guard against same-millisecond collisions (two asks → two files)
    const rand = Math.random().toString(36).slice(2, 8);
    const idPart = opts.askId ? `${opts.askId}-` : '';
    const fileName = opts.fileName ?? `report-${idPart}${opts.now ?? Date.now()}-${rand}.txt`;
    let filePath: string | undefined;
    if (opts.filesDir !== undefined) {
      mkdirSync(opts.filesDir, { recursive: true });
      filePath = join(opts.filesDir, fileName);
      writeFileSync(filePath, opts.text, 'utf8');
    }
    const firstLines = opts.text.split('\n').slice(0, 5).join('\n');
    let leadText = `${formatCaption(opts.shortId)} Полный отчёт во вложении (${opts.text.length} симв.):\n${firstLines}`;
    // leadText is a message body too — cap it to floor(limit*0.95), appending '…' on truncation.
    // Caption/lead are formed before send, so total length must stay ≤ effective.
    const effective = Math.max(1, Math.floor(opts.limit * CHUNK_SAFETY));
    if (leadText.length > effective) {
      const cut = safeCut(leadText, Math.max(0, effective - 1));
      leadText = `${leadText.slice(0, cut)}…`;
    }
    return { mode: 'file', chunks: [leadText], leadText, fileName, filePath };
  }

  const chunks = chunk(opts.text, opts.limit).map((c) => c);
  // captions are prepended by the caller pipeline once total count is known
  return { mode: 'chunks', chunks };
}

/**
 * Apply `#short (n/N)` captions to a list of chunks.
 * When `limit` is given, each final chunk (caption + body) is guaranteed ≤ floor(limit*0.95):
 * the body is re-cut with budget `effective − len(caption)` before the caption is prepended.
 */
export function captionChunks(shortId: string, chunks: string[], limit?: number): string[] {
  const total = chunks.length;
  const effective = limit !== undefined ? Math.max(1, Math.floor(limit * CHUNK_SAFETY)) : undefined;
  return chunks.map((c, i) => {
    const caption = `${formatCaption(shortId, i + 1, total)} `;
    if (effective === undefined) return `${caption}${c}`;
    // tiny-limit guard: bodyBudget может упасть до 0 → итог «caption + …» превысил бы effective.
    // Честный отказ вместо битого результата (практически недостижимо при TG-лимитах ≥ 4000).
    if (effective < caption.length + 1) {
      throw new TgNotifierError('VALIDATION', 'Подпись длиннее лимита канала');
    }
    // hard budget for the body so captioned chunk fits the channel limit
    const bodyBudget = Math.max(0, effective - caption.length);
    let body = c;
    if (c.length > bodyBudget) {
      // резервируем одну единицу под маркер усечения «…»: итог ≤ effective, хвост не теряется молча
      const cut = safeCut(c, Math.max(0, bodyBudget - 1));
      body = `${c.slice(0, cut)}…`;
    }
    return `${caption}${body}`;
  });
}

/** Per-channel outbox queue (ordering + backpressure primitive). */
export class OutboxQueue<T> {
  private readonly queues = new Map<string, T[]>();

  push(channel: string, item: T): void {
    const q = this.queues.get(channel);
    if (q) q.push(item);
    else this.queues.set(channel, [item]);
  }

  next(channel: string): T | undefined {
    const q = this.queues.get(channel);
    if (!q || q.length === 0) return undefined;
    return q.shift();
  }

  pending(channel: string): number {
    return this.queues.get(channel)?.length ?? 0;
  }

  size(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  channels(): string[] {
    return [...this.queues.keys()];
  }
}