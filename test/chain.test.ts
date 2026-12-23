import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChainRegistry } from '../src/core/chain.js';

describe('ChainRegistry', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chains-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('current → undefined until first nextHead', () => {
    const reg = new ChainRegistry(dir);
    expect(reg.current('sess-1', 'telegram')).toBeUndefined();
  });

  it('head moves forward on sequential calls (chunks reply-to previous)', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('sess-1', 'telegram', 10);
    reg.nextHead('sess-1', 'telegram', 11);
    reg.nextHead('sess-1', 'telegram', 12);
    expect(reg.current('sess-1', 'telegram')).toBe(12);
  });

  it('head does not move backward (late/stale msgId ignored)', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('sess-1', 'telegram', 20);
    reg.nextHead('sess-1', 'telegram', 15);
    expect(reg.current('sess-1', 'telegram')).toBe(20);
  });

  it('chains are per (session, channel)', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('sess-1', 'telegram', 5);
    reg.nextHead('sess-2', 'telegram', 7);
    reg.nextHead('sess-1', 'vk', 9);
    expect(reg.current('sess-1', 'telegram')).toBe(5);
    expect(reg.current('sess-2', 'telegram')).toBe(7);
    expect(reg.current('sess-1', 'vk')).toBe(9);
  });

  it('string msgIds move head forward lexicographically only (a1 → a2), stale ignored', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('sess-1', 'vk', 'a1');
    expect(reg.current('sess-1', 'vk')).toBe('a1');
    reg.nextHead('sess-1', 'vk', 'a2');
    expect(reg.current('sess-1', 'vk')).toBe('a2');
    // stale 'a1' after 'a2' — no rollback (strict growth required)
    reg.nextHead('sess-1', 'vk', 'a1');
    expect(reg.current('sess-1', 'vk')).toBe('a2');
    // same id repeated — not a forward move
    reg.nextHead('sess-1', 'vk', 'a2');
    expect(reg.current('sess-1', 'vk')).toBe('a2');
  });

  it('non-numeric ids compare lexicographically: "a10" < "a2" does not regress head', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('sess-1', 'vk', 'a2');
    // 'a10' is lexicographically below 'a2' → treated as stale, head stays
    reg.nextHead('sess-1', 'vk', 'a10');
    expect(reg.current('sess-1', 'vk')).toBe('a2');
    reg.nextHead('sess-1', 'vk', 'a9');
    expect(reg.current('sess-1', 'vk')).toBe('a9');
  });

  it('mixed numeric-like ids do not move head (numeric head + non-numeric candidate)', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('sess-1', 'telegram', 5);
    // сравнение числа и строки бессмысленно — head остаётся на месте
    reg.nextHead('sess-1', 'telegram', 'abc');
    expect(reg.current('sess-1', 'telegram')).toBe(5);
    // reverse direction: non-numeric head, numeric-like candidate → also no move
    reg.nextHead('sess-2', 'vk', 'a');
    reg.nextHead('sess-2', 'vk', 42);
    expect(reg.current('sess-2', 'vk')).toBe('a');
    // same-type strings still move lexicographically
    reg.nextHead('sess-3', 'vk', 'a');
    reg.nextHead('sess-3', 'vk', 'b');
    expect(reg.current('sess-3', 'vk')).toBe('b');
  });

  it('NaN/Infinity candidates are not numeric-like → head stays put (R3 nit)', () => {
    const reg = new ChainRegistry(dir);
    // head строковый, cand = Infinity: лексикографически «Infinity» < «a» → head стоит
    reg.nextHead('sess-1', 'vk', 'a');
    reg.nextHead('sess-1', 'vk', Number.POSITIVE_INFINITY);
    expect(reg.current('sess-1', 'vk')).toBe('a');
    // head числовой, cand = Infinity: разная «числоподобность» → head не двигается
    reg.nextHead('sess-2', 'telegram', 1);
    reg.nextHead('sess-2', 'telegram', Number.POSITIVE_INFINITY);
    expect(reg.current('sess-2', 'telegram')).toBe(1);
    // NaN с обеих сторон: оба не числоподобны, «NaN» > «a» лексикографически — но это edge;
    // главное — Infinity никогда не считается числом и head от него не уезжает
    reg.nextHead('sess-3', 'vk', 5);
    reg.nextHead('sess-3', 'vk', Number.NaN);
    expect(reg.current('sess-3', 'vk')).toBe(5);
  });

  it('string msgIds supported and persist across instances', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('sess-1', 'vk', 'vk-post-1');
    const reg2 = new ChainRegistry(dir);
    expect(reg2.current('sess-1', 'vk')).toBe('vk-post-1');
  });
});
describe('ChainRegistry v2 — троичный ключ + миграция (task-27)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chains27-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('chains.json хранится в формате v2 {version, heads}', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('s1', 'vk', 5, -12345);
    const raw = JSON.parse(readFileSync(join(dir, 'chains.json'), 'utf8'));
    expect(raw.version).toBe(2);
    expect(raw.heads['s1|vk|-12345']).toBe(5);
  });

  it('v2-файл перечитывается без потерь', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('s1', 'vk', 5, -12345);
    const reg2 = new ChainRegistry(dir);
    expect(reg2.current('s1', 'vk', -12345)).toBe(5);
  });

  it('heads у recipients независимы (троичный ключ)', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('s1', 'vk', 10, -12345);
    reg.nextHead('s1', 'vk', 20, 60638058);
    reg.nextHead('s1', 'vk', 8, -12345); // stale для своего получателя — head стоит
    expect(reg.current('s1', 'vk', -12345)).toBe(10);
    expect(reg.current('s1', 'vk', 60638058)).toBe(20);
    // числовой и строковый вид одного recipient'а — один ключ
    expect(reg.current('s1', 'vk', '-12345')).toBe(10);
  });

  it('legacy 2-сегментные ключи мигрируются на default-recipient канала при загрузке', () => {
    writeFileSync(join(dir, 'chains.json'), JSON.stringify({ 's1|vk': 7, 's2|telegram': 3 }));
    const reg = new ChainRegistry(dir, { defaultRecipients: { vk: -12345, telegram: 'main' } });
    expect(reg.current('s1', 'vk', -12345)).toBe(7);
    expect(reg.current('s2', 'telegram', 'main')).toBe(3);
    expect(reg.current('s1', 'vk')).toBeUndefined(); // старый ключ поглощён миграцией
    // миграция персистится в v2-форме
    const raw = JSON.parse(readFileSync(join(dir, 'chains.json'), 'utf8'));
    expect(raw.version).toBe(2);
    expect(raw.heads['s1|vk|-12345']).toBe(7);
    expect(raw.heads['s1|vk']).toBeUndefined();
  });

  it('Task-28 #2: коллизия миграции — существующий троичный head НЕ затирается (+warn)', () => {
    writeFileSync(join(dir, 'chains.json'), JSON.stringify({ 's1|vk': 7, 's1|vk|-12345': 9 }));
    const warns: string[] = [];
    const reg = new ChainRegistry(dir, { defaultRecipients: { vk: -12345 }, warn: (l) => warns.push(l) });
    // forward-only skip: тройной ключ сохранил своё значение (9), legacy 7 поглощён без перезаписи
    expect(reg.current('s1', 'vk', -12345)).toBe(9);
    expect(reg.current('s1', 'vk')).toBeUndefined();
    expect(warns.join('\n')).toContain('коллизия миграции');
    // персист не resurrect'ит затёртый head
    const raw = JSON.parse(readFileSync(join(dir, 'chains.json'), 'utf8'));
    expect(raw.heads['s1|vk|-12345']).toBe(9);
    expect(raw.heads['s1|vk']).toBeUndefined();
  });

  it('канал без known default — 2-сегментный ключ остаётся (lookup без recipient)', () => {
    writeFileSync(join(dir, 'chains.json'), JSON.stringify({ 's1|discord': 4 }));
    const reg = new ChainRegistry(dir, { defaultRecipients: { vk: -1 } });
    expect(reg.current('s1', 'discord')).toBe(4);
    expect(reg.has('s1', 'discord')).toBe(true);
  });

  it('has(): видит и 2-сегментный ключ, и любую троичную запись канала', () => {
    const reg = new ChainRegistry(dir);
    reg.nextHead('s1', 'vk', 5, 111);
    reg.nextHead('s2', 'telegram', 6);
    expect(reg.has('s1', 'vk')).toBe(true);
    expect(reg.has('s1', 'telegram')).toBe(false);
    expect(reg.has('s2', 'telegram')).toBe(true);
    expect(reg.has('s3', 'vk')).toBe(false);
  });

  it('parseChainKeyForKey: 2-сегментный и троичный формы', async () => {
    const { parseChainKeyForKey } = await import('../src/core/chain.js');
    expect(parseChainKeyForKey('s1|vk', 'vk')).toEqual({ sessionKey: 's1' });
    expect(parseChainKeyForKey('s1|vk|-12345', 'vk')).toEqual({ sessionKey: 's1', recipient: '-12345' });
    expect(parseChainKeyForKey('s1|telegram', 'vk')).toBeNull();
    expect(parseChainKeyForKey('agent|a|vk|9', 'vk')).toEqual({ sessionKey: 'agent|a', recipient: '9' });
  });
});
