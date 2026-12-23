// src/mcp/tools.ts — хендлеры 5 инструментов (чистые функции от deps-объекта).
// Все операции над registries/history/adapters идут через deps; сеть — только через adapters.
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import type { Button, ChannelAdapter, Inbound, OutboundAttachment } from '../channels/types.js';
import { decodeCallbackData, encodeCallbackData } from '../channels/types.js';
import type { AskRegistry } from '../core/ask.js';
import type { CandidateStore } from '../core/candidates.js';
import type { ChainRegistry } from '../core/chain.js';
import { truncateLabel } from '../core/label.js';
import type { SessionRegistry } from '../core/session.js';
import { taskSlug, HistoryStore, type HistoryEntry } from '../core/history.js';
import { atomicWriteJson, loadJsonOrThrow, stateFile } from '../core/persist.js';
import { isValidRecipientId, type ChannelRecipient, type TgNotifierConfig } from '../config.js';

export const DEFAULT_SESSION_KEY = 'default';

// ---------------------------------------------------------------- wake probe

export interface WakeProbe {
  readonly default: 'intercom' | 'webhook' | 'poll';
  /** true если pi-intercom доступен (кешируется 60с). */
  intercomAvailable(): Promise<boolean>;
}

const WAKE_CACHE_MS = 60_000;

/** Wake-доставка: fire-and-forget сообщение агентской intercom-сессии (task-21 #6).
 *
 * Task-26 (read-receipt): результат вызова управляет ack «прочитано» на канале источника:
 * resolve(true) — доставлено (разрешён ack); resolve(false) — не доставлено (unavailable/
 * ошибка; sender уже залогировал warn — ack НЕ шлём); resolve(void/undefined)/resolve(true)
 * от инъекций-моков считаются доставленными; reject/throw — ошибка (warn в daemon, ack нет). */
export interface WakeSender {
  send(sessionTarget: string, message: string): void | boolean | Promise<void | boolean>;
}

/** deps.wake = probe + опциональный sender (инъекция для тестов; без send — только poll/tg_check). */
export type Wake = WakeProbe & Partial<WakeSender>;

/** Проверка наличия CLI `pi-intercom` в PATH (или явного интерпретатора из конфига). */
export function createWakeProbe(config: TgNotifierConfig, env: NodeJS.ProcessEnv = process.env): WakeProbe {
  const cli = config.wake.intercomCli?.trim() || 'pi-intercom';
  let cached: { at: number; available: boolean } | undefined;
  return {
    default: config.wake.default,
    async intercomAvailable(): Promise<boolean> {
      const now = Date.now();
      if (cached && now - cached.at < WAKE_CACHE_MS) return cached.available;
      let available = false;
      try {
        execFileSync('which', [cli], { stdio: ['ignore', 'pipe', 'ignore'], env });
        available = true;
      } catch {
        // `which` не нашёл или сам недоступен — пробуем прямо выполнить --version
        try {
          execFileSync(cli, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], env });
          available = true;
        } catch {
          available = false;
        }
      }
      cached = { at: now, available };
      return available;
    },
  };
}

/** Интервал повтора warn'а о недоступном intercom — не чаще 1 строки в час (task-21 #6). */
const WAKE_UNAVAILABLE_WARN_INTERVAL_MS = 3_600_000;

export interface IntercomWakeOptions {
  probe: WakeProbe;
  /** CLI или интерпретатор (конфиг wake.intercomCli); default 'pi-intercom'. */
  cli?: string;
  env?: NodeJS.ProcessEnv;
  warn?: (line: string) => void;
  /** Таймаут спавна CLI (мс). Default 5000. */
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Task-21 #6: дефолтная реализация wake — спавнит `pi-intercom send --to <target>
 * --text "<text>"` с таймаутом 5с; ошибки — только warn (деградация на опрос tg_check
 * уже заложена протоколом). Если probe знает, что pi-intercom недоступен — пропуск тихо
 * (максимум 1 строка warn/час).
 */
export function createIntercomWakeSender(opts: IntercomWakeOptions): WakeSender {
  const cli = opts.cli?.trim() || 'pi-intercom';
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? ((l: string) => console.warn(`[wake] ${l}`));
  const timeoutMs = opts.timeoutMs ?? 5000;
  let lastUnavailableWarnAt = -Infinity;
  return {
    async send(sessionTarget: string, message: string): Promise<boolean> {
      if (!(await opts.probe.intercomAvailable())) {
        const now = opts.now?.() ?? Date.now();
        if (now - lastUnavailableWarnAt >= WAKE_UNAVAILABLE_WARN_INTERVAL_MS) {
          lastUnavailableWarnAt = now;
          warn('pi-intercom недоступен — wake пропущен (деградация на опрос tg_check); повторный warn не чаще 1/час');
        }
        // Task-26: false → wake не доставлен → read-receipt ack НЕ шлём.
        return false;
      }
      try {
        await new Promise<void>((resolve, reject) => {
          execFile(cli, ['send', '--to', sessionTarget, '--text', message], { timeout: timeoutMs, env }, (err) =>
            err ? reject(err) : resolve(),
          );
        });
        return true; // доставлено агенту → daemon пошлёт ack «прочитано»
      } catch (err) {
        // деградация: агент всё равно увидит ответ через tg_check — не роняем handleInbound
        warn(`wake intercom send failed (${sessionTarget}): ${err instanceof Error ? err.message : String(err)}`);
        return false; // ошибка wake → ack не нужен (сообщение легло в inbox, агент его не «получил»)
      }
    },
  };
}

// ------------------------------------------------------- last-check tracker

interface LastCheckMap { [sessionKey: string]: number }

/** Per-session «последняя проверка» — персистентно в stateDir (tg_check inbox). */
export class LastCheckTracker {
  private map: LastCheckMap = {};
  private readonly filePath: string;

  constructor(stateDir: string) {
    this.filePath = stateFile(stateDir, 'last-check.json');
    const data = loadJsonOrThrow<LastCheckMap>(this.filePath, 'Last-check tracker');
    this.map = data ?? {};
  }

  get(sessionKey: string): number {
    return this.map[sessionKey] ?? 0;
  }

  set(sessionKey: string, ts: number): void {
    this.map[sessionKey] = ts;
    atomicWriteJson(this.filePath, this.map);
  }
}

// ------------------------------------------------------------------ deps

export interface ToolsDeps {
  config: TgNotifierConfig;
  sessions: SessionRegistry;
  asks: AskRegistry;
  chain: ChainRegistry;
  history: HistoryStore;
  adapters: Map<string, ChannelAdapter>;
  wake: Wake;
  stateDir: string;
  /** Task-27 (captureIds): хранилище кандидатов registration-allowlist; tg_status показывает candidates[]. */
  candidates?: CandidateStore;
  /** Task-26: инъекция read-receipt ack (тесты). По умолчанию — адаптер канала .markRead()
   * с per-channel гейтом config.channels.<name>.readReceipt (default true). */
  markRead?: (channel: string, inbound: Inbound) => void | Promise<void>;
  /** Task-30: инъекция тех. ack на TG inline-callback (гашение спиннера; тесты).
   * По умолчанию — адаптер telegram.answerCallbackQuery(inbound.callbackQueryId, '✅'). */
  tgAck?: (inbound: Inbound) => void | Promise<void>;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Injectable randomness for synthetic conversation ids (tests). */
  rand?: () => string;
}

function synthId(deps: ToolsDeps, prefix: string): string {
  const rand = deps.rand ? deps.rand() : randomBytes(4).toString('hex');
  return `${prefix}_${(deps.now?.() ?? Date.now()).toString(36)}_${rand}`;
}

// ------------------------------------------------------------ tool results

export interface ToolTextResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export function okJson(result: Record<string, unknown>): ToolTextResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    structuredContent: result,
  };
}

export function failResult(message: string): ToolTextResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

// ----------------------------------------------------- publish pipeline

export interface PublishOptions {
  channel: string;
  sessionKey: string;
  /** Task for the opening header `[agent | task]`; required when header=true. */
  task?: string;
  shortId?: string;
  /** Body WITHOUT the opening header (added by this function when first-of-chain and header=true). */
  text: string;
  buttons?: Button[];
  askId?: string;
  asFile?: boolean;
  /** Task-32: вложения (уже провалидированные хендлером: только существующие/читаемые). */
  attachments?: OutboundAttachment[];
  /** Add the opening `[agent-id | task]` header on a chain start. Default true. */
  header?: boolean;
  /** Task-27: получатель канала (TG chat_id / VK peer_id) — override адреса адаптера.
   *  Не задан → legacy-поведение (дефолтный таргет канала); head цепочки — тройной ключ. */
  recipient?: string | number;
}

export interface PublishOutcome {
  channel: string;
  recipient?: string | number;
  msgId?: string | number;
  body: string;
  error?: string;
  /** Task-32: msgIds успешно отправленных медиа-сообщений канала (deliveredTo kind:'media'). */
  mediaMsgIds?: Array<string | number>;
  /** Task-32: per-attachment отказы канала (в failures[] с тегом канала/получателя). */
  attachmentFailures?: string[];
}

/** Task-27: все получатели настроенных каналов — для `to`-валидации и подсказок.
 *  Task-28 #1 / Task-29 R21: сверяем по построенным ВКЛЮЧЁННЫМ каналам (enabled === true
 *  И адаптер в deps.adapters) — label выключенного/непостроенного канала не проходит
 *  `to`-валидацию тихо. */
export function allRecipients(deps: ToolsDeps): Array<{ channel: string; id: string | number; label?: string }> {
  const out: Array<{ channel: string; id: string | number; label?: string }> = [];
  for (const [name, ch] of Object.entries(deps.config.channels)) {
    if (ch?.enabled !== true) continue; // выключенный канал — его recipients недоступны
    if (!deps.adapters.has(name)) continue; // канал не построен — его recipients недоступны
    for (const r of Array.isArray(ch?.recipients) ? ch.recipients : []) {
      out.push({ channel: name, id: r.id, ...(r.label !== undefined ? { label: r.label } : {}) });
    }
  }
  return out;
}

/** Цели fan-out по одному каналу (Task-29 R21: общий хелпер для fanOutHasTargets и
 *  publishFanOut — выбор целей больше не дублируется, расхождение статически невозможно). */
interface FanOutPlanEntry {
  channel: string;
  /** Цели канала: явные recipients (после `to`-сужения); legacy-канал — [undefined] (отправка без recipient). */
  targets: Array<ChannelRecipient | undefined>;
}

/** Task-28 #1 / Task-29 R21: план целей fan-out, сверенный с построенными адаптерами:
 *  - канал без явного recipients[] → legacy-цель (попытка доставки, при отказе — failures);
 *  - recipients:[] (Task-29) → канал не даёт целей (fan-out его пропускает);
 *  - канал с recipients, но БЕЗ адаптера → цели не даёт (fail-result сразу на пре-чеке,
 *    а не «пройдёт пре-чек и упадёт позже» в failures);
 *  - `to`-сужение до нуля целей → канал пропускается (не failure). */
function planFanOut(
  deps: ToolsDeps,
  channels: string[] | undefined,
  to: Array<string | number> | undefined,
): FanOutPlanEntry[] {
  const requested = channels?.length ? channels : deps.config.defaultChannels;
  const toMatcher = to
    ? (r: ChannelRecipient): boolean => to.some((t) => String(t) === String(r.id) || r.label === String(t))
    : undefined;
  const plan: FanOutPlanEntry[] = [];
  for (const channel of requested) {
    const rec = deps.config.channels[channel]?.recipients;
    if (!Array.isArray(rec)) {
      plan.push({ channel, targets: [undefined] }); // legacy-цель — попытка доставки состоится
      continue;
    }
    if (rec.length === 0) continue; // Task-29: recipients:[] — fan-out пропускает канал
    const narrowed = toMatcher ? rec.filter(toMatcher) : rec;
    if (toMatcher && narrowed.length === 0) continue; // `to` сузил канал до нуля
    if (!deps.adapters.has(channel)) continue; // R21: recipients без адаптера — цели нет сразу
    plan.push({ channel, targets: narrowed.map((r) => r as ChannelRecipient | undefined) });
  }
  return plan;
}

/** Task-28 #1: будет ли у fan-out хотя бы одна цель доставки (иначе ask/send — тихий no-op).
 *  Выбор целей идентичен publishFanOut — общий хелпер planFanOut (Task-29 R21). */
function fanOutHasTargets(
  deps: ToolsDeps,
  channels: string[] | undefined,
  to: Array<string | number> | undefined,
): boolean {
  return planFanOut(deps, channels, to).length > 0;
}

/** Task-27: валидация `to[]` — каждый элемент матчится по id или label во всех каналах.
 *  Возвращает список неизвестных элементов (пустой → всё ок). */
export function unknownToEntries(deps: ToolsDeps, to: Array<string | number>): string[] {
  const recips = allRecipients(deps);
  const unknown: string[] = [];
  for (const entry of to) {
    const s = String(entry);
    const found = recips.some((r) => String(r.id) === s || r.label === s);
    if (!found) unknown.push(s);
  }
  return unknown;
}

/** isError-подсказка со списком доступных recipients из конфига (спека task-27 §3). */
function toUnknownError(tool: string, unknown: string[], deps: ToolsDeps): ToolTextResult {
  const recips = allRecipients(deps);
  const available = recips.length > 0
    ? recips.map((r) => `${r.channel}/${r.label ?? r.id}=${r.id}`).join('; ')
    : '(recipients не настроены ни в одном канале — используй legacy chatId/peerId без `to`)';
  return failResult(
    `${tool}: to — неизвестный получатель(ли) "${unknown.join('", "')}". Доступные recipients: ${available}.`,
  );
}

/**
 * Send one message to one channel (one recipient). Per-(channel,recipient) chain head decides
 * whether the opening header is prepended. Does NOT write history — caller does that.
 */
export async function publishToChannel(deps: ToolsDeps, opts: PublishOptions): Promise<PublishOutcome> {
  const adapter = deps.adapters.get(opts.channel);
  if (!adapter) return { channel: opts.channel, body: opts.text, error: `канал "${opts.channel}" не настроен или отключён` };

  const head = deps.chain.current(opts.sessionKey, opts.channel, opts.recipient);
  const firstOfChain = head === undefined;
  let body = opts.text;
  if ((opts.header ?? true) && firstOfChain) {
    const task = opts.task?.trim();
    if (task) body = `[${opts.sessionKey} | ${task}]\n${opts.text}`;
  }

  const envelope = {
    text: body,
    sessionKey: opts.sessionKey,
    ...(opts.shortId ? { shortId: opts.shortId } : {}),
    ...(opts.askId !== undefined ? { askId: opts.askId } : {}),
    ...(opts.buttons && opts.buttons.length > 0 ? { buttons: opts.buttons } : {}),
    ...(opts.asFile !== undefined ? { asFile: opts.asFile } : {}),
    // Task-32: вложения адаптер досылает после text-пути (каждое — отдельным сообщением цепочки).
    ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
    // Task-27: recipient прокидывается адаптеру (per-call override адреса); undefined → legacy.
    ...(opts.recipient !== undefined ? { recipient: opts.recipient } : {}),
  };
  try {
    const res = await adapter.send(envelope);
    return {
      channel: opts.channel,
      ...(opts.recipient !== undefined ? { recipient: opts.recipient } : {}),
      msgId: res.msgId,
      body,
      ...(res.mediaMsgIds && res.mediaMsgIds.length > 0 ? { mediaMsgIds: res.mediaMsgIds } : {}),
      ...(res.attachmentFailures && res.attachmentFailures.length > 0 ? { attachmentFailures: res.attachmentFailures } : {}),
    };
  } catch (err) {
    return { channel: opts.channel, ...(opts.recipient !== undefined ? { recipient: opts.recipient } : {}), body, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface FanOutResult {
  /** channel → msgId ПОСЛЕДНЕГО успешного получателя канала (single-recipient — как прежде). */
  messageIds: Record<string, string | number>;
  failures: string[];
  entries: HistoryEntry[];
  /** Task-27: все успешные публикации по получателям (msgId ↔ recipientId). */
  publications: Array<{ channel: string; recipient?: string | number; label?: string; msgId: string | number }>;
  /** Task-32: успешно отправленные медиа-сообщения (для deliveredTo kind:'media'). */
  mediaDeliveries: Array<{ channel: string; recipient?: string | number; msgId: string | number }>;
}

/** Fan-out over channels × recipients; collects per-publication outcomes + history entries. */
export async function publishFanOut(
  deps: ToolsDeps,
  base: Omit<PublishOptions, 'channel' | 'recipient'> & {
    channels?: string[];
    conversationId?: string;
    /** Task-27: сужение набора получателей (id или label); уже провалидировано хендлером. */
    to?: Array<string | number>;
  },
): Promise<FanOutResult> {
  const now = deps.now?.() ?? Date.now();
  const messageIds: Record<string, string | number> = {};
  const failures: string[] = [];
  const entries: HistoryEntry[] = [];
  const publications: FanOutResult['publications'] = [];
  const mediaDeliveries: FanOutResult['mediaDeliveries'] = [];

  // Task-29 R21: выбор целей — общий хелпер с fanOutHasTargets (planFanOut).
  for (const { channel, targets } of planFanOut(deps, base.channels, base.to)) {
    for (const target of targets) {
      const outcome = await publishToChannel(deps, {
        ...base,
        channel,
        ...(target !== undefined ? { recipient: target.id } : {}),
      });
      const tag = target !== undefined ? `${channel}/${target.label ?? target.id}` : channel;
      // Task-32: per-attachment отказы канала — в failures[] (текст при этом мог уйти).
      for (const af of outcome.attachmentFailures ?? []) {
        failures.push(`${tag}: attachment ${af}`);
      }
      if (outcome.error !== undefined || outcome.msgId === undefined) {
        // R24#6a:attachments-only all-fail — msgId undefined, но per-attachment отказы УЖЕ
        // выше; косметический дубль «неизвестная ошибка» не добавляем.
        const perAttFailures = (outcome.attachmentFailures?.length ?? 0) > 0;
        if (outcome.error !== undefined || !perAttFailures) {
          failures.push(`${tag}: ${outcome.error ?? 'неизвестная ошибка'}`);
        }
        continue;
      }
      for (const m of outcome.mediaMsgIds ?? []) {
        mediaDeliveries.push({ channel, ...(target !== undefined ? { recipient: target.id } : {}), msgId: m });
      }
      messageIds[channel] = outcome.msgId;
      publications.push({
        channel,
        ...(target !== undefined ? { recipient: target.id, label: target.label } : {}),
        msgId: outcome.msgId,
      });
      // R24#3: blank body (attachments-only — text-путь пропущен адаптером) — text-записи
      // в history НЕ пишем; медиа-доставки идут через mediaDeliveries/deliveredTo kind:'media'.
      if ((outcome.body ?? '').trim() === '') continue;
      entries.push({
        ts: now,
        channel,
        from: 'agent',
        text: outcome.body,
        ...(base.buttons && base.buttons.length > 0 ? { buttons: base.buttons } : {}),
        msgIds: [outcome.msgId],
        ...(target !== undefined ? { recipient: target.id } : {}),
      });
    }
  }
  return { messageIds, failures, entries, publications, mediaDeliveries };
}

// ------------------------------------------------------- task-32: attachments

/** Схема входного вложения tg_send/tg_ask (совпадает с OutboundAttachment + zod в server.ts). */
export interface AttachmentArg {
  path: string;
  caption?: string;
  asImage?: boolean;
}

/** R24#6: кап числа attachments[] на один вызов инструмента (сверх — failures, вложения пропускаются). */
export const MEDIA_ATTACHMENTS_MAX_ITEMS = 10;
/** R24#6: суммарный байтовый бюджет attachments[] на один вызов (стат-размеры файлов; сверх — failures). */
export const MEDIA_ATTACHMENTS_MAX_BYTES = 200 * 1024 * 1024;

/**
 * Task-32: валидация путей вложений ДО публикации — resolve от cwd демона, существование
 * и читаемость. Невалидные → failures[] (текст и валидные附件 отправляются — решение спеки).
 * Возвращает { valid, failures }.
 */
export function validateAttachments(tool: string, attachments: AttachmentArg[] | undefined): {
  valid: OutboundAttachment[];
  failures: string[];
} {
  const valid: OutboundAttachment[] = [];
  const failures: string[] = [];
  if (!Array.isArray(attachments)) return { valid, failures };
  // R24#6: кап числа вложений — превышение пропускает ВСЕ attachments вызова (текст уходит как обычно).
  if (attachments.length > MEDIA_ATTACHMENTS_MAX_ITEMS) {
    failures.push(
      `${tool}: attachments[] — ${attachments.length} шт. (лимит ${MEDIA_ATTACHMENTS_MAX_ITEMS}) — вложения пропущены`,
    );
    return { valid, failures };
  }
  let totalBytes = 0;
  for (const att of attachments) {
    const rawPath = typeof att?.path === 'string' ? att.path.trim() : '';
    if (rawPath === '') {
      failures.push(`${tool}: attachment без пути (path пуст)`);
      continue;
    }
    const abs = resolvePath(rawPath); // относительный — от cwd демона
    try {
      const st = statSync(abs);
      if (!st.isFile()) throw new Error('не файл');
      accessSync(abs, constants.R_OK);
      totalBytes += st.size;
      valid.push({ path: abs, ...(att.caption !== undefined ? { caption: att.caption } : {}), ...(att.asImage !== undefined ? { asImage: att.asImage } : {}) });
    } catch {
      failures.push(`${tool}: attachment ${att.path} — файл не найден или не читается`);
    }
  }
  // R24#6: суммарный байтовый бюджет вызова — превышение пропускает ВСЕ attachments (failures видны агенту).
  if (totalBytes > MEDIA_ATTACHMENTS_MAX_BYTES) {
    failures.push(
      `${tool}: суммарный размер attachments (${totalBytes} байт) превышает бюджет ${MEDIA_ATTACHMENTS_MAX_BYTES} — вложения пропущены`,
    );
    valid.length = 0;
  }
  return { valid, failures };
}

/** Task-32: deliveredTo-записи медиа-доставок (kind:'media') после text-записей. */
function mediaDeliveredToEntries(
  mediaDeliveries: FanOutResult['mediaDeliveries'],
): Array<{ channel: string; recipient?: string | number; msgId: string | number; kind: 'media' }> {
  return mediaDeliveries.map((d) => ({
    channel: d.channel,
    ...(d.recipient !== undefined ? { recipient: d.recipient } : {}),
    msgId: d.msgId,
    kind: 'media' as const,
  }));
}

/** Persist history entries under <slug>/<conversationId>.jsonl. */
export function writeHistoryEntries(deps: ToolsDeps, slug: string, conversationId: string, entries: HistoryEntry[]): void {
  for (const e of entries) deps.history.write(slug, conversationId, e);
}

// ---------------------------------------------------------------- tg_send

export interface TgSendArgs {
  text: string;
  session_to?: string;
  task?: string;
  channels?: string[];
  as_file?: boolean;
  /** Task-27: сужение набора получателей (id или label во всех каналах). Default — все. */
  to?: Array<string | number>;
  /** Task-32: вложения (локальные файлы) — каждое отдельным сообщением цепочки в каналах. */
  attachments?: AttachmentArg[];
}

export async function handleTgSend(deps: ToolsDeps, args: TgSendArgs): Promise<ToolTextResult> {
  const sessionKey = args.session_to?.trim() || DEFAULT_SESSION_KEY;
  // Task-32: пустой текст допустим при непустом attachments[]; валидация путей — ДО публикации.
  const hasText = Boolean(args.text && args.text.trim() !== '');
  const attCheck = validateAttachments('tg_send', args.attachments);
  if (!hasText && attCheck.valid.length === 0) {
    if (attCheck.failures.length > 0) {
      return failResult(`tg_send не доставлено: ${attCheck.failures.join('; ')}`);
    }
    return failResult('tg_send: text обязателен и непустой (или передайте attachments[]).');
  }
  if (args.to !== undefined) {
    if (args.to.length === 0) return failResult('tg_send: to — пустой массив (для «все получатели» omit-ни `to`).');
    const unknown = unknownToEntries(deps, args.to);
    if (unknown.length > 0) return toUnknownError('tg_send', unknown, deps);
  }

  // Task-28 #1: fan-out без единой цели (to/channels сузили набор до нуля) — явный отказ,
  // а не okJson с пустым deliveredTo.
  if (!fanOutHasTargets(deps, args.channels, args.to)) {
    return failResult('tg_send не доставлено: recipient(s) недоступны (to/channels сузили набор получателей до нуля).');
  }

  const reg = deps.sessions.register(sessionKey, args.task, deps.now?.() ?? Date.now());
  if (!reg.ok) return failResult(reg.error ?? 'Отсутствует описание задачи.');
  const record = reg.record!;

  const slug = taskSlug(record.task ?? '');
  const conversationId = synthId(deps, 'send');
  const { messageIds, failures: fanOutFailures, entries, mediaDeliveries } = await publishFanOut(deps, {
    sessionKey,
    task: record.task,
    shortId: record.shortId,
    text: args.text,
    asFile: args.as_file,
    channels: args.channels,
    ...(args.to !== undefined ? { to: args.to } : {}),
    // R24#3: blank text + attachments → header:false, чтобы body остался '' и адаптеры
    // пропустили text-путь целиком (без спама «[sess | task]»-сообщения без тела).
    header: hasText,
    // Task-32: только валидные вложения (битые — уже в attCheck.failures).
    ...(attCheck.valid.length > 0 ? { attachments: attCheck.valid } : {}),
  });
  if (entries.length > 0) writeHistoryEntries(deps, slug, conversationId, entries);

  // Task-32: failures = пре-валидация путей + per-attachment/канал отказы fan-out.
  const failures = [...attCheck.failures, ...fanOutFailures];
  const result: Record<string, unknown> = {
    messageIds,
    // Task-27: маппинг доставленных msgId на получателей (id/label); при одном legacy-
    // получателе на канал дублирует messageIds. Task-32: медиа-доставки — kind:'media'.
    deliveredTo: [
      ...entries.map((e) => ({
        channel: e.channel,
        ...(e.recipient !== undefined ? { recipient: e.recipient } : {}),
        msgId: e.msgIds?.[0],
      })),
      ...mediaDeliveredToEntries(mediaDeliveries),
    ],
    history: entries,
    shortId: record.shortId,
    conversationId,
    ...(failures.length ? { failures } : {}),
  };
  if (messageIds && Object.keys(messageIds).length === 0 && failures.length > 0) {
    return failResult(`tg_send не доставлено: ${failures.join('; ')}`);
  }
  return okJson(result);
}

// ---------------------------------------------------------------- tg_ask

export interface TgAskArgs {
  text: string;
  session_to: string;
  task?: string;
  buttons?: Button[];
  timeout_s?: number;
  channels?: string[];
  /** Task-27: сужение набора получателей (id или label во всех каналах). Default — все. */
  to?: Array<string | number>;
  /** Task-32: вложения (локальные файлы) — каждое отдельным сообщением цепочки в каналах. */
  attachments?: AttachmentArg[];
}

export async function handleTgAsk(deps: ToolsDeps, args: TgAskArgs): Promise<ToolTextResult> {
  const sessionKey = args.session_to?.trim() || DEFAULT_SESSION_KEY;
  // Task-32: пустой текст допустим при непустом attachments[]; валидация путей — ДО публикации.
  const hasText = Boolean(args.text && args.text.trim() !== '');
  const attCheck = validateAttachments('tg_ask', args.attachments);
  if (!hasText && attCheck.valid.length === 0) {
    if (attCheck.failures.length > 0) {
      return failResult(`tg_ask не доставлено: ${attCheck.failures.join('; ')}`);
    }
    return failResult('tg_ask: text обязателен и непустой (или передайте attachments[]).');
  }
  if (args.timeout_s !== undefined && (!Number.isFinite(args.timeout_s) || args.timeout_s <= 0)) {
    return failResult('tg_ask: timeout_s должен быть положительным числом секунд.');
  }
  if (args.to !== undefined) {
    if (args.to.length === 0) return failResult('tg_ask: to — пустой массив (для «все получатели» omit-ни `to`).');
    const unknown = unknownToEntries(deps, args.to);
    if (unknown.length > 0) return toUnknownError('tg_ask', unknown, deps);
  }

  // Task-28 #1: нулевая публикация → ask НЕ создаём (иначе он висит pending до timeout,
  // reply некому матчить); fail-result как в полном отказе fan-out.
  if (!fanOutHasTargets(deps, args.channels, args.to)) {
    return failResult('tg_ask не доставлено: recipient(s) недоступны (to/channels сузили набор получателей до нуля).');
  }

  const reg = deps.sessions.register(sessionKey, args.task, deps.now?.() ?? Date.now());
  if (!reg.ok) return failResult(reg.error ?? 'Отсутствует описание задачи.');
  const record = reg.record!;

  const now = deps.now?.() ?? Date.now();
  // Task-21 #1: кнопки аска'а персистятся в Ask Registry — по label'у матчится ответ VK
  // (text-кнопка приходит как message_new с text=label, payload'а нет — см. task-21).
  // R16#4: храним УЖЕ обрезанные до KEYBOARD_LABEL_MAX labels — клавиатура VK отправляет
  // обрезанную форму, поэтому label-матч в daemon сравнивает текст клика с обрезанным label.
  const buttons = args.buttons?.map((b) => ({ label: truncateLabel(String(b.label ?? '')), data: b.data }));
  const ask = deps.asks.create(sessionKey, {
    ...(args.timeout_s !== undefined ? { timeoutAt: now + args.timeout_s * 1000 } : {}),
    ...(buttons && buttons.length > 0 ? { buttons } : {}),
    now,
  });

  // Кнопки кодируются адаптером (a:<askId>:<data>) — здесь только передаём через envelope.

  const slug = taskSlug(record.task ?? '');
  const { messageIds, failures: fanOutFailures, entries, publications, mediaDeliveries } = await publishFanOut(deps, {
    sessionKey,
    task: record.task,
    shortId: record.shortId,
    text: args.text,
    buttons,
    askId: ask.askId,
    channels: args.channels,
    ...(args.to !== undefined ? { to: args.to } : {}),
    // R24#3: см. handleTgSend — blank text + attachments пропускает text-путь без header.
    header: hasText,
    // Task-32: только валидные вложения (битые — уже в attCheck.failures).
    ...(attCheck.valid.length > 0 ? { attachments: attCheck.valid } : {}),
  });
  // Task-32: failures = пре-валидация путей + per-attachment/канал отказы fan-out.
  const failures = [...attCheck.failures, ...fanOutFailures];
  // Task-27: каждая публикация фиксируется по получателю — reply на ЛЮБОЕ сообщение fan-out'
  // матчится через findByMsgId; channelMsgIds канала = msgId последнего получателя.
  // Task-32: медиа-сообщения в recordPublication НЕ попадают — ask закрывается ответом на
  // текстовое сообщение ветки (медиа — подписи без кнопки/ask-привязки).
  for (const pub of publications) {
    deps.asks.recordPublication(ask.askId, { channel: pub.channel, recipient: pub.recipient, msgId: pub.msgId });
  }
  if (entries.length > 0) writeHistoryEntries(deps, slug, ask.askId, entries);

  const result: Record<string, unknown> = {
    messageIds,
    askId: ask.askId,
    timeout_s: args.timeout_s ?? null,
    hint: 'можно остановиться',
    shortId: record.shortId,
    // Task-27: маппинг доставленных msgId на получателей (см. handleTgSend); Task-32 — kind:'media'.
    deliveredTo: [
      ...entries.map((e) => ({
        channel: e.channel,
        ...(e.recipient !== undefined ? { recipient: e.recipient } : {}),
        msgId: e.msgIds?.[0],
      })),
      ...mediaDeliveredToEntries(mediaDeliveries),
    ],
    ...(failures.length ? { failures } : {}),
  };
  if (Object.keys(messageIds).length === 0 && failures.length > 0) {
    // R8#3: полный отказ fan-out — ask не должен висеть pending навсегда (нечего ждать в каналах).
    // R9#3: state-change pending → timeout фиксируется в History с timestamp (видно в tg_history/status «когда истёк»).
    const ts = deps.now?.() ?? Date.now();
    try {
      deps.asks.timeout(ask.askId, ts);
    } catch {
      // уже не pending — не критично
    }
    try {
      deps.history.write(slug, ask.askId, {
        ts,
        channel: 'system',
        from: 'system',
        text: `⏱ ask ${ask.askId}: pending → timeout (${failures.join('; ')})`,
      });
    } catch {
      // запись истории не должна ломать ответ об отказе
    }
    return failResult(`tg_ask не доставлено: ${failures.join('; ')}`);
  }
  return okJson(result);
}

// --------------------------------------------------------------- tg_check

export interface TgCheckArgs {
  session_to?: string;
}

/** Task-33: media-строки входящей записи — `📎 <kind> → <localPath> — <caption>`.
 *  Агент читает файл с ФС сам; структурное поле `media` остаётся в записи как есть. */
function renderMediaSuffix(entry: HistoryEntry): string {
  if (!entry.media?.length) return '';
  const lines = entry.media.map(
    (m) => `📎 ${m.kind}${m.localPath !== undefined ? ` → ${m.localPath}` : ''}${m.caption !== undefined ? ` — ${m.caption}` : ''}`,
  );
  return lines.join('\n');
}

export async function handleTgCheck(deps: ToolsDeps, args: TgCheckArgs): Promise<ToolTextResult> {
  const sessionKey = args.session_to?.trim() || DEFAULT_SESSION_KEY;
  const now = deps.now?.() ?? Date.now();
  const record = deps.sessions.get(sessionKey);
  const tracker = new LastCheckTracker(deps.stateDir);
  const lastCheckAt = tracker.get(sessionKey);

  let entries: HistoryEntry[] = [];
  if (record?.task) {
    const slug = taskSlug(record.task);
    entries = deps.history
      .readSession(slug)
      .filter((e) => e.ts > lastCheckAt && (e.from === 'user' || e.from === 'system'));
  }
  // Task-33: показываем media-строки (kind + localPath + caption) в inbox-записях —
  // только в 렌дере tg_check, история на ФС остаётся структурной.
  entries = entries.map((e) => {
    const suffix = renderMediaSuffix(e);
    return suffix === '' ? e : { ...e, text: e.text !== '' && e.text !== undefined ? `${e.text}\n${suffix}` : suffix };
  });
  // помечаем прочитанным даже при пустом inbox — иначе повторный опрос перечитывает всё
  tracker.set(sessionKey, now);

  const result = okJson({
    session_to: sessionKey,
    inbox: entries,
    count: entries.length,
    ...(record ? {} : { note: 'сессия не зарегистрирована (нет task) — пустой inbox' }),
  });
  // Task-38: ack-first — при непустом inbox хвостовая инструкция отдельным text-блоком
  // после payload (JSON в content[0] остаётся парсибелым). Только tg_check: inbox = живые входящие.
  if (entries.length > 0) {
    result.content.push({ type: 'text', text: ACK_FIRST_INBOX_HINT });
  }
  return result;
}

/** Task-38: ack-first инструкция-хвост tg_check при непустом inbox (агент сначала отвечает пользователю). */
export const ACK_FIRST_INBOX_HINT =
  '⚡ Перед обработкой: сначала ответь пользователю через tg_send (1–2 строки: принял, что делаешь; долгая работа — скажи, когда будет результат), затем приступай.';

// ------------------------------------------------------------- tg_history

export interface TgHistoryArgs {
  ask_id?: string;
  session_to?: string;
  format?: 'json' | 'md';
}

export async function handleTgHistory(deps: ToolsDeps, args: TgHistoryArgs): Promise<ToolTextResult> {
  const askId = args.ask_id?.trim();
  if (askId) {
    let askSessionTo: string;
    try {
      askSessionTo = deps.asks.get(askId).sessionTo;
    } catch {
      return failResult(`tg_history: ask "${askId}" не найден.`);
    }
    const record = deps.sessions.get(askSessionTo);
    const slug = taskSlug(record?.task ?? '');
    const entries = deps.history.readAsk(slug, askId);
    return renderHistory(args.format, entries, `ask ${askId}`);
  }

  const sessionKey = args.session_to?.trim() || DEFAULT_SESSION_KEY;
  const record = deps.sessions.get(sessionKey);
  if (!record) return failResult(`tg_history: сессия "${sessionKey}" не зарегистрирована — передай ask_id или session_to с уже отправленной задачей.`);
  const slug = taskSlug(record.task ?? '');
  const entries = deps.history.readSession(slug);
  return renderHistory(args.format, entries, `session ${sessionKey}`);
}

function renderHistory(format: 'json' | 'md' | undefined, entries: HistoryEntry[], title: string): ToolTextResult {
  if (format === 'md') {
    return { content: [{ type: 'text', text: HistoryStore.renderMarkdown(entries, title) }] };
  }
  return okJson({ count: entries.length, entries });
}

// ------------------------------------------------------------- tg_status

export async function handleTgStatus(deps: ToolsDeps): Promise<ToolTextResult> {
  // TODO(R8#8/liveness F4): лёгкая проверка живости каналов (adapter.ping()/getMe-like,
  // таймаут 2с, кеш 60с как wake probe) — отложена до F4; без нового метода адаптера
  // tg_status ограничивается конфигурационной доступностью. См. DESIGN «Открытые вопросы».
  const channels: Record<string, unknown> = {};
  for (const [name, chConfig] of Object.entries(deps.config.channels)) {
    const adapter = deps.adapters.get(name);
    const enabled = chConfig?.enabled === true && adapter !== undefined;
    // Task-27: получатели канала (нормализованные recipients, включая legacy-wrap).
    // Task-28 #7: печатаем только для enabled-каналов и только валидные recipient id
    // (disabled-канал / плейсхолдер id=0 не засоряют status).
    const rawRecips = Array.isArray(chConfig?.recipients) ? chConfig!.recipients : [];
    const recips = enabled ? rawRecips.filter((r) => isValidRecipientId(r?.id)) : [];
    channels[name] = {
      enabled,
      ...(enabled && adapter ? { capabilities: adapter.capabilities(), textLimit: adapter.capabilities().textLimit } : {}),
      ...(recips.length > 0 ? { recipients: recips } : {}),
      ...(chConfig?.enabled && !adapter ? { note: 'канал включён, но адаптер недоступен (нет токена/конфигурации)' } : {}),
    };
  }
  // Task-27: кандидаты registration-allowlist (bootstrap captureIds) — если режим включён.
  const captureEnabled = Object.values(deps.config.channels).some((c) => c?.captureIds === true);
  const candidates = captureEnabled ? deps.candidates?.all() ?? [] : undefined;

  const pendingAsks = Object.values(deps.asks.all()).filter((a) => a.state === 'pending');
  const overdue = deps.asks.overduePending(deps.now?.() ?? Date.now());
  const agents = Object.entries(deps.sessions.all()).map(([id, rec]) => ({
    sessionId: id,
    task: rec.task ?? null,
    shortId: rec.shortId,
    lastActiveAt: rec.lastActiveAt,
  }));

  const intercomAvailable = await deps.wake.intercomAvailable();
  const result: Record<string, unknown> = {
    channels,
    ...(candidates !== undefined ? { candidates } : {}),
    asks: {
      pending: pendingAsks.map((a) => ({ askId: a.askId, sessionTo: a.sessionTo, createdAt: a.createdAt, timeoutAt: a.timeoutAt ?? null })),
      overdue: overdue.map((a) => ({ askId: a.askId, sessionTo: a.sessionTo, timeoutAt: a.timeoutAt ?? null })),
    },
    agents,
    wake: {
      default: deps.wake.default,
      piIntercomAvailable: intercomAvailable,
      ...(deps.wake.default === 'intercom' && !intercomAvailable
        ? { warning: 'wake intercom недоступен, установите pi-intercom' }
        : {}),
    },
  };
  return okJson(result);
}

// ----------------------------------------------------------- re-exports

export { decodeCallbackData, encodeCallbackData };
