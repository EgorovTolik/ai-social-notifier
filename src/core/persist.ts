import { closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TgNotifierError } from './errors.js';

function unlinkSafe(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // tmp уже мог исчезнуть — не мешаем пробросу оригинальной ошибки
  }
}

/** Atomic JSON write: tmp file in the same dir + rename.
 *  Task-28 #6: opts.mode — perms файла после записи (напр. 0o600 для candidates.json). */
export function atomicWriteJson(filePath: string, data: unknown, opts?: { mode?: number }): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  // Durability: flush + fsync the tmp file before the atomic rename so the
  // renamed file is not left with unflushed bytes after a crash.
  let fd: number | undefined;
  try {
    fd = openSync(tmp, 'w');
    if (opts?.mode !== undefined) fchmodSync(fd, opts.mode);
    const body = JSON.stringify(data, null, 2);
    writeSync(fd, body, null, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, filePath);
  } catch (err) {
    // Сбой до rename — убираем tmp-файл, чтобы не оставлять сирот в state-директории.
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // fd уже закрыт — ok
      }
      unlinkSafe(tmp);
    } else {
      unlinkSafe(tmp);
    }
    throw err;
  }
}

/** Load JSON or throw a clear error (corrupt/missing file never fails silently). */
export function loadJsonOrThrow<T>(filePath: string, what: string): T | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new TgNotifierError('PERSIST_CORRUPT', `Не могу прочитать ${what} (${filePath}): ${String(err)}`);
  }
  if (raw.trim() === '') return null;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new TgNotifierError(
      'PERSIST_CORRUPT',
      `Повреждённый файл ${what} (${filePath}): ${String(err)}`,
    );
  }
}

export function stateFile(stateDir: string, name: string): string {
  return join(stateDir, name);
}