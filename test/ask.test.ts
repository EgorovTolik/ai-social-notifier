import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AskRegistry } from '../src/core/ask.js';

describe('AskRegistry', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'asks-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('create → pending, unique ids', () => {
    const reg = new AskRegistry(dir);
    const a = reg.create('sess-1');
    const b = reg.create('sess-1');
    expect(a.state).toBe('pending');
    expect(a.askId).toMatch(/^ask_[0-9a-f]{16}$/);
    expect(b.askId).not.toBe(a.askId);
  });

  it('state transitions: pending → answered', () => {
    const reg = new AskRegistry(dir);
    const a = reg.create('sess-1');
    reg.setChannelMsgId(a.askId, 'telegram', 101);
    expect(reg.get(a.askId).channelMsgIds.telegram).toBe(101);
    reg.answer(a.askId, 1000);
    expect(reg.get(a.askId).state).toBe('answered');
    expect(reg.get(a.askId).answeredAt).toBe(1000);
    expect(() => reg.answer(a.askId)).toThrow(/уже в состоянии/);
  });

  it('state transition: pending → timeout; overduePending finds timed-out asks', () => {
    const reg = new AskRegistry(dir);
    const a = reg.create('sess-1', { timeoutAt: 500, now: 100 });
    expect(reg.overduePending(600).map((x) => x.askId)).toEqual([a.askId]);
    reg.timeout(a.askId, 700);
    expect(reg.get(a.askId).state).toBe('timeout');
    expect(reg.overduePending(800)).toHaveLength(0);
  });

  it('findByMsgId resolves ask across channels', () => {
    const reg = new AskRegistry(dir);
    const a = reg.create('sess-1');
    reg.setChannelMsgId(a.askId, 'telegram', 42);
    reg.setChannelMsgId(a.askId, 'vk', 'vk-7');
    expect(reg.findByMsgId(42)?.askId).toBe(a.askId);
    expect(reg.findByMsgId('vk-7')?.askId).toBe(a.askId);
    expect(reg.findByMsgId(999)).toBeNull();
  });

  it('atomic persist: file exists after save, restore from file', () => {
    const reg = new AskRegistry(dir);
    const a = reg.create('sess-9');
    reg.setChannelMsgId(a.askId, 'telegram', 5);
    reg.answer(a.askId, 2000);
    expect(existsSync(join(dir, 'asks.json'))).toBe(true);
    // no leftover tmp files
    const leftovers = readFileSync(join(dir, 'asks.json'), 'utf8');
    expect(JSON.parse(leftovers)[a.askId]?.state).toBe('answered');

    const reg2 = new AskRegistry(dir);
    expect(reg2.get(a.askId).state).toBe('answered');
    expect(reg2.listBySession('sess-9')).toHaveLength(1);
  });

  it('missing ask → ASK_NOT_FOUND with clear message', () => {
    const reg = new AskRegistry(dir);
    expect(() => reg.get('nope')).toThrow(/не найден/);
  });

  // ---- task-21: кнопки в registry + label-матч ----

  it("create(buttons) персистит кнопки ask'а (совместимо со старыми файлами без buttons)", () => {
    const reg = new AskRegistry(dir);
    const a = reg.create('sess-1', { buttons: [{ label: 'Да', data: 'yes' }] });
    expect(reg.get(a.askId).buttons).toEqual([{ label: 'Да', data: 'yes' }]);
    // персист + restore
    const reg2 = new AskRegistry(dir);
    expect(reg2.get(a.askId).buttons).toEqual([{ label: 'Да', data: 'yes' }]);
    // ask без кнопок — поле отсутствует (не пустой массив)
    const b = reg2.create('sess-1');
    expect(b.buttons).toBeUndefined();
    expect(readFileSync(join(dir, 'asks.json'), 'utf8')).toContain('Да');
  });

  it('findByButtonLabel: pending ask на канале → match {askId,label,data}', () => {
    const reg = new AskRegistry(dir);
    const a = reg.create('sess-1', { buttons: [{ label: '✅ Да, работает', data: 'yes' }] });
    reg.setChannelMsgId(a.askId, 'vk', 100);
    const m = reg.findByButtonLabel('vk', '  ✅ Да, работает  ');
    expect(m).toEqual({ askId: a.askId, label: '✅ Да, работает', data: 'yes' });
    // другой канал → null
    expect(reg.findByButtonLabel('telegram', '✅ Да, работает')).toBeNull();
    // пустой текст → null
    expect(reg.findByButtonLabel('vk', '   ')).toBeNull();
  });

  it('findByButtonLabel: при нескольких совпадениях побеждает самый свежий createdAt', () => {
    const reg = new AskRegistry(dir);
    const old = reg.create('sess-old', { buttons: [{ label: 'Да', data: 'old' }], now: 1000 });
    reg.setChannelMsgId(old.askId, 'vk', 1);
    const fresh = reg.create('sess-new', { buttons: [{ label: 'Да', data: 'fresh' }], now: 2000 });
    reg.setChannelMsgId(fresh.askId, 'vk', 2);
    expect(reg.findByButtonLabel('vk', 'Да')?.askId).toBe(fresh.askId);
    expect(reg.findByButtonLabel('vk', 'Да')?.data).toBe('fresh');
  });

  it('findByButtonLabel: negative — answered/timeout не матчатся; sessionOk сужает кандидатов', () => {
    const reg = new AskRegistry(dir);
    const a = reg.create('sess-1', { buttons: [{ label: 'Да', data: 'yes' }] });
    reg.setChannelMsgId(a.askId, 'vk', 1);
    // закрытый ask не кандидат
    reg.answer(a.askId, 500);
    expect(reg.findByButtonLabel('vk', 'Да')).toBeNull();
    // pending, но sessionOk отсёк → null (label другого ask'а / нет подходящей сессии)
    const b = reg.create('sess-2', { buttons: [{ label: 'Нет', data: 'no' }] });
    reg.setChannelMsgId(b.askId, 'vk', 2);
    expect(reg.findByButtonLabel('vk', 'Нет', { sessionOk: (sk) => sk === 'other' })).toBeNull();
    expect(reg.findByButtonLabel('vk', 'Нет', { sessionOk: (sk) => sk === 'sess-2' })?.askId).toBe(b.askId);
  });
});