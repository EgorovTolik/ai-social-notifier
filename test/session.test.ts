import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionRegistry, generateShortId, validateFirstSend, MISSING_TASK_INSTRUCTION } from '../src/core/session.js';

describe('SessionRegistry', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sessions-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('first send without task → isError instruction containing «task»', () => {
    const reg = new SessionRegistry(dir);
    const res = reg.register('sess-1');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('task');
    expect(res.error).toContain(MISSING_TASK_INSTRUCTION.split('\n')[0] as string);
    expect(reg.has('sess-1')).toBe(false);
  });

  it('first send with task → ok, record stored, shortId generated', () => {
    const reg = new SessionRegistry(dir);
    const res = reg.register('sess-1', 'tg-notifier: проектируем MCP-мост');
    expect(res.ok).toBe(true);
    expect(res.record?.shortId).toMatch(/^[a-z0-9]{3,4}$/);
    expect(reg.get('sess-1')?.task).toBe('tg-notifier: проектируем MCP-мост');
  });

  it('repeated send updates task and keeps shortId', () => {
    const reg = new SessionRegistry(dir);
    reg.register('sess-1', 'старая задача');
    const first = reg.get('sess-1');
    const res = reg.register('sess-1', 'новая задача');
    expect(res.ok).toBe(true);
    expect(res.record?.task).toBe('новая задача');
    expect(res.record?.shortId).toBe(first?.shortId);
  });

  it('restores from file', () => {
    const reg = new SessionRegistry(dir);
    reg.register('sess-1', 'задача');
    const reg2 = new SessionRegistry(dir);
    expect(reg2.get('sess-1')?.task).toBe('задача');
  });

  it('shortId is unique on collision (suffix)', () => {
    // deterministic rand: first call decides length (0.4 → 3 chars),
    // next three build "abc" (indices 0,1,2 of [a-z0-9])
    const letters = [0, 1, 2];
    let step = 0;
    const fixed = (): number => {
      if (step === 0) {
        step += 1;
        return 0.4;
      }
      const v = (letters[(step - 1) % letters.length] as number + 0.5) / 36;
      step += 1;
      return v;
    };
    const id = generateShortId(['abc'], fixed);
    expect(id).toMatch(/^abc\d+$/);
    expect(id).not.toBe('abc');
  });

  it('validateFirstSend: session without task and no task → instruction', () => {
    const v = validateFirstSend(undefined, undefined);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.message).toContain('task');
    expect(validateFirstSend(undefined, 'есть описание').ok).toBe(true);
    expect(validateFirstSend({ shortId: 'a3f', lastActiveAt: 1 }, 'обновление').ok).toBe(true);
  });
});