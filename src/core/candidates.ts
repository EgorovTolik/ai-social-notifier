import { atomicWriteJson, loadJsonOrThrow, stateFile } from './persist.js';

/** Task-27: кандидат на registration-allowlist (bootstrap-режим captureIds). */
export interface CandidateRecord {
  channel: string;
  peerId: string;
  /** Первый текст входящего от кандидата (≤120 символов). */
  firstText?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  count: number;
}

type CandidateMap = Record<string, CandidateRecord>;

const FIRST_TEXT_MAX = 120;
/** Task-28 #6: кап числа кандидатов; при превышении дропаем старейших (по firstSeenAt) с warn. */
const MAX_CANDIDATES = 200;
/** Task-28 #6: приватность — candidates.json содержит чужие peer_id + фрагменты текста → 0600. */
const CANDIDATES_FILE_MODE = 0o600;

/**
 * Task-27 (captureIds bootstrap): входящие от неизвестных allowlist'ов peer'ов пишутся
 * сюда вместо молчаливого drop — state-файл candidates.json (peer/channel, первый text
 * ≤120 симв, ts, счётчик). tg_status показывает кандидатов в поле candidates[].
 */
export class CandidateStore {
  private map: CandidateMap = {};
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly warn: (line: string) => void;

  constructor(stateDir: string, opts?: { now?: () => number; warn?: (line: string) => void }) {
    this.filePath = stateFile(stateDir, 'candidates.json');
    this.now = opts?.now ?? Date.now;
    this.warn = opts?.warn ?? ((l: string) => console.warn(`[candidates] ${l}`));
    const data = loadJsonOrThrow<CandidateMap>(this.filePath, 'Candidate store');
    this.map = data ?? {};
  }

  private static key(channel: string, peerId: string | number): string {
    return `${channel}|${String(peerId)}`;
  }

  /** Зафиксировать входящее от кандидата. Возвращает true при ПЕРВОМ появлении ключа. */
  record(channel: string, peerId: string | number, text?: string): boolean {
    const key = CandidateStore.key(channel, peerId);
    const ts = this.now();
    const existing = this.map[key];
    if (existing) {
      existing.count += 1;
      existing.lastSeenAt = ts;
      this.save();
      return false;
    }
    this.map[key] = {
      channel,
      peerId: String(peerId),
      ...(text !== undefined && text.trim() !== '' ? { firstText: text.slice(0, FIRST_TEXT_MAX) } : {}),
      firstSeenAt: ts,
      lastSeenAt: ts,
      count: 1,
    };
    this.rotateIfNeeded();
    this.save();
    return true;
  }

  /** Task-28 #6: кап ≤MAX_CANDIDATES — ротация по ts (старейшие firstSeenAt дропаются) с warn. */
  private rotateIfNeeded(): void {
    while (Object.keys(this.map).length > MAX_CANDIDATES) {
      let oldestKey: string | undefined;
      let oldestTs = Infinity;
      for (const [k, v] of Object.entries(this.map)) {
        if (v.firstSeenAt < oldestTs) {
          oldestTs = v.firstSeenAt;
          oldestKey = k;
        }
      }
      if (oldestKey === undefined) break;
      const dropped = this.map[oldestKey]!;
      delete this.map[oldestKey];
      this.warn(
        `candidates.json: кап ${MAX_CANDIDATES} exceeded — сброшен старейший кандидат ${dropped.peerId} (${dropped.channel}, firstSeenAt=${dropped.firstSeenAt})`,
      );
    }
  }

  /** Все кандидаты (сортировка по firstSeenAt). */
  all(): CandidateRecord[] {
    return Object.values(this.map).sort((a, b) => a.firstSeenAt - b.firstSeenAt || a.peerId.localeCompare(b.peerId));
  }

  has(channel: string, peerId: string | number): boolean {
    return CandidateStore.key(channel, peerId) in this.map;
  }

  save(): void {
    // Task-28 #6: chmod 0600 при каждой записи (как прочие приватные state-файлы).
    atomicWriteJson(this.filePath, this.map, { mode: CANDIDATES_FILE_MODE });
  }
}