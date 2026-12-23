import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { TgNotifierError } from './core/errors.js';

/** Task-27: получатель канала — TG chat_id/группа, VK peer_id. label — человекочитаемое имя. */
export interface ChannelRecipient {
  id: string | number;
  label?: string;
}

export interface ChannelConfig {
  enabled: boolean;
  textLimit?: number;
  /** Task-27: целевые получатели канала (кому шлёт демон агент). Нормализуется в validateConfig:
   *  legacy chatId (TG) / groupId+peerId (VK) оборачиваются в единственный recipient с label 'default'.
   *  Приоритет у явного recipients[] (конфликт → warn «recipients приоритетнее»). */
  recipients?: ChannelRecipient[];
  /** Task-27: unify входящий allowlist — union с allowedChats (TG) / allowedPeerIds (VK).
   *  Если ни один не задан — принимаются все (прежнее поведение). */
  allowedIds?: Array<string | number>;
  /** Task-27: bootstrap-режим — входящие от неизвестных allowlist'ов пишутся в candidates.json
   *  (вместо молчаливого drop) и показываются в tg_status. Default false. */
  captureIds?: boolean;
  /** Task-25 (только VK): режим клавиатуры ask-кнопок. false/не задан (default) — чат-клавиатура
   * {inline:false, one_time:true} с автоскрытием после клика; true — legacy inline-клавиатура без one_time. */
  inlineKeyboard?: boolean;
  /** Task-26: read-receipt ack «прочитано» на канале после успешной доставки агенту.
   * false → ack выключен для канала; true/не задан (default) — включён. */
  readReceipt?: boolean;
  /** Extra per-channel fields (chatId, allowedChats, proxyEnv, groupId, token…). */
  [key: string]: unknown;
}

export interface LargeMessageAsFileConfig {
  enabled: boolean;
  thresholdChars: number;
}

export interface WakeConfig {
  default: 'intercom' | 'webhook' | 'poll';
  webhookUrl?: string;
  intercomCli?: string;
  /** Task-21 #5: имя intercom-сессии агента по умолчанию для wake.
   * Fallback-цепочка: запись сессии sessionWakeName → wake.sessionName → sessionKey. */
  sessionName?: string;
}

export interface TgNotifierConfig {
  stateDir: string;
  /** TCP port for the F3 MCP endpoint (default 8787). */
  port: number;
  historyDir: string;
  channels: Record<string, ChannelConfig>;
  defaultChannels: string[];
  largeMessageAsFile: LargeMessageAsFileConfig;
  wake: WakeConfig;
  /** Task-33: TTL входящих медиа (дни) — sweep при старте демона удаляет файлы старше TTL
   * + их meta/seen-записи. Default 7. */
  mediaTtlDays: number;
}

const DEFAULT_STATE_DIR = join(homedir(), '.local', 'state', 'tg-notifier');
const DEFAULT_CONFIG_PATH = join(homedir(), '.config', 'tg-notifier', 'config.json');

/** Resolve config path: TG_NOTIFIER_CONFIG env override, else ~/.config/tg-notifier/config.json. */
export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.TG_NOTIFIER_CONFIG?.trim() || DEFAULT_CONFIG_PATH;
}


/** Expand a leading "~" or "~/..." to the user's home directory. */
export function expandTilde(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

function defaults(): TgNotifierConfig {
  const stateDir = DEFAULT_STATE_DIR;
  return {
    stateDir,
    port: 8787,
    historyDir: join(stateDir, 'history'),
    channels: {
      telegram: { enabled: false, textLimit: 4096 },
      vk: { enabled: false, textLimit: 4000, inlineKeyboard: false },
    },
    defaultChannels: ['telegram'],
    largeMessageAsFile: { enabled: true, thresholdChars: 8000 },
    wake: { default: 'intercom' },
    mediaTtlDays: 7,
  };
}

export interface ExpandEnvOptions {
  /** true — незаданные env-ссылки остаются литералом "env:NAME" и копятся в opts.missing
   *  (демон тогда пропускает соответствующий канал с warn вместо фатального падения). */
  keepOnMissing?: boolean;
  missing?: string[];
}

/** Expand "env:NAME" values from process.env (recursively through objects/arrays). */
export function expandEnvRefs(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
  opts?: ExpandEnvOptions,
): unknown {
  if (typeof value === 'string') {
    if (!value.startsWith('env:')) return value;
    const name = value.slice(4).trim();
    if (name === '') {
      throw new TgNotifierError('CONFIG_INVALID', 'Пустое имя в ссылке вида "env:NAME".');
    }
    const resolved = env[name];
    if (resolved === undefined) {
      if (opts?.keepOnMissing) {
        opts.missing?.push(name);
        return value; // литерал "env:NAME" — потребитель распознаёт и пропускает канал
      }
      throw new TgNotifierError('CONFIG_INVALID', `Переменная окружения "${name}" (ссылка "${value}") не задана.`);
    }
    return resolved;
  }
  if (Array.isArray(value)) return value.map((item) => expandEnvRefs(item, env, opts));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, expandEnvRefs(v, env, opts)]),
    );
  }
  return value;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------- task-27 recipients

function recipientIdOk(id: unknown): boolean {
  if (typeof id === 'number') return Number.isFinite(id);
  if (typeof id === 'string') return id.trim() !== '';
  return false;
}

/** Валидация channels.<name>.recipients: массив {id: string|number непустой, label?},
 *  labels уникальны если заданы.
 *  Task-28 #4: дубли id внутри канала → warn + dedupe (доставка один раз); возвращает
 *  очищенный список (порядок сохраняется).
 *  Task-29 (live-инцидент 23-12, GL-production): пустой массив — НЕ фатал (warn в
 *  normalizeChannelRecipients «включён без получателей — fan-out его пропустит»);
 *  disabled-каналы не валидируются строго — мусор в recipients максимум warn. */
function validateRecipients(name: string, enabled: boolean, raw: unknown): ChannelRecipient[] {
  const strict = (): ChannelRecipient[] => {
    if (!Array.isArray(raw)) {
      throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": recipients должен быть массивом {id, label?}.`);
    }
    // Task-29: пустой массив валиден — канал остаётся в конфигурации, warn даёт normalize.
    if (raw.length === 0) return [];
    const labels = new Set<string>();
    const seenIds = new Set<string>();
    const out: ChannelRecipient[] = [];
    for (const [i, item] of raw.entries()) {
      if (!isPlainObject(item)) {
        throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": recipients[${i}] должен быть объектом {id, label?}.`);
      }
      if (!recipientIdOk(item.id)) {
        throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": recipients[${i}].id должен быть непустой строкой или числом.`);
      }
      if (item.label !== undefined) {
        if (typeof item.label !== 'string' || item.label.trim() === '') {
          throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": recipients[${i}].label должен быть непустой строкой.`);
        }
        if (labels.has(item.label)) {
          throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": дублирующийся label "${item.label}" в recipients.`);
        }
        labels.add(item.label);
      }
      // Task-28 #4: дедупликация по String(id) — 5 и "5" это один получатель (двойная доставка).
      const idKey = String(item.id);
      if (seenIds.has(idKey)) {
        console.warn(
          `[config] канал "${name}": дублирующийся id ${idKey} в recipients[${i}] — удалён (доставка одному получателю один раз)`,
        );
        continue;
      }
      seenIds.add(idKey);
      out.push({ id: item.id as string | number, ...(item.label !== undefined ? { label: item.label as string } : {}) });
    }
    return out;
  };
  if (enabled) return strict();
  try {
    return strict();
  } catch (err) {
    console.warn(
      `[config] канал "${name}" (disabled): невалидные recipients проигнорированы (${err instanceof Error ? err.message : String(err)})`,
    );
    return [];
  }
}

/** Task-28 #7: валидный recipient id для отображения (tg_status / check-отчёт).
 *  0/'0' — плейсхолдер unset-legacy-поля, не реальный адрес TG chat_id/VK peer_id. */
export function isValidRecipientId(id: unknown): boolean {
  if (typeof id === 'number') return Number.isFinite(id) && id !== 0;
  if (typeof id === 'string') {
    const t = id.trim();
    return t !== '' && t !== '0';
  }
  return false;
}

/** Валидация channels.<name>.allowedIds: массив string|number (непустые). */
function validateAllowedIds(name: string, raw: unknown): void {
  if (!Array.isArray(raw) || raw.some((v) => !recipientIdOk(v))) {
    throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": allowedIds должен быть массивом непустых string|number.`);
  }
}

/** Legacy-алиасы получателя: TG chatId; VK groupId+peerId (peer_id по умолчанию = -groupId).
 *  Task-29: 0/'0' — плейсхолдер unset-legacy-поля → считаем отсутствующим (инцидент 23-12:
 *  recipient id=0 не создавали бы ни в каком виде). */
function legacyRecipientId(name: string, ch: Record<string, unknown>): string | number | undefined {
  const legacyChatId = ch.chatId;
  if (legacyChatId !== undefined && isValidRecipientId(legacyChatId)) return legacyChatId as string | number;
  const groupId = ch.groupId;
  if (groupId === undefined || !isValidRecipientId(groupId)) return undefined;
  const peerId = ch.peerId;
  if (peerId !== undefined && isValidRecipientId(peerId)) return peerId as string | number;
  // VK: группа адресзуется отрицательным peer_id (правило VkAdapter); groupId уже отрицательный — не инвертируем.
  const gidNum = Number(String(groupId));
  return Number.isFinite(gidNum) && gidNum > 0 ? -gidNum : (groupId as string | number);
}

/** Task-27 backward-compat: оборачивает legacy chatId/groupId+peerId в единственный
 *  recipient {id, label:'default'}; явные recipients приоритетнее (конфликт → warn). */
function normalizeChannelRecipients(name: string, merged: ChannelConfig): void {
  const rec = merged.recipients as unknown;
  if (Array.isArray(rec) && rec.length > 0) {
    const legacyId = legacyRecipientId(name, merged as Record<string, unknown>);
    if (legacyId !== undefined) {
      console.warn(
        `[config] канал "${name}": заданы и recipients, и legacy-поле (chatId/groupId/peerId) — recipients приоритетнее, legacy игнорируется`,
      );
    }
    return;
  }
  const legacyId = legacyRecipientId(name, merged as Record<string, unknown>);
  if (legacyId !== undefined) {
    merged.recipients = [{ id: legacyId, label: 'default' }];
  }
  // Task-29: enabled-канал без получателей (recipients:[]/ключ удалён, legacy chatId=0/peerId=0)
  // — warn, НЕ фатал; демон стартует, fan-out по такому каналу даст fail-result.
  if (merged.enabled === true) {
    const recips = merged.recipients as unknown;
    if (!Array.isArray(recips) || recips.length === 0) {
      console.warn(`[config] канал "${name}" включён без получателей — fan-out его пропустит`);
    }
  }
}

/** Task-27: эффективный входящий allowlist канала — union allowedChats/allowedPeerIds/allowedIds.
 *  Пустой массив → «принимаются все» (прежнее поведение адаптеров). */
export function effectiveAllowedIds(ch: ChannelConfig | undefined): Array<string | number> {
  if (!ch) return [];
  const out: Array<string | number> = [];
  for (const key of ['allowedChats', 'allowedPeerIds', 'allowedIds'] as const) {
    const v = (ch as Record<string, unknown>)[key];
    if (Array.isArray(v)) {
      for (const item of v) if (typeof item === 'string' || typeof item === 'number') out.push(item);
    }
  }
  return out;
}

const KNOWN_TOP_LEVEL_KEYS = [
  'stateDir',
  'port',
  'channels',
  'defaultChannels',
  'largeMessageAsFile',
  'wake',
  'mediaTtlDays',
] as const;

export function validateConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): TgNotifierConfig {
  const base = defaults();
  if (!isPlainObject(raw)) {
    throw new TgNotifierError('CONFIG_INVALID', 'Конфиг должен быть JSON-объектом.');
  }

  const unknownKeys = Object.keys(raw).filter((k) => !(KNOWN_TOP_LEVEL_KEYS as readonly string[]).includes(k));
  if (unknownKeys.length > 0) {
    console.warn(`[config] неизвестные top-level ключи (игнорируются): ${unknownKeys.join(', ')}`);
  }

  const config: TgNotifierConfig = { ...base };

  if (raw.stateDir !== undefined) {
    if (typeof raw.stateDir !== 'string' || raw.stateDir.trim() === '') {
      throw new TgNotifierError('CONFIG_INVALID', 'stateDir должен быть непустой строкой.');
    }
    config.stateDir = expandTilde(raw.stateDir.trim());
    config.historyDir = join(config.stateDir, 'history');
  }

  if (raw.port !== undefined) {
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
      throw new TgNotifierError('CONFIG_INVALID', 'port должен быть целым числом в диапазоне 1..65535.');
    }
    config.port = raw.port;
  }

  if (raw.channels !== undefined) {
    if (!isPlainObject(raw.channels)) {
      throw new TgNotifierError('CONFIG_INVALID', 'channels должен быть объектом { channelName: {...} }.');
    }
    for (const [name, ch] of Object.entries(raw.channels)) {
      if (!isPlainObject(ch)) {
        throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": конфигурация канала должна быть объектом.`);
      }
      if (typeof ch.enabled !== 'boolean') {
        throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": поле enabled (boolean) обязательно.`);
      }
      if (ch.textLimit !== undefined) {
        if (typeof ch.textLimit !== 'number' || !Number.isFinite(ch.textLimit) || ch.textLimit <= 0) {
          throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": textLimit должен быть положительным числом.`);
        }
      }
      // Task-25: inlineKeyboard — только boolean (только VK-канал его использует; на прочие каналы не роняем).
      if (ch.inlineKeyboard !== undefined && typeof ch.inlineKeyboard !== 'boolean') {
        throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": inlineKeyboard должен быть boolean.`);
      }
      // Task-26: readReceipt — per-channel boolean (default true при Отсутствии).
      if (ch.readReceipt !== undefined && typeof ch.readReceipt !== 'boolean') {
        throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": readReceipt должен быть boolean.`);
      }
      // Task-27: recipients[] / allowedIds / captureIds; Task-28 #4 — dedupe дублей id
      if (ch.recipients !== undefined) ch.recipients = validateRecipients(name, ch.enabled === true, ch.recipients);
      if (ch.allowedIds !== undefined) validateAllowedIds(name, ch.allowedIds);
      if (ch.captureIds !== undefined && typeof ch.captureIds !== 'boolean') {
        throw new TgNotifierError('CONFIG_INVALID', `Канал "${name}": captureIds должен быть boolean.`);
      }
      const merged = { ...config.channels[name], ...ch } as ChannelConfig;
      config.channels[name] = merged;
    }
    // Task-27: нормализация recipients — backward-compat wrap legacy-полей.
    for (const [name, merged] of Object.entries(config.channels)) {
      normalizeChannelRecipients(name, merged);
    }
  }

  if (raw.defaultChannels !== undefined) {
    if (!Array.isArray(raw.defaultChannels) || raw.defaultChannels.some((c) => typeof c !== 'string')) {
      throw new TgNotifierError('CONFIG_INVALID', 'defaultChannels должен быть массивом строк.');
    }
    config.defaultChannels = raw.defaultChannels as string[];
  }

  if (raw.largeMessageAsFile !== undefined) {
    if (!isPlainObject(raw.largeMessageAsFile)) {
      throw new TgNotifierError('CONFIG_INVALID', 'largeMessageAsFile должен быть объектом {enabled, thresholdChars}.');
    }
    const lmaf = raw.largeMessageAsFile;
    if (lmaf.enabled !== undefined && typeof lmaf.enabled !== 'boolean') {
      throw new TgNotifierError('CONFIG_INVALID', 'largeMessageAsFile.enabled должен быть boolean.');
    }
    if (lmaf.thresholdChars !== undefined) {
      if (typeof lmaf.thresholdChars !== 'number' || !Number.isFinite(lmaf.thresholdChars) || lmaf.thresholdChars <= 0) {
        throw new TgNotifierError('CONFIG_INVALID', 'largeMessageAsFile.thresholdChars должен быть положительным числом.');
      }
    }
    config.largeMessageAsFile = { ...base.largeMessageAsFile, ...(lmaf as Partial<LargeMessageAsFileConfig>) };
  }

  if (raw.wake !== undefined) {
    if (!isPlainObject(raw.wake)) {
      throw new TgNotifierError('CONFIG_INVALID', 'wake должен быть объектом {default, webhookUrl?, intercomCli?, sessionName?}.');
    }
    const wake = raw.wake;
    if (wake.default !== undefined) {
      if (!['intercom', 'webhook', 'poll'].includes(wake.default as string)) {
        throw new TgNotifierError('CONFIG_INVALID', 'wake.default: допустимы intercom | webhook | poll.');
      }
    }
    if (wake.webhookUrl !== undefined && typeof wake.webhookUrl !== 'string') {
      throw new TgNotifierError('CONFIG_INVALID', 'wake.webhookUrl должен быть строкой.');
    }
    if (wake.intercomCli !== undefined && typeof wake.intercomCli !== 'string') {
      throw new TgNotifierError('CONFIG_INVALID', 'wake.intercomCli должен быть строкой.');
    }
    if (wake.sessionName !== undefined && typeof wake.sessionName !== 'string') {
      throw new TgNotifierError('CONFIG_INVALID', 'wake.sessionName должен быть строкой.');
    }
    const mergedWake = { ...base.wake, ...(wake as Partial<WakeConfig>) };
    if (typeof mergedWake.intercomCli === 'string' && mergedWake.intercomCli.trim() !== '') {
      mergedWake.intercomCli = expandTilde(mergedWake.intercomCli.trim());
    }
    config.wake = mergedWake;
  }

  // Task-33: mediaTtlDays — положительное число (дни); default 7 из defaults().
  if (raw.mediaTtlDays !== undefined) {
    if (typeof raw.mediaTtlDays !== 'number' || !Number.isFinite(raw.mediaTtlDays) || raw.mediaTtlDays <= 0) {
      throw new TgNotifierError('CONFIG_INVALID', 'mediaTtlDays должен быть положительным числом (дни).');
    }
    config.mediaTtlDays = raw.mediaTtlDays;
  }

  for (const ch of config.defaultChannels) {
    if (!(ch in config.channels)) {
      throw new TgNotifierError(
        'CONFIG_INVALID',
        `defaultChannels содержит неизвестный канал "${ch}". Известные каналы: ${Object.keys(config.channels).join(', ')}.`,
      );
    }
  }

  return config;
}

/** Load + expand + validate config. Missing file → defaults (check still passes). */
export function loadConfig(configPath?: string, env: NodeJS.ProcessEnv = process.env): TgNotifierConfig {
  const path = configPath ?? resolveConfigPath(env);
  if (!existsSync(path)) {
    return validateConfig({}, env);
  }
  let rawText: string;
  try {
    rawText = readFileSync(path, 'utf8');
  } catch (err) {
    throw new TgNotifierError('CONFIG_NOT_FOUND', `Не могу прочитать конфиг ${path}: ${String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new TgNotifierError('CONFIG_INVALID', `Конфиг ${path} — невалидный JSON: ${String(err)}`);
  }
  // expand "env:NAME" before validation. Незаданные переменные НЕ роняют загрузку:
  // ссылка остаётся литералом "env:NAME", а демон/отчёт пропускают такой канал с warn
  // (иначе `run` без токена в env падал бы на старте — инцидент 23-12-2026 после рестарта pi).
  return validateConfig(expandEnvRefs(parsed, env, { keepOnMissing: true }), env);
}

/** Human-readable report lines for `tg-notifier check`. */
export function configReportLines(
  config: TgNotifierConfig,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const lines: string[] = [];
  const names = Object.keys(config.channels).sort();
  if (names.length === 0) lines.push('(каналы не настроены)');
  for (const name of names) {
    const ch = config.channels[name];
    if (!ch) continue;
    const state = ch.enabled ? 'enabled' : 'disabled';
    let extra = '';
    if (typeof ch.proxyEnv === 'string' && ch.proxyEnv !== '') {
      const set = env[ch.proxyEnv] !== undefined;
      extra = `, proxy ${ch.proxyEnv}: ${set ? 'задан' : 'НЕ задан'}`;
    }
    if (typeof ch.token === 'string' && ch.token.trim() !== '') {
      extra += ch.token.startsWith('env:')
        ? `, token: ${ch.token} — НЕ задана (канал будет пропущен)`
        : ', token: развёрнут';
    }
    // Task-25: режим клавиатуры VK — отражаем эффективное значение (default чат+one_time).
    if (name === 'vk') {
      extra += ch.inlineKeyboard === true
        ? ', кнопки VK: inline (legacy, без one_time)'
        : ', кнопки VK: чат+one_time (автоскрытие)';
    }
    // Task-26: read-receipt — печатаем только явное выключение (default true не засоряем отчёт).
    if (ch.readReceipt === false) extra += ', read-receipt: off';
    // Task-27: список получателей канала (нормализованные recipients, включая legacy-wrap).
    // Task-28 #7: печатаем только для enabled-каналов и только валидные id (без плейсхолдера 0).
    const recips = ch.enabled && Array.isArray(ch.recipients) ? (ch.recipients as ChannelRecipient[]).filter((r) => isValidRecipientId(r?.id)) : [];
    if (recips.length > 0) {
      extra += `, получатели: ${recips.map((r) => (r.label ? `${r.label}=${r.id}` : String(r.id))).join(', ')}`;
    }
    lines.push(`канал "${name}": ${state}${extra}`);
  }
  lines.push(`defaultChannels: ${config.defaultChannels.join(', ') || '(пусто)'}`);
  lines.push(
    `file-mode: ${config.largeMessageAsFile.enabled ? 'on' : 'off'} (threshold ${config.largeMessageAsFile.thresholdChars} chars)`,
  );
  lines.push(`wake.default: ${config.wake.default}`);
  lines.push(`port: ${config.port}`);
  lines.push(`stateDir: ${config.stateDir}`);
  lines.push(`mediaTtlDays: ${config.mediaTtlDays} (входящие медиа: downloads/, лимит TG getFile 20MB)`);
  return lines;
}