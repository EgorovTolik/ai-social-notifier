import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAdapter, ChannelCapabilities, Inbound, Outbound } from '../src/channels/types.js';
import { AskRegistry } from '../src/core/ask.js';
import { ChainRegistry } from '../src/core/chain.js';
import { SessionRegistry } from '../src/core/session.js';
import { HistoryStore } from '../src/core/history.js';
import { allRecipients, createWakeProbe, DEFAULT_SESSION_KEY, handleTgAsk, handleTgCheck, handleTgHistory, handleTgSend, handleTgStatus, type ToolsDeps } from '../src/mcp/tools.js';
import type { TgNotifierConfig } from '../src/config.js';

// ------------------------------------------------------------ mock adapter

class MockAdapter implements ChannelAdapter {
  readonly name: string;
  envelopes: Outbound[] = [];
  private seq = 0;
  private chain?: ChainRegistry;

  constructor(name: string, opts?: { textLimit?: number; chain?: ChainRegistry }) {
    this.name = name;
    this.chain = opts?.chain;
    this.textLimit = opts?.textLimit ?? 4000;
  }
  private textLimit: number;

  capabilities(): ChannelCapabilities {
    return { buttons: true, nativeReply: true, edit: false, reactions: false, textLimit: this.textLimit, fileUpload: true };
  }

  async send(envelope: Outbound): Promise<{ msgId: string | number }> {
    this.envelopes.push(envelope);
    const msgId = ++this.seq;
    // как настоящие адаптеры — продвигаем head цепочки
    this.chain?.nextHead(envelope.sessionKey, this.name, msgId);
    return { msgId };
  }

  async updates(): Promise<Inbound[]> {
    return [];
  }
}

/** Адаптер, который всегда падает на send() — для веток отказов fan-out (R8#3/#4). */
class FailingAdapter implements ChannelAdapter {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  capabilities(): ChannelCapabilities {
    return { buttons: true, nativeReply: true, edit: false, reactions: false, textLimit: 4000, fileUpload: false };
  }
  async send(): Promise<{ msgId: number }> {
    throw new Error(`${this.name}: канал упал (mock)`);
  }
  async updates(): Promise<Inbound[]> {
    return [];
  }
}

function makeConfig(stateDir: string): TgNotifierConfig {
  return {
    stateDir,
    port: 8787,
    historyDir: join(stateDir, 'history'),
    channels: {
      telegram: { enabled: true, textLimit: 4096 },
      vk: { enabled: true, textLimit: 4000 },
    },
    defaultChannels: ['telegram', 'vk'],
    largeMessageAsFile: { enabled: true, thresholdChars: 8000 },
    wake: { default: 'intercom' },
  };
}

let stateDirs: string[] = [];
let stateDir: string;
let deps: ToolsDeps;
let mockTg: MockAdapter;
let mockVk: MockAdapter;

interface TestEnv {
  stateDir: string;
  deps: ToolsDeps;
  mockTg: MockAdapter;
  mockVk: MockAdapter;
}

/**
 * R9#4: явная фабрика deps — каждый тест получает свежий объект, shared-мутации
 * (deps.adapters.set / deps.wake = …) заменены на overrides в фабрике.
 */
function makeDeps(overrides: { telegram?: ChannelAdapter; vk?: ChannelAdapter; wake?: ToolsDeps['wake'] } = {}): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-tools-test-'));
  stateDirs.push(dir);
  const chain = new ChainRegistry(dir);
  const tg = new MockAdapter('telegram', { chain });
  const vk = new MockAdapter('vk', { chain });
  return {
    stateDir: dir,
    mockTg: tg,
    mockVk: vk,
    deps: {
      config: makeConfig(dir),
      sessions: new SessionRegistry(dir),
      asks: new AskRegistry(dir),
      chain,
      history: new HistoryStore(dir),
      adapters: new Map<string, ChannelAdapter>([
        ['telegram', overrides.telegram ?? tg],
        ['vk', overrides.vk ?? vk],
      ]),
      wake: overrides.wake ?? { default: 'intercom', intercomAvailable: async () => true },
      stateDir: dir,
    },
  };
}

beforeEach(() => {
  ({ stateDir, deps, mockTg, mockVk } = makeDeps());
});

afterAll(() => {
  for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
  stateDirs = [];
});

function parseJson(result: { content: Array<{ type: string; text: string }> }): any {
  return JSON.parse(result.content[0]!.text);
}

// ---------------------------------------------------------------- tg_send

describe('tg_send', () => {
  it('первая отправка без task → isError с инструкцией', async () => {
    const result = await handleTgSend(deps, { text: 'привет', session_to: 'agent-1' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/Отсутствует описание задачи/);
    // ничего не отправлено и не записано в историю
    expect(mockTg.envelopes).toHaveLength(0);
    expect(mockVk.envelopes).toHaveLength(0);
  });

  it('с task → fan-out во все каналы, история agent, shortId в ответе', async () => {
    const result = await handleTgSend(deps, { text: 'отчёт готов', session_to: 'agent-1', task: 'проектирование моста' });
    expect(result.isError).toBeUndefined();
    const body = parseJson(result);
    expect(Object.keys(body.messageIds).sort()).toEqual(['telegram', 'vk']);
    expect(body.shortId).toBeTruthy();
    expect(body.history).toHaveLength(2);
    expect(body.history[0].from).toBe('agent');
    // первая отправка цепочки → заголовок [agent | task] в обоих каналах
    for (const env of mockTg.envelopes) expect(env.text).toContain('[agent-1 | проектирование моста]');
    for (const env of mockVk.envelopes) expect(env.text).toContain('[agent-1 | проектирование моста]');
    // история записана на диск
    const entries = deps.history.readSession('проектирование-моста');
    expect(entries.length).toBeGreaterThanOrEqual(2);
  });

  it('повторная отправка той же сессии → без заголовка (цепочка активна)', async () => {
    await handleTgSend(deps, { text: 'первое', session_to: 'agent-1', task: 'задача' });
    const second = await handleTgSend(deps, { text: 'второе', session_to: 'agent-1' });
    const body = parseJson(second);
    expect(body.messageIds).toBeTruthy();
    // второй вызов — head уже есть → заголовок не проставляется
    const lastEnv = mockTg.envelopes[mockTg.envelopes.length - 1]!;
    expect(lastEnv.text).not.toContain('[agent-1 | задача]');
    expect(lastEnv.text).toContain('второе');
  });
});

// ---------------------------------------------------------------- tg_ask

describe('tg_ask', () => {
  it('создаёт pending ask, кодирует кнопки через envelope.askId, возвращает hint', async () => {
    const result = await handleTgAsk(deps, {
      text: 'вопрос?',
      session_to: 'agent-2',
      task: 'задача агента 2',
      buttons: [{ label: 'Да', data: 'yes' }, { label: 'Нет', data: 'no' }],
      timeout_s: 30,
    });
    const body = parseJson(result);
    expect(body.askId).toMatch(/^ask_/);
    expect(body.hint).toBe('можно остановиться');
    expect(body.timeout_s).toBe(30);
    // ask в реестре — pending
    const ask = deps.asks.get(body.askId);
    expect(ask.state).toBe('pending');
    expect(ask.sessionTo).toBe('agent-2');
    // messageIds записаны в ask
    expect(Object.keys(ask.channelMsgIds).sort()).toEqual(['telegram', 'vk']);
    // кнопки переданы адаптеру с askId (кодирование a:<askId>:<data> — на стороне адаптера)
    for (const env of mockTg.envelopes) {
      expect(env.askId).toBe(body.askId);
      expect(env.buttons).toHaveLength(2);
      expect(env.buttons![0]).toEqual({ label: 'Да', data: 'yes' });
    }
    // история agent + buttons записана
    const entries = deps.history.readAsk('задача-агента-2', body.askId);
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(entries[0]!.from).toBe('agent');
  });

  it('первая отправка без task → isError, ask не создаётся', async () => {
    const before = Object.keys(deps.asks.all()).length;
    const result = await handleTgAsk(deps, { text: 'вопрос?', session_to: 'agent-3' });
    expect(result.isError).toBe(true);
    expect(Object.keys(deps.asks.all()).length).toBe(before);
  });
});

// ---------------------------------------------------- tg_check / tg_history

describe('tg_check / tg_history roundtrip', () => {
  it('записи user попадают в inbox, помечаются read, второй check пуст', async () => {
    await handleTgSend(deps, { text: 'отчёт', session_to: 'agent-4', task: 'задача проверки' });
    // имитация входящего ответа пользователя (как делает daemon)
    deps.history.write('задача-проверки', 'inbound_1', {
      ts: Date.now(),
      channel: 'telegram',
      from: 'user',
      text: 'ответ пользователя',
      msgIds: [123],
    });
    const first = parseJson(await handleTgCheck(deps, { session_to: 'agent-4' }));
    expect(first.count).toBe(1);
    expect(first.inbox[0].text).toBe('ответ пользователя');
    expect(first.inbox[0].from).toBe('user');
    const second = parseJson(await handleTgCheck(deps, { session_to: 'agent-4' }));
    expect(second.count).toBe(0);
  });

  it('Task-38: tg_check при непустом inbox хвостает ack-first инструкцию; пустой inbox — без неё', async () => {
    await handleTgSend(deps, { text: 'отчёт', session_to: 'agent-ack', task: 'задача ack-first' });
    deps.history.write('задача-ack-first', 'inbound_ack_1', {
      ts: Date.now(),
      channel: 'telegram',
      from: 'user',
      text: 'живое входящее',
      msgIds: [900],
    });
    const withInbox = await handleTgCheck(deps, { session_to: 'agent-ack' });
    // payload остаётся парсибелым в content[0]; инструкция — отдельный блок после
    expect(() => JSON.parse(withInbox.content[0]!.text)).not.toThrow();
    const tail = withInbox.content[withInbox.content.length - 1]!.text;
    expect(tail).toContain('⚡ Перед обработкой');
    expect(tail).toContain('tg_send');
    expect(withInbox.content).toHaveLength(2);
    // пустой inbox → инструкция НЕ хвостается
    const empty = await handleTgCheck(deps, { session_to: 'agent-ack' });
    expect(empty.content).toHaveLength(1);
    expect(empty.content[0]!.text).not.toContain('⚡ Перед обработкой');
  });

  it('tg_history по ask_id возвращает entries', async () => {
    const askResult = parseJson(await handleTgAsk(deps, { text: 'вопрос', session_to: 'agent-5', task: 'задача история' }));
    const history = parseJson(await handleTgHistory(deps, { ask_id: askResult.askId }));
    expect(history.count).toBeGreaterThanOrEqual(2);
    expect(history.entries.every((e: any) => e.from === 'agent')).toBe(true);
  });

  it('tg_history md-рендер содержит заголовок и строки', async () => {
    await handleTgSend(deps, { text: 'отчёт md', session_to: 'agent-6', task: 'md задача' });
    const result = await handleTgHistory(deps, { session_to: 'agent-6', format: 'md' });
    expect(result.content[0]!.text).toMatch(/# session agent-6/);
    expect(result.content[0]!.text).toMatch(/отчёт md/);
  });
});

// ------------------------------------------------- дыры веток (R8#4)

describe('ветки ошибок и частичных отказов (R8)', () => {
  it('tg_send: неизвестный канал в channels[] → failure, остальные доставлены', async () => {
    const result = await handleTgSend(deps, { text: 'текст', session_to: 'agent-uc', task: 'задача uc', channels: ['telegram', 'discord'] });
    expect(result.isError).toBeUndefined();
    const body = parseJson(result);
    expect(Object.keys(body.messageIds)).toEqual(['telegram']);
    expect(body.failures).toHaveLength(1);
    expect(body.failures[0]).toMatch(/discord/);
  });

  it('tg_send: все каналы неизвестны → isError с failures', async () => {
    const result = await handleTgSend(deps, { text: 'текст', session_to: 'agent-uc2', task: 'задача uc2', channels: ['discord', 'slack'] });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/discord|slack/);
  });

  it('partial-failure: 1 канал ок, 1 упал → okJson + failures', async () => {
    // R9#4: свежий env через фабрику вместо мутации shared deps
    ({ stateDir, deps, mockTg, mockVk } = makeDeps({ vk: new FailingAdapter('vk') }));
    const result = await handleTgSend(deps, { text: 'текст', session_to: 'agent-pf', task: 'задача pf' });
    expect(result.isError).toBeUndefined();
    const body = parseJson(result);
    expect(Object.keys(body.messageIds)).toEqual(['telegram']);
    expect(body.failures).toHaveLength(1);
    expect(body.failures[0]).toMatch(/^vk:/);
    // история только успешного канала
    expect(body.history).toHaveLength(1);
  });

  it('пустой text → isError (tg_send и tg_ask)', async () => {
    const s = await handleTgSend(deps, { text: '   ', session_to: 'agent-blank' });
    expect(s.isError).toBe(true);
    const a = await handleTgAsk(deps, { text: '', session_to: 'agent-blank2', task: 'задача blank' });
    expect(a.isError).toBe(true);
  });

  it('невалидный timeout_s → isError (0, отрицательный, NaN)', async () => {
    for (const t of [0, -5, Number.NaN]) {
      const r = await handleTgAsk(deps, { text: 'вопрос', session_to: 'agent-tmo', task: 'задача tmo', timeout_s: t });
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toMatch(/timeout_s/);
    }
  });

  it('tg_history: неизвестный ask_id → isError', async () => {
    const r = await handleTgHistory(deps, { ask_id: 'ask_nonexistent' });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/не найден/);
  });

  it('tg_check: незарегистрированная сессия → note + пустой inbox', async () => {
    const body = parseJson(await handleTgCheck(deps, { session_to: 'ghost-session' }));
    expect(body.count).toBe(0);
    expect(body.inbox).toEqual([]);
    expect(body.note).toMatch(/не зарегистрирована/);
  });

  it('tg_status: wake intercom недоступен (mock probe fail) → warning', async () => {
    ({ stateDir, deps, mockTg, mockVk } = makeDeps({ wake: { default: 'intercom', intercomAvailable: async () => false } }));
    const status = parseJson(await handleTgStatus(deps));
    expect(status.wake.piIntercomAvailable).toBe(false);
    expect(status.wake.warning).toMatch(/wake intercom недоступен/);
  });
});

// ------------------------------------------- tg_ask при полном отказе (R8#3)

describe('tg_ask: полный отказ fan-out (R8#3)', () => {
  it('все каналы падают → ask помечен timeout, не в активных tg_status', async () => {
    // R9#4: fresh env через фабрику; R9#3 — timeout-событие с timestamp в History
    ({ stateDir, deps, mockTg, mockVk } = makeDeps({
      telegram: new FailingAdapter('telegram'),
      vk: new FailingAdapter('vk'),
    }));
    const res = await handleTgAsk(deps, { text: 'вопрос', session_to: 'agent-fail', task: 'задача отказа' });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/не доставлено/);
    // ask не висит pending навсегда
    const status = parseJson(await handleTgStatus(deps));
    expect(status.asks.pending).toHaveLength(0);
    const states = Object.values(deps.asks.all()).map((a) => a.state);
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((s) => s === 'timeout')).toBe(true);
    // R9#3: в истории ask есть system-запись перехода в timeout с timestamp
    const askId = Object.keys(deps.asks.all())[0]!;
    const entries = deps.history.readAsk('задача-отказа', askId);
    const timeoutEntry = entries.find((e) => e.from === 'system');
    expect(timeoutEntry).toBeTruthy();
    expect(typeof timeoutEntry!.ts).toBe('number');
    expect(timeoutEntry!.text).toMatch(/pending → timeout/);
  });
});

// ---------------------------------------------------- createWakeProbe (R8#4)

describe('createWakeProbe ветки (R8#4)', () => {
  function makeFakeCli(dir: string, name: string, body: string): string {
    const p = join(dir, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return p;
  }

  it('which найден → available=true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wake-probe-'));
    makeFakeCli(dir, 'fake-probe-cli', 'exit 0');
    const config = { ...makeConfig(stateDir), wake: { default: 'intercom' as const, intercomCli: 'fake-probe-cli' } };
    // PATH содержит и системный which, и каталог с cli
    const probe = createWakeProbe(config, { PATH: `${dir}:${process.env.PATH ?? ''}` });
    expect(await probe.intercomAvailable()).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it('which недоступен → fallback --version; absence обоих → false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wake-probe-'));
    makeFakeCli(dir, 'fake-probe-cli', 'echo 1.2.3');
    const config = { ...makeConfig(stateDir), wake: { default: 'intercom' as const, intercomCli: 'fake-probe-cli' } };
    // PATH без `which` — execFileSync('which') падает с ENOENT, срабатывает fallback
    const probe = createWakeProbe(config, { PATH: dir });
    expect(await probe.intercomAvailable()).toBe(true);
    // пустой PATH: neither which nor cli → false
    const empty = mkdtempSync(join(tmpdir(), 'wake-probe-empty-'));
    const probeNone = createWakeProbe(config, { PATH: empty });
    expect(await probeNone.intercomAvailable()).toBe(false);
    rmSync(dir, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  });

  it('кеш 60с: повторный вызов не исполняет CLI, после истечения — исполняет', async () => {
    vi.useFakeTimers();
    try {
      const dir = mkdtempSync(join(tmpdir(), 'wake-probe-cache-'));
      const counterFile = join(dir, 'counter.txt');
      makeFakeCli(dir, 'counting-cli', `echo x >> ${counterFile}`);
      const config = { ...makeConfig(stateDir), wake: { default: 'intercom' as const, intercomCli: 'counting-cli' } };
      const probe = createWakeProbe(config, { PATH: dir });
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      expect(await probe.intercomAvailable()).toBe(true);
      expect(readFileSync(counterFile, 'utf8').trim().split('\n')).toHaveLength(1);
      // +30с — внутри кеша, CLI не исполняется
      vi.setSystemTime(new Date('2026-01-01T00:00:30Z'));
      expect(await probe.intercomAvailable()).toBe(true);
      expect(readFileSync(counterFile, 'utf8').trim().split('\n')).toHaveLength(1);
      // +90с от первого вызова — кеш истёк
      vi.setSystemTime(new Date('2026-01-01T00:01:30Z'));
      expect(await probe.intercomAvailable()).toBe(true);
      expect(readFileSync(counterFile, 'utf8').trim().split('\n')).toHaveLength(2);
      rmSync(dir, { recursive: true, force: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------- tg_status

describe('tg_status', () => {
  it('содержит каналы, asks, агенты и wake-информацию', async () => {
    await handleTgAsk(deps, { text: 'вопрос', session_to: 'agent-7', task: 'задача статуса' });
    const status = parseJson(await handleTgStatus(deps));
    expect(status.channels.telegram.enabled).toBe(true);
    expect(status.channels.vk.enabled).toBe(true);
    expect(status.channels.telegram.capabilities.buttons).toBe(true);
    expect(status.asks.pending).toHaveLength(1);
    expect(status.agents.some((a: any) => a.sessionId === 'agent-7')).toBe(true);
    expect(status.wake.default).toBe('intercom');
    expect(status.wake.piIntercomAvailable).toBe(true);
    expect(status.wake.warning).toBeUndefined();
  });
});

// ------------------------------------------------------------ Task-29 R21: enabled-гейт + сверка с адаптерами

describe('Task-29 R21 — allRecipients/enabled + fanOutHasTargets × адаптеры', () => {
  it('allRecipients учитывает enabled (как обещает комментарий), а не только adapters.has', async () => {
    ({ deps } = makeDeps());
    deps.config.channels.telegram.enabled = false; // адаптер в map есть, но канал выключен
    deps.config.channels.vk.recipients = [{ id: 60638058, label: 'owner' }];
    const all = allRecipients(deps);
    expect(all.some((r) => r.channel === 'telegram')).toBe(false);
    expect(all.some((r) => r.channel === 'vk' && r.label === 'owner')).toBe(true);
  });

  it('канал с recipients, но без адаптера → fail-result сразу (fanOutHasTargets)', async () => {
    ({ deps } = makeDeps());
    deps.config.defaultChannels = ['telegram'];
    deps.config.channels.telegram.recipients = [{ id: -100, label: 'main' }];
    deps.adapters.delete('telegram'); // recipients есть, адаптер не построен
    const res = await handleTgSend(deps, { text: 'x', session_to: 'agent-r21a', task: 'задача r21 a' });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('recipient(s) недоступны');
  });

  it('enabled-канал с recipients:[] → fan-out пропускает канал (fail-result, не тихий no-op)', async () => {
    ({ deps } = makeDeps());
    deps.config.defaultChannels = ['telegram'];
    deps.config.channels.telegram.recipients = [];
    const res = await handleTgSend(deps, { text: 'x', session_to: 'agent-r21b', task: 'задача r21 b' });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('recipient(s) недоступны');
    expect(mockTg.envelopes).toHaveLength(0);
  });

  it('planFanOut общий у fanOutHasTargets и publishFanOut: to-сужение симметрично', async () => {
    ({ deps, mockTg } = makeDeps());
    deps.config.channels.telegram.recipients = [{ id: -100, label: 'main' }, { id: -200, label: 'second' }];
    deps.config.defaultChannels = ['telegram'];
    const res = parseJson(await handleTgSend(deps, { text: 'x', session_to: 'agent-r21c', task: 'задача r21 c', to: ['second'] }));
    expect(mockTg.envelopes.map((e) => e.recipient)).toEqual([-200]);
    expect(res.deliveredTo).toEqual([{ channel: 'telegram', recipient: -200, msgId: 1 }]);
  });
});
