import { TgNotifierError } from './errors.js';
import { atomicWriteJson, loadJsonOrThrow, stateFile } from './persist.js';

export interface SessionRecord {
  task?: string;
  shortId: string;
  lastActiveAt: number;
  /** Task-21 #5: имя intercom-сессии агента для wake (первый в fallback-цепочке). */
  sessionWakeName?: string;
}

export type SessionMap = Record<string, SessionRecord>;

/** isError-instruction text for a first send without `task` (protocol, DESIGN.md «Атрибут task»). */
export const MISSING_TASK_INSTRUCTION = [
  'Отсутствует описание задачи. Сгенерируй атрибут `task`: 2–3 строки, только суть —',
  'чем занята эта агентская сессия и о чём запрос. Пользователь увидит его в первом',
  'сообщении как заголовок ветки диалога. Пример:',
  '`task="tg-notifier: проектируем MCP-мост pi↔Telegram, выбор wake-канала"`.',
].join('\n');

const SHORT_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Generate a 3–4 char shortId from [a-z0-9]; collisions get a numeric suffix.
 * Cap 999 суффиксов — осознанно для v1: 998 коллизий на один базовый id практически
 * невозможны; при массовой регистрации — увеличить cap (или расширить алфавит).
 */
export function generateShortId(existing: Iterable<string>, rand: () => number = Math.random): string {
  const taken = new Set(existing);
  const base = makeRandomId(rand);
  if (!taken.has(base)) return base;
  for (let n = 2; n <= 999; n += 1) {
    const candidate = `${base}${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new TgNotifierError('VALIDATION', 'Не удалось сгенерировать уникальный shortId.');
}

function makeRandomId(rand: () => number): string {
  const len = rand() < 0.5 ? 3 : 4;
  let id = '';
  for (let i = 0; i < len; i += 1) {
    id += SHORT_ID_ALPHABET[Math.floor(rand() * SHORT_ID_ALPHABET.length)] as string;
  }
  return id;
}

export interface RegisterResult {
  ok: boolean;
  record?: SessionRecord;
  /** isError instruction text when first send had no task. */
  error?: string;
}

export class SessionRegistry {
  private sessions: SessionMap = {};
  private readonly filePath: string;

  constructor(stateDir: string) {
    this.filePath = stateFile(stateDir, 'sessions.json');
    this.load();
  }

  load(): void {
    const data = loadJsonOrThrow<SessionMap>(this.filePath, 'Session Registry');
    this.sessions = data ?? {};
  }

  save(): void {
    atomicWriteJson(this.filePath, this.sessions);
  }

  get(sessionId: string): SessionRecord | undefined {
    return this.sessions[sessionId];
  }

  has(sessionId: string): boolean {
    return sessionId in this.sessions;
  }

  all(): SessionMap {
    return { ...this.sessions };
  }

  /**
   * Protocol: register (or update) a session. First send without task → isError
   * instruction; task passed later / again → registration or update of description.
   */
  register(sessionId: string, task?: string, now: number = Date.now()): RegisterResult {
    const existing = this.sessions[sessionId];
    if (!existing) {
      const trimmed = task?.trim();
      if (!trimmed) {
        return { ok: false, error: MISSING_TASK_INSTRUCTION };
      }
      const shortId = generateShortId(Object.values(this.sessions).map((s) => s.shortId));
      const record: SessionRecord = { task: trimmed, shortId, lastActiveAt: now };
      this.sessions[sessionId] = record;
      this.save();
      return { ok: true, record };
    }
    // repeated send: task, if provided, updates the description
    const trimmed = task?.trim();
    if (trimmed) existing.task = trimmed;
    existing.lastActiveAt = now;
    this.save();
    return { ok: true, record: existing };
  }

  touch(sessionId: string, now: number = Date.now()): void {
    const record = this.sessions[sessionId];
    if (record) record.lastActiveAt = now;
  }
}

/** Validate a first send: ok when registered/task present, else instruction text. */
export function validateFirstSend(
  session: SessionRecord | undefined,
  task: string | undefined,
): { ok: true } | { ok: false; message: string } {
  if (session?.task) return { ok: true };
  if (task?.trim()) return { ok: true };
  return { ok: false, message: MISSING_TASK_INSTRUCTION };
}