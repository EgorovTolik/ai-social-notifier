import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { atomicWriteJson, loadJsonOrThrow, stateFile } from '../src/core/persist.js';

describe('persist', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'persist-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('atomicWriteJson writes valid JSON and survives fsync (roundtrip)', () => {
    const file = join(dir, 'nested', 'data.json');
    const payload = { hello: 'world', n: 42, list: [1, 2, 3] };
    atomicWriteJson(file, payload);
    const raw = readFileSync(file, 'utf8');
    expect(JSON.parse(raw)).toEqual(payload);
    // no stray tmp files left behind
    expect(readdirSync(join(dir, 'nested')).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('loadJsonOrThrow returns null for missing/empty and parses valid files', () => {
    const file = join(dir, 'a.json');
    expect(loadJsonOrThrow(file, 'тест')).toBeNull();
    mkdirSync(dir, { recursive: true });
    atomicWriteJson(file, { x: 1 });
    expect(loadJsonOrThrow<{ x: number }>(file, 'тест')).toEqual({ x: 1 });
  });

  it('removes the tmp file when serialization fails before rename (no orphans)', () => {
    const file = join(dir, 'data.json');
    const circular: Record<string, unknown> = { ok: 1 };
    circular.self = circular; // JSON.stringify throws inside atomicWriteJson
    expect(() => atomicWriteJson(file, circular)).toThrow(TypeError);
    expect(readdirSync(dir)).toEqual([]); // ни data.json, ни *.tmp-* не осталось
  });

  it('stateFile joins stateDir + name', () => {
    expect(stateFile('/tmp/x', 'ask_1.jsonl')).toBe(join('/tmp/x', 'ask_1.jsonl'));
  });
});
