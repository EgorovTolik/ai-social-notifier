import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { TgNotifierError } from './errors.js';
import type { Button, InboundMediaKind } from '../channels/types.js';

export type HistoryFrom = 'agent' | 'user' | 'system';

/** Task-33: ссылка на входящее медиа в user-записи истории (file уже на ФС демона). */
export interface MediaRef {
  kind: InboundMediaKind;
  /** Локальный путь <stateDir>/downloads/<session>/<ts>_<name>; undefined — meta-only (>20MB/ошибка). */
  localPath?: string;
  mime?: string;
  sizeBytes?: number;
  caption?: string;
  /** TG file_id / VK `ownerId_docId` / VK photo url. */
  sourceFileId?: string;
}

export interface HistoryEntry {
  ts: number;
  channel: string;
  from: HistoryFrom;
  text: string;
  buttons?: Button[];
  msgIds?: (string | number)[];
  /** R16#2: id'шки message_event (VK button-click) — заменяют msgIds, когда id не числовой. */
  eventIds?: string[];
  chunk?: number;
  mirrored?: string[];
  /** Task-27: id получателя (fan-out recipients[]) — TG chat_id / VK peer_id. */
  recipient?: string | number;
  /** Task-33: входящие медиа user-записи (readers терпят отсутствие поля). */
  media?: MediaRef[];
  /** Task-37: user-запись — сообщение было переслано (fwd). */
  forwarded?: boolean;
  /** Task-37: от кого переслано (id либо имя anonymous-форварда). */
  forwardFrom?: string | number;
}

/**
 * task → directory slug: lowercase, spaces → '-', keep letters/digits/'-'
 * (incl. unicode letters — кириллица остаётся в имени файла), trim dashes,
 * cut at 40 chars. Empty result → 'untitled'.
 */
export function taskSlug(task: string): string {
  const slug = task
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}-]+/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/[\uD800-\uDBFF]$/, '') // don't end on a dangling high surrogate
    .replace(/-+$/g, '');
  return slug === '' ? 'untitled' : slug;
}

/** Reject path-unsafe or empty slug/askId (no traversal, no separators). */
function assertSafeSegment(value: string, what: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TgNotifierError('VALIDATION', `HistoryStore: пустой ${what}.`);
  }
  if (value.includes('/') || value.includes('\\') || value.includes('..')) {
    throw new TgNotifierError('VALIDATION', `HistoryStore: недопустимый ${what} "${value}" (запрещены /, \\, ..).`);
  }
}

/** History Store: history/<task-slug>/<ask_id>.jsonl. */
export class HistoryStore {
  private readonly rootDir: string;

  constructor(stateDir: string, historyRoot?: string) {
    this.rootDir = historyRoot ?? join(stateDir, 'history');
  }

  filePath(slug: string, askId: string): string {
    assertSafeSegment(slug, 'slug');
    assertSafeSegment(askId, 'askId');
    return join(this.rootDir, slug, `${askId}.jsonl`);
  }

  /** Append one entry to history/<slug>/<askId>.jsonl. */
  write(slug: string, askId: string, entry: HistoryEntry): void {
    assertSafeSegment(slug, 'slug');
    assertSafeSegment(askId, 'askId');
    const dir = join(this.rootDir, slug);
    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify(entry);
    appendFileSync(join(dir, `${askId}.jsonl`), `${line}\n`, 'utf8');
  }

  listSlugs(): string[] {
    if (!existsSync(this.rootDir)) return [];
    return readdirSync(this.rootDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  }

  readAsk(slug: string, askId: string): HistoryEntry[] {
    assertSafeSegment(slug, 'slug');
    assertSafeSegment(askId, 'askId');
    const path = join(this.rootDir, slug, `${askId}.jsonl`);
    if (!existsSync(path)) return [];
    return parseJsonl(readFileSync(path, 'utf8'), `${slug}/${askId}.jsonl`).sort((a, b) => a.ts - b.ts);
  }

  /** All asks of a session-task slug, sorted by ts. */
  readSession(slug: string): HistoryEntry[] {
    assertSafeSegment(slug, 'slug');
    const dir = join(this.rootDir, slug);
    if (!existsSync(dir)) return [];
    const entries: HistoryEntry[] = [];
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith('.jsonl')) continue;
      entries.push(...parseJsonl(readFileSync(join(dir, file), 'utf8'), `${slug}/${file}`));
    }
    return entries.sort((a, b) => a.ts - b.ts);
  }

  /** Optional markdown render (DESIGN.md: `.md` рендер по требованию). */
  static renderMarkdown(entries: HistoryEntry[], title?: string): string {
    const lines: string[] = [];
    if (title) lines.push(`# ${title}`, '');
    for (const e of entries) {
      const when = new Date(e.ts).toISOString();
      const mirrored = e.mirrored?.length ? ` [mirror: ${e.mirrored.join(', ')}]` : '';
      lines.push(`- **${when}** \`${e.channel}\` (${e.from})${mirrored}: ${e.text}`);
    }
    return `${lines.join('\n')}\n`;
  }
}

/**
 * Parse JSONL, skipping corrupt lines instead of failing the whole read:
 * each bad line is counted and reported via console.warn with the file label
 * and the 1-based line numbers of skipped rows. Valid lines are kept.
 */
function parseJsonl(raw: string, label: string): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  const badLines: number[] = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    try {
      entries.push(JSON.parse(line) as HistoryEntry);
    } catch {
      badLines.push(i + 1);
    }
  }
  if (badLines.length > 0) {
    console.warn(`[history] ${label}: пропущено ${badLines.length} битая строка(и) JSONL: строки ${badLines.join(', ')}`);
  }
  return entries;
}