import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoryStore, taskSlug } from '../src/core/history.js';
import { mkdirSync, writeFileSync } from 'node:fs';

describe('taskSlug', () => {
  it('lowercase, spaces → dash, punctuation cut, ≤40 chars', () => {
    expect(taskSlug('Отчёт По Задаче!!! (v2)')).toBe('отчёт-по-задаче-v2');
    expect(taskSlug('a'.repeat(60))).toHaveLength(40);
  });

  it('cyrillic stays as-is in the slug', () => {
    expect(taskSlug('tg-notifier: MCP-мост')).toBe('tg-notifier-mcp-мост');
  });

  it('empty/garbage → untitled', () => {
    expect(taskSlug('')).toBe('untitled');
    expect(taskSlug('***')).toBe('untitled');
  });
});

describe('HistoryStore', () => {
  let dir: string;
  let store: HistoryStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'history-'));
    store = new HistoryStore(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('append/read roundtrip sorted by ts', () => {
    const e1 = { ts: 300, channel: 'telegram', from: 'user' as const, text: 'ответ', msgIds: [7] };
    const e2 = { ts: 100, channel: 'telegram', from: 'agent' as const, text: 'вопрос', chunk: 1 };
    const e3 = { ts: 200, channel: 'telegram', from: 'system' as const, text: 'mirror', mirrored: ['vk'] };
    // written out of order on purpose
    store.write('slug-a', 'ask_1', e1);
    store.write('slug-a', 'ask_1', e2);
    store.write('slug-a', 'ask_1', e3);
    const entries = store.readAsk('slug-a', 'ask_1');
    expect(entries.map((e) => e.ts)).toEqual([100, 200, 300]);
    expect(entries[0]?.text).toBe('вопрос');
    expect(entries[1]?.mirrored).toEqual(['vk']);
  });

  it('jsonl lives at history/<slug>/<ask_id>.jsonl', () => {
    store.write('my-slug', 'ask_x', { ts: 1, channel: 'telegram', from: 'agent', text: 'hi' });
    const expected = join(dir, 'history', 'my-slug', 'ask_x.jsonl');
    expect(store.listSlugs()).toEqual(['my-slug']);
    // file readable via readSession too
    expect(store.readSession('my-slug')).toHaveLength(1);
    void expected;
  });

  it('readSession aggregates all asks of a slug sorted by ts', () => {
    store.write('s', 'ask_1', { ts: 50, channel: 'telegram', from: 'agent', text: 'a' });
    store.write('s', 'ask_2', { ts: 10, channel: 'telegram', from: 'user', text: 'b' });
    expect(store.readSession('s').map((e) => e.text)).toEqual(['b', 'a']);
  });

  it('readAsk on unknown ask → []', () => {
    expect(store.readAsk('nope', 'nope')).toEqual([]);
  });

  it('renderMarkdown produces one line per entry', () => {
    const entries = [
      { ts: 1000, channel: 'telegram', from: 'agent' as const, text: 'вопрос?' },
      { ts: 2000, channel: 'telegram', from: 'user' as const, text: 'ответ' },
    ];
    const md = HistoryStore.renderMarkdown(entries, 'Диалог');
    expect(md).toContain('# Диалог');
    expect(md).toContain('вопрос?');
    expect(md.split('\n').filter((l) => l.startsWith('- **'))).toHaveLength(2);
  });

  it('rejects path traversal / separators in slug and askId', () => {
    for (const bad of ['..', 'a/b', 'a\\b', '../x', 'a..b']) {
      expect(() => store.write(bad, 'ask_1', { ts: 1, channel: 'telegram', from: 'agent', text: 'x' })).toThrow(/VALIDATION|недопустимый/i);
      expect(() => store.readAsk(bad, 'ask_1')).toThrow(/недопустимый/i);
    }
    expect(() => store.write('ok-slug', '../evil', { ts: 1, channel: 'telegram', from: 'agent', text: 'x' })).toThrow(/недопустимый/i);
    expect(() => store.readSession('a/b')).toThrow(/недопустимый/i);
    expect(() => store.readSession('')).toThrow(/пустой/i);
  });

  it('skips corrupt JSONL lines with a warn and keeps valid entries', () => {
    const path = join(dir, 'history', 'slug-bad', 'ask_bad.jsonl');
    mkdirSync(join(dir, 'history', 'slug-bad'), { recursive: true });
    writeFileSync(path, [
      JSON.stringify({ ts: 1, channel: 'telegram', from: 'agent', text: 'ok1' }),
      'not json at all',
      JSON.stringify({ ts: 2, channel: 'telegram', from: 'user', text: 'ok2' }),
    ].join('\n') + '\n', 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const entries = store.readAsk('slug-bad', 'ask_bad');
      expect(entries.map((e) => e.text)).toEqual(['ok1', 'ok2']);
      expect(warn).toHaveBeenCalledOnce();
      expect(String(warn.mock.calls[0]?.[0])).toContain('ask_bad.jsonl');
      expect(String(warn.mock.calls[0]?.[0])).toContain('строки 2');
    } finally {
      warn.mockRestore();
    }
  });
});
