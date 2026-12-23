import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configReportLines, expandEnvRefs, expandTilde, loadConfig, resolveConfigPath, validateConfig } from '../src/config.js';

describe('config', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cfg-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('defaults when file missing (check-friendly)', () => {
    const config = loadConfig(join(dir, 'nonexistent.json'), {});
    expect(config.channels.telegram).toBeDefined();
    expect(config.largeMessageAsFile.thresholdChars).toBe(8000);
    expect(config.wake.default).toBe('intercom');
  });

  it('TG_NOTIFIER_CONFIG env overrides default path', () => {
    expect(resolveConfigPath({ TG_NOTIFIER_CONFIG: '/tmp/x.json' })).toBe('/tmp/x.json');
    expect(resolveConfigPath({}).endsWith('.config/tg-notifier/config.json')).toBe(true);
  });

  it('expandEnvRefs resolves "env:NAME" recursively and errors clearly', () => {
    const env = { VK_TOKEN: 'secret' };
    expect(expandEnvRefs({ a: 'env:VK_TOKEN', b: ['x', 'env:VK_TOKEN'] }, env)).toEqual({
      a: 'secret',
      b: ['x', 'secret'],
    });
    expect(() => expandEnvRefs('env:MISSING', {})).toThrow(/MISSING/);
  });

  it('loads telegram channel with token via env:', () => {
    const path = join(dir, 'config.json');
    writeFileSync(
      path,
      JSON.stringify({
        stateDir: dir,
        channels: { telegram: { enabled: true, chatId: -100, proxyEnv: 'TG_PROXY', textLimit: 4096 } },
        wake: { default: 'poll' },
      }),
    );
    const config = loadConfig(path, { TG_PROXY: 'socks5://x' });
    expect(config.channels.telegram?.enabled).toBe(true);
    expect(config.wake.default).toBe('poll');
  });

  it('warns on unknown top-level keys (ignored, not thrown)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const config = validateConfig({ bogusKey: 1, port: 9000 }, {});
      expect(config.port).toBe(9000); // неизвестный ключ не ломает валидацию
      expect(warn).toHaveBeenCalledTimes(1);
      expect(vi.mocked(warn).mock.calls[0][0]).toContain('bogusKey');
    } finally {
      warn.mockRestore();
    }
  });

  it('no warning when all top-level keys are known', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      validateConfig({ port: 8888, wake: { default: 'poll' } }, {});
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('validation errors are clear (TgNotifierError)', () => {
    expect(() => validateConfig({ channels: { telegram: { textLimit: 1 } } })).toThrow(/enabled/);
    expect(() => validateConfig({ channels: { telegram: { enabled: true, textLimit: -3 } } })).toThrow(/textLimit/);
    expect(() => validateConfig({ defaultChannels: ['nope'] })).toThrow(/неизвестный канал/);
    expect(() => validateConfig([])).toThrow(/объектом/);
    expect(() => validateConfig({ wake: { default: 'smoke' } })).toThrow(/intercom/);
  });

  it('merges user channel config over defaults', () => {
    const config = validateConfig({ channels: { vk: { enabled: true } } }, {});
    expect(config.channels.vk?.enabled).toBe(true);
    expect(config.channels.vk?.textLimit).toBe(4000);
  });

  it('expandTilde expands "~" and "~/..." to homedir', () => {
    expect(expandTilde('~')).toBe(homedir());
    expect(expandTilde('~/tg-test-state')).toBe(join(homedir(), 'tg-test-state'));
    expect(expandTilde('/abs/path')).toBe('/abs/path');
  });

  it('stateDir "~/..." is expanded to an absolute path inside homedir', () => {
    const config = validateConfig({ stateDir: '~/tg-test-state' }, {});
    expect(config.stateDir).toBe(join(homedir(), 'tg-test-state'));
    expect(config.historyDir).toBe(join(homedir(), 'tg-test-state', 'history'));
  });

  it('port: default 8787, valid values kept, invalid rejected', () => {
    expect(validateConfig({}, {}).port).toBe(8787);
    expect(validateConfig({ port: 9000 }, {}).port).toBe(9000);
    expect(() => validateConfig({ port: 0 }, {})).toThrow(/port/);
    expect(() => validateConfig({ port: 70000 }, {})).toThrow(/port/);
    expect(() => validateConfig({ port: 3.5 }, {})).toThrow(/port/);
    expect(() => validateConfig({ port: '8787' }, {})).toThrow(/port/);
  });
});

describe('lенивое разворачивание env (23-12-2026, рестарт-pi инцидент)', () => {
  it('незаданная env-ссылка остаётся литералом и не роняет loadConfig', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tgn-cfg-'));
    const p = join(dir, 'config.json');
    writeFileSync(p, JSON.stringify({
      channels: { vk: { enabled: true, groupId: 1, token: 'env:TGN_DEFINITELY_MISSING' } },
    }));
    const cfg = loadConfig(p, {} as NodeJS.ProcessEnv);
    expect((cfg.channels.vk as Record<string, unknown>).token).toBe('env:TGN_DEFINITELY_MISSING');
  });

  it('отчёт показывает незаданный токен как «НЕ задана»', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tgn-cfg2-'));
    const p = join(dir, 'config.json');
    writeFileSync(p, JSON.stringify({
      channels: { vk: { enabled: true, groupId: 1, token: 'env:TGN_MISSING2' } },
    }));
    const cfg = loadConfig(p, {} as NodeJS.ProcessEnv);
    const lines = configReportLines(cfg, {} as NodeJS.ProcessEnv).join('\n');
    expect(lines).toContain('TGN_MISSING2');
    expect(lines).toContain('НЕ задана');
  });
});

describe('task-25 vk.inlineKeyboard', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cfg25-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('default: канал vk получает inlineKeyboard:false, отчёт показывает чат+one_time (автоскрытие)', () => {
    const config = loadConfig(join(dir, 'nonexistent.json'), {});
    expect((config.channels.vk as Record<string, unknown>).inlineKeyboard).toBe(false);
    const lines = configReportLines(config, {}).join('\n');
    expect(lines).toContain('чат+one_time');
  });

  it('inlineKeyboard:true валидируется и отражается в отчёте как legacy inline', () => {
    const p = join(dir, 'config.json');
    writeFileSync(p, JSON.stringify({ channels: { vk: { enabled: true, groupId: 1, token: 't', inlineKeyboard: true } } }));
    const cfg = loadConfig(p, {});
    expect((cfg.channels.vk as Record<string, unknown>).inlineKeyboard).toBe(true);
    const lines = configReportLines(cfg, {}).join('\n');
    expect(lines).toContain('inline (legacy');
  });

  it('inlineKeyboard не boolean → CONFIG_INVALID', () => {
    expect(() => validateConfig({ channels: { vk: { enabled: true, inlineKeyboard: 'yes' } } }, {})).toThrow(/inlineKeyboard/);
  });
});

describe('task-26 channels.<name>.readReceipt', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cfg26-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('default: readReceipt не задан → эффективный true (отчёт без «read-receipt: off»)', () => {
    const config = loadConfig(join(dir, 'nonexistent.json'), {});
    expect(config.channels.vk?.readReceipt).toBeUndefined();
    const lines = configReportLines(config, {}).join('\n');
    expect(lines).not.toContain('read-receipt: off');
  });

  it('readReceipt:false валидируется и отражается в отчёте', () => {
    const p = join(dir, 'config.json');
    writeFileSync(p, JSON.stringify({ channels: { vk: { enabled: true, groupId: 1, token: 't', readReceipt: false } } }));
    const cfg = loadConfig(p, {});
    expect(cfg.channels.vk?.readReceipt).toBe(false);
    const lines = configReportLines(cfg, {}).join('\n');
    expect(lines).toContain('read-receipt: off');
  });

  it('readReceipt не boolean → CONFIG_INVALID', () => {
    expect(() => validateConfig({ channels: { telegram: { enabled: true, readReceipt: 'yes' } } }, {})).toThrow(/readReceipt/);
  });
});

describe('task-27 channels.<name>.recipients', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cfg27-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('backward-compat: TG chatId оборачивается в единственный recipient label=default', () => {
    const cfg = validateConfig({ channels: { telegram: { enabled: true, chatId: -1001234567890 } } }, {});
    expect(cfg.channels.telegram?.recipients).toEqual([{ id: -1001234567890, label: 'default' }]);
  });

  it('backward-compat: VK groupId → peer_id = -groupId; явный peerId имеет приоритет', () => {
    const a = validateConfig({ channels: { vk: { enabled: true, groupId: 12345 } } }, {});
    expect(a.channels.vk?.recipients).toEqual([{ id: -12345, label: 'default' }]);
    const b = validateConfig({ channels: { vk: { enabled: true, groupId: 12345, peerId: 60638058 } } }, {});
    expect(b.channels.vk?.recipients).toEqual([{ id: 60638058, label: 'default' }]);
    // groupId уже отрицательный — не инвертируем (правило VkAdapter)
    const c = validateConfig({ channels: { vk: { enabled: true, groupId: -999 } } }, {});
    expect(c.channels.vk?.recipients).toEqual([{ id: -999, label: 'default' }]);
  });

  it('явные recipients парсятся и сохраняются; legacy-поля игнорируются при конфликте (+warn)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cfg = validateConfig({
        channels: {
          vk: { enabled: true, groupId: 12345, chatId: 7, recipients: [
            { id: -12345, label: 'group' },
            { id: 60638058, label: 'owner' },
            { id: 'str-peer' },
          ] },
        },
      }, {});
      expect(cfg.channels.vk?.recipients).toEqual([
        { id: -12345, label: 'group' },
        { id: 60638058, label: 'owner' },
        { id: 'str-peer' },
      ]);
      expect(warn.mock.calls.map((c) => c[0]).join('\n')).toContain('recipients приоритетнее');
    } finally {
      warn.mockRestore();
    }
  });

  it('валидация: битый элемент / пустой id / дубль label → CONFIG_INVALID (пустой массив — см. Task-29)', () => {
    const base = (recipients: unknown) => ({ channels: { telegram: { enabled: true, recipients } } });
    // Task-29: recipients:[] больше НЕ фатал — warn + канал остаётся (отдельный тест ниже).
    expect(() => validateConfig(base([{ id: '' }]), {})).toThrow(/recipients\[0\]/);
    expect(() => validateConfig(base(['str']), {})).toThrow(/recipients\[0\]/);
    expect(() => validateConfig(base([{ id: null }]), {})).toThrow(/recipients\[0\]/);
    expect(() => validateConfig(base([{ id: 1, label: 'x' }, { id: 2, label: 'x' }]), {})).toThrow(/label/);
    expect(() => validateConfig(base([{ id: 1, label: '' }]), {})).toThrow(/label/);
    // числовой id 0 и отрицательные — валидны (VK peer_id отрицателен)
    expect(validateConfig(base([{ id: -5 }, { id: 0 }]), {}).channels.telegram?.recipients).toHaveLength(2);
  });

  it('check-отчёт печатает список получателей', () => {
    const cfg = validateConfig({
      channels: { telegram: { enabled: true, recipients: [{ id: -100, label: 'main' }, { id: -200 }] } },
    }, {});
    const lines = configReportLines(cfg, {}).join('\n');
    expect(lines).toContain('получатели: main=-100, -200');
  });

  it('Task-28 #4: дубли id внутри канала → warn + dedupe (доставка один раз)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cfg = validateConfig(
        { channels: { telegram: { enabled: true, recipients: [{ id: -100, label: 'a' }, { id: '-100' }, { id: -200 }] } } },
        {},
      );
      // '-100' и -100 — один получатель (String-сравнение); второй удалён
      expect(cfg.channels.telegram?.recipients).toEqual([{ id: -100, label: 'a' }, { id: -200 }]);
      expect(warn.mock.calls.map((c) => c[0]).join('\n')).toContain('дублирующийся id -100');
    } finally {
      warn.mockRestore();
    }
  });

  it('Task-28 #7: check-отчёт не печатает получателей disabled-канала и id=0-плейсхолдер', () => {
    const cfg = validateConfig(
      {
        channels: {
          telegram: { enabled: false, recipients: [{ id: -100, label: 'main' }] },
          vk: { enabled: true, recipients: [{ id: 0, label: 'zero' }, { id: 60638058, label: 'owner' }] },
        },
      },
      {},
    );
    const lines = configReportLines(cfg, {}).join('\n');
    expect(lines).not.toContain('main=-100'); // disabled-канал — без recipients
    expect(lines).not.toContain('zero=0'); // плейсхолдер id=0 — не валидный recipient id
    expect(lines).toContain('owner=60638058');
  });
});

describe('Task-29 — lenient recipients validation (live-инцидент 23-12, GL-production)', () => {
  it('(1) recipients: [] при enabled:true → warn «fan-out его пропустит», канал остаётся (НЕ фатал)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cfg = validateConfig({ channels: { telegram: { enabled: true, token: 't', recipients: [] } } }, {});
      expect(cfg.channels.telegram).toBeDefined();
      expect(cfg.channels.telegram?.enabled).toBe(true);
      expect(cfg.channels.telegram?.recipients).toEqual([]);
      expect(warn.mock.calls.map((c) => c[0]).join('\n')).toContain('включён без получателей');
    } finally {
      warn.mockRestore();
    }
  });

  it('(2) отсутствие recipients/chatId у enabled-канала → warn + тот же сценарий (НЕ фатал)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cfg = validateConfig({ channels: { telegram: { enabled: true, token: 't' } } }, {});
      expect(cfg.channels.telegram).toBeDefined();
      expect(cfg.channels.telegram?.recipients).toBeUndefined();
      expect(warn.mock.calls.map((c) => c[0]).join('\n')).toContain('включён без получателей');
    } finally {
      warn.mockRestore();
    }
  });

  it('(3) enabled:false канал с мусором в recipients → не валидировать строго (warn максимум)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cfg = validateConfig(
        { channels: { telegram: { enabled: false, recipients: ['мусор', { id: null }, { id: 1, label: '' }] as never } } },
        {},
      );
      expect(cfg.channels.telegram).toBeDefined();
      expect(cfg.channels.telegram?.recipients).toEqual([]);
      // не фатал: загрузка прошла; warn допустим (максимум строгости)
      expect(warn.mock.calls.map((c) => c[0]).join('\n')).toContain('проигнорированы');
    } finally {
      warn.mockRestore();
    }
  });

  it('(4) legacy chatId:0 / peerId:0 → считаем отсутствующим (recipient id=0 не создавали)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cfg = validateConfig(
        { channels: { telegram: { enabled: true, token: 't', chatId: 0 }, vk: { enabled: true, groupId: 0, peerId: 0 } } },
        {},
      );
      expect(cfg.channels.telegram?.recipients).toBeUndefined();
      expect(warn.mock.calls.map((c) => c[0]).join('\n')).toContain('включён без получателей');
      // VK: groupId=0/peerId=0 — плейсхолдеры; recipient с id=0 не создан
      expect(cfg.channels.vk?.recipients).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('systemd-цикл падений невозможен: loadConfig на конфиге из кейсов (1)+(2)+(4) не бросает', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const dir = mkdtempSync(join(tmpdir(), 'cfg29-'));
      const path = join(dir, 'config.json');
      writeFileSync(
        path,
        JSON.stringify({
          channels: {
            telegram: { enabled: true, token: 't', recipients: [] },
            vk: { enabled: true },
          },
          defaultChannels: ['telegram'],
        }),
      );
      const cfg = loadConfig(path, {});
      expect(cfg.channels.telegram?.enabled).toBe(true);
      expect(cfg.defaultChannels).toEqual(['telegram']);
      rmSync(dir, { recursive: true, force: true });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('task-27 channels.<name>.allowedIds / captureIds', () => {
  it('allowedIds: union с allowedChats/allowedPeerIds через effectiveAllowedIds', async () => {
    const { effectiveAllowedIds } = await import('../src/config.js');
    expect(effectiveAllowedIds({ enabled: true, allowedChats: [1, 2], allowedIds: ['3'] } as never)).toEqual([1, 2, '3']);
    expect(effectiveAllowedIds({ enabled: true, allowedPeerIds: [9], allowedIds: [10] } as never)).toEqual([9, 10]);
    expect(effectiveAllowedIds({ enabled: true } as never)).toEqual([]);
    expect(effectiveAllowedIds(undefined)).toEqual([]);
  });

  it('allowedIds валидируется (массив непустых string|number)', () => {
    expect(() => validateConfig({ channels: { telegram: { enabled: true, allowedIds: [''] } } }, {})).toThrow(/allowedIds/);
    expect(() => validateConfig({ channels: { telegram: { enabled: true, allowedIds: 'x' } } }, {})).toThrow(/allowedIds/);
    expect(validateConfig({ channels: { telegram: { enabled: true, allowedIds: [1, 'a'] } } }, {}).channels.telegram?.allowedIds).toEqual([1, 'a']);
  });

  it('captureIds: boolean-валидация; default — не задан (false-семантика)', () => {
    expect(validateConfig({ channels: { vk: { enabled: true, captureIds: true } } }, {}).channels.vk?.captureIds).toBe(true);
    expect(validateConfig({ channels: { vk: { enabled: true } } }, {}).channels.vk?.captureIds).toBeUndefined();
    expect(() => validateConfig({ channels: { vk: { enabled: true, captureIds: 'yes' } } }, {})).toThrow(/captureIds/);
  });
});
