import { atomicWriteJson, loadJsonOrThrow, stateFile } from './persist.js';

export type ChainMap = Record<string, string | number>;

/** Task-27: формат chains.json v2 — {version: 2, heads: {"session|channel|recipient": msgId}}.
 *  Legacy-файл — плоская map с 2-сегментными ключами "session|channel"; мигрируется при загрузке. */
interface ChainFileV2 {
  version: 2;
  heads: ChainMap;
}

export interface ChainRegistryOptions {
  /** Task-27: default-recipient на канал для миграции legacy 2-сегментных ключей.
   *  Ключи без третьего сегмента переезжают на `${sk}|${channel}|${defaultRecipient}`.
   *  Каналы без known default оставляются как есть (lookup без recipient их видит). */
  defaultRecipients?: Record<string, string | number>;
  /** Task-28 #2: логгер коллизий миграции (тесты инжектят). Default — console.warn. */
  warn?: (line: string) => void;
}

function chainKey(sessionKey: string, channel: string, recipient?: string | number): string {
  return recipient === undefined
    ? `${sessionKey}|${channel}`
    : `${sessionKey}|${channel}|${String(recipient)}`;
}

/**
 * Thread Chain Registry: (sessionKey, channel[, recipient]) → lastMsgId.
 * Head advances on sent chunks and on inbound messages that reached the chain via reply_to.
 *
 * Task-27 (v5): ключ тройной — (sessionKey, channel, recipientId); у каждого получателя
 * канала своя ветка диалога со своим head. Реципиент не задан → legacy 2-сегментный ключ
 * (канал без recipients / прямой вызов адаптера). Хранилище chains.json — версия v2
 * {version, heads}; 2-сегментные ключи мигрируются на default-recipient канала (opts).
 */
export class ChainRegistry {
  private chains: ChainMap = {};
  private readonly filePath: string;
  private readonly defaultRecipients?: Record<string, string | number>;
  private readonly warnFn: (line: string) => void;

  constructor(stateDir: string, opts?: ChainRegistryOptions) {
    this.filePath = stateFile(stateDir, 'chains.json');
    this.defaultRecipients = opts?.defaultRecipients;
    this.warnFn = opts?.warn ?? ((l: string) => console.warn(`[chain] ${l}`));
    this.load();
  }

  load(): void {
    const raw = loadJsonOrThrow<ChainFileV2 | ChainMap>(this.filePath, 'Chain Registry');
    let data: ChainMap = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const asV2 = raw as Partial<ChainFileV2>;
      if (asV2.version === 2 && asV2.heads !== undefined && typeof asV2.heads === 'object') {
        data = { ...asV2.heads };
      } else {
        // legacy-форма: плоская map
        data = { ...(raw as ChainMap) };
      }
    }
    // Task-27: миграция 2-сегментных ключей на default-recipient канала (v1 → v2).
    let migrated = false;
    for (const key of Object.keys(data)) {
      const segs = key.split('|');
      if (segs.length !== 2) continue;
      const channel = segs[1]!;
      const def = this.defaultRecipients?.[channel];
      if (def === undefined) continue; // нет known default — ключ остаётся 2-сегментным
      const tripleKey = `${key}|${String(def)}`;
      // Task-28 #2: коллизия — троичный ключ уже есть (смешанный файл v1+v2). НЕ затираем
      // существующий head: «свежесть» по msgId ненадёжна (числовые/строковые id несравнимы),
      // поэтому forward-only skip + warn; legacy 2-сегментный ключ всё равно поглощается.
      if (tripleKey in data) {
        this.warnFn(
          `chains.json: коллизия миграции "${key}" → "${tripleKey}" — троичный ключ уже существует, head сохранён без изменения`,
        );
        delete data[key];
        migrated = true;
        continue;
      }
      data[tripleKey] = data[key]!;
      delete data[key];
      migrated = true;
    }
    this.chains = data;
    if (migrated) this.save();
  }

  save(): void {
    atomicWriteJson(this.filePath, { version: 2, heads: this.chains } satisfies ChainFileV2);
  }

  current(sessionKey: string, channel: string, recipient?: string | number): string | number | undefined {
    return this.chains[chainKey(sessionKey, channel, recipient)];
  }

  /** Task-27: есть ли цепочка сессии на канале (2-сегментная ИЛИ любой recipient-тройной). */
  has(sessionKey: string, channel: string): boolean {
    if (`${sessionKey}|${channel}` in this.chains) return true;
    const prefix = `${sessionKey}|${channel}|`;
    return Object.keys(this.chains).some((k) => k.startsWith(prefix));
  }

  /**
   * Move head to msgId — but only forward. Returns the effective head after the call.
   * Numeric msgIds compare numerically; non-numeric compares lexicographically.
   */
  nextHead(sessionKey: string, channel: string, msgId: string | number, recipient?: string | number): string | number {
    const key = chainKey(sessionKey, channel, recipient);
    const cur = this.chains[key];
    if (cur === undefined || isForward(msgId, cur)) {
      this.chains[key] = msgId;
      this.save();
    }
    return this.chains[key] as string | number;
  }

  all(): ChainMap {
    return { ...this.chains };
  }
}

/**
 * Task-27: разбор ключа chains.json под конкретный канал входящего:
 * `sk|channel` → {sessionKey}; `sk|channel|recipient` → {sessionKey, recipient}.
 * Plain-inbound атрибуция использует это для troичного ключа следующего head'а.
 */
export function parseChainKeyForKey(
  key: string,
  channel: string,
): { sessionKey: string; recipient?: string } | null {
  const twoSeg = `|${channel}`;
  if (key.endsWith(twoSeg)) return { sessionKey: key.slice(0, key.length - twoSeg.length) };
  const marker = `|${channel}|`;
  const pos = key.lastIndexOf(marker);
  if (pos > 0) return { sessionKey: key.slice(0, pos), recipient: key.slice(pos + marker.length) };
  return null;
}

/**
 * Forward-only comparison. If both ids are numeric-like — compare as numbers;
 * otherwise compare lexicographically. The head advances ONLY on strict growth
 * by the chosen comparison ('a1' after 'a2' is stale and ignored; any other equal id
 * is not a move).
 *
 * Смешанная «числоподобность» (один id числоподобный, другой нет) — сравнение
 * бессмысленно: head НЕ двигаем (никакой из comparators не выражает порядок
 * между числом и строкой).
 */
function isNumericLike(v: string | number): boolean {
  return typeof v === 'number' ? Number.isFinite(v) : v.trim() !== '' && Number.isFinite(Number(v));
}

function isForward(candidate: string | number, current: string | number): boolean {
  const cNum = isNumericLike(candidate);
  const uNum = isNumericLike(current);
  if (cNum !== uNum) return false; // mixed types — head stays put
  if (cNum && uNum) return Number(candidate) > Number(current);
  return String(candidate) > String(current);
}