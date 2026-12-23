import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chunk, captionChunks, formatCaption, planOutbound, OutboxQueue } from '../src/core/outbox.js';
import { TgNotifierError } from '../src/core/errors.js';

describe('chunker', () => {
  it('returns [] for empty input', () => {
    expect(chunk('', 4096)).toEqual([]);
  });

  it('returns single chunk when text fits within 0.95*limit', () => {
    const text = 'a'.repeat(100);
    expect(chunk(text, 4096)).toEqual([text]);
  });

  it('produces 1..3 chunks all ≤ 0.95*limit', () => {
    const para = 'слово '.repeat(200).trim(); // ~1200 chars
    const text = [para, para, para].join('\n\n'); // ~3600 chars
    const limit = 2000; // effective 1900 → ≥2 chunks
    const parts = chunk(text, limit);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.length).toBeLessThanOrEqual(3);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(Math.floor(limit * 0.95));
  });

  it('prefers paragraph boundaries', () => {
    const p1 = 'x'.repeat(300);
    const p2 = 'y'.repeat(300);
    const parts = chunk(`${p1}\n\n${p2}`, 400); // effective 380
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe(p1);
    expect(parts[1]).toBe(p2);
  });

  it('hard-cuts a paragraph longer than the limit', () => {
    const longWord = 'z'.repeat(900);
    const parts = chunk(longWord, 400); // effective 380
    expect(parts.length).toBe(Math.ceil(900 / 380));
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(380);
    expect(parts.join('')).toBe(longWord);
  });

  it('splits on newlines before hard cut when paragraphs fit loosely', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line-${i}-` + 'q'.repeat(40));
    const parts = chunk(lines.join('\n'), 200); // effective 190
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(190);
    // no content lost except separator newline normalization
    expect(parts.join('\n').replace(/-/g, '')).toBe(lines.join('\n').replace(/-/g, ''));
  });

  // --- R1 fixes: surrogate safety, CJK/Cyrillic, caption budget, file-name collisions ---

  const loneHigh = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/; // high surrogate without low partner
  const loneLow = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/; // low surrogate without high partner

  it('emoji string longer than the limit → all chunks valid, no lone surrogates, no loss', () => {
    // 'x' shifts emoji pairs onto even indices so a hard cut at effective=380 lands mid-pair
    const text = 'x' + '🚀'.repeat(300); // 601 UTF-16 units
    const limit = 400; // effective 380
    const parts = chunk(text, limit);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(380);
      expect(loneHigh.test(p)).toBe(false);
      expect(loneLow.test(p)).toBe(false);
    }
    expect(parts.join('')).toBe(text); // hard cuts lose nothing
  });

  it('long CJK/Cyrillic text → chunks ≤ effective with correct boundaries', () => {
    const text = '数据报告 '.repeat(400) + 'отчёт '.repeat(200); // BMP chars, 1 unit each
    const limit = 500; // effective 475
    const parts = chunk(text, limit);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(475);
      expect(loneHigh.test(p)).toBe(false);
      expect(loneLow.test(p)).toBe(false);
    }
    expect(parts.join('')).toBe(text); // single oversized piece path keeps separators
  });

  it('formatCaption renders #short (n/N) and single form', () => {
    expect(formatCaption('a3f')).toBe('#a3f');
    expect(formatCaption('a3f', 2, 5)).toBe('#a3f (2/5)');
    expect(captionChunks('a3f', ['one', 'two'])).toEqual(['#a3f (1/2) one', '#a3f (2/2) two']);
  });

  // --- R2 fixes: progress guard at tiny limits, boundary word, caption truncation marker ---

  it('limit=3 with an all-emoji string → no hang, valid chunks (progress guard)', () => {
    const text = '🚀'.repeat(5); // 10 UTF-16 units, effective = floor(3*0.95) = 2
    const parts = chunk(text, 3);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(2);
      expect(loneHigh.test(p)).toBe(false);
      expect(loneLow.test(p)).toBe(false);
    }
    expect(parts.join('')).toBe(text);
  });

  it('effective < 2 → VALIDATION error instead of a stuck hard cut', () => {
    expect(() => chunk('abc', 2)).toThrow(TgNotifierError); // floor(2*0.95)=1 < 2
    try {
      chunk('abc', 2);
    } catch (err) {
      expect((err as TgNotifierError).code).toBe('VALIDATION');
      expect((err as Error).message).toMatch(/textLimit/);
    }
  });

  it('word exactly effective length stays uncut (boundary without slicing)', () => {
    const word = 'q'.repeat(190); // limit 200 → effective 190
    const parts = chunk(`${word}\n${word}`, 200);
    expect(parts).toEqual([word, word]);
  });

  it('captionChunks truncates the body with «…» and keeps total ≤ limit budget', () => {
    const limit = 100; // effective 95
    const long = 'k'.repeat(300);
    const [capped] = captionChunks('a3f', [long], limit);
    expect(capped.length).toBeLessThanOrEqual(Math.floor(limit * 0.95));
    expect(capped.startsWith('#a3f')).toBe(true);
    expect(capped.endsWith('…')).toBe(true);
  });

  it('captionChunks tiny-limit: caption longer than budget → VALIDATION (R3 nit)', () => {
    // caption ~50 символов («#" + 48-символьный shortId + " "), limit 30 → effective 28 < 51
    const longId = 'x'.repeat(48);
    expect(() => captionChunks(longId, ['body'], 30)).toThrow(TgNotifierError);
    try {
      captionChunks(longId, ['body'], 30);
    } catch (err) {
      expect((err as TgNotifierError).code).toBe('VALIDATION');
      expect((err as Error).message).toMatch(/Подпись длиннее лимита канала/);
    }
    // обычный кейс не сломан: тот же id при адекватном limit работает
    const ok = captionChunks(longId, ['body'], 4096);
    expect(ok).toHaveLength(1);
    expect(ok[0]!.length).toBeLessThanOrEqual(Math.floor(4096 * 0.95));
  });

  it('captionChunks with limit → captioned chunks ≤ floor(limit*0.95)', () => {
    const text = 'q'.repeat(3000);
    const limit = 500; // effective 475
    const chunks = chunk(text, limit);
    const captioned = captionChunks('a3f', chunks, limit);
    expect(captioned.length).toBe(chunks.length);
    for (const c of captioned) expect(c.length).toBeLessThanOrEqual(475);
  });
});

describe('file-mode', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'outbox-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('threshold default is 8000 chars', () => {
    const plan = planOutbound({ text: 'x'.repeat(8001), shortId: 'a3f', limit: 4096, filesDir: dir });
    expect(plan.mode).toBe('file');
    expect(plan.leadText).toContain('во вложении');
  });

  it('text at exactly threshold stays chunked', () => {
    const plan = planOutbound({ text: 'x'.repeat(8000), shortId: 'a3f', limit: 4096, filesDir: dir });
    expect(plan.mode).toBe('chunks');
  });

  it('leadText in file-mode is capped to floor(limit*0.95) with ellipsis', () => {
    // 5 lines × 2000 chars — unbounded lead would blow past the channel limit
    const text = Array.from({ length: 5 }, () => 'L'.repeat(2000)).join('\n') + '\ntail';
    const plan = planOutbound({ text, shortId: 'a3f', limit: 4096, filesDir: dir });
    expect(plan.mode).toBe('file');
    expect(plan.leadText).toBeDefined();
    expect(plan.leadText!.length).toBeLessThanOrEqual(Math.floor(4096 * 0.95));
    expect(plan.leadText!.endsWith('…')).toBe(true);
  });

  it('two plans in the same millisecond get different default file names', () => {
    const now = 1700000000000;
    const a = planOutbound({ text: 'x'.repeat(8500), shortId: 'a3f', limit: 4096, asFile: true, now, filesDir: dir });
    const b = planOutbound({ text: 'y'.repeat(8500), shortId: 'b2c', limit: 4096, asFile: true, now, filesDir: dir });
    expect(a.fileName).toBeDefined();
    expect(b.fileName).toBeDefined();
    expect(a.fileName).not.toBe(b.fileName);
  });

  it('as_file flag forces file-mode under threshold', () => {
    const plan = planOutbound({ text: 'short', shortId: 'a3f', limit: 4096, asFile: true, filesDir: dir });
    expect(plan.mode).toBe('file');
    expect(plan.filePath).toBeDefined();
  });

  it('writes the attachment file next to the ask', () => {
    const text = '# отчёт\n' + 'y'.repeat(8500);
    const plan = planOutbound({ text, shortId: 'a3f', limit: 4096, filesDir: join(dir, 'ask1/files') });
    expect(plan.mode).toBe('file');
    expect(readFileSync(plan.filePath as string, 'utf8')).toBe(text);
  });
});

describe('OutboxQueue', () => {
  it('is per-channel FIFO', () => {
    const q = new OutboxQueue<string>();
    q.push('telegram', 'a');
    q.push('vk', 'b');
    q.push('telegram', 'c');
    expect(q.next('telegram')).toBe('a');
    expect(q.next('telegram')).toBe('c');
    expect(q.next('telegram')).toBeUndefined();
    expect(q.pending('vk')).toBe(1);
    expect(q.size()).toBe(1);
  });
});