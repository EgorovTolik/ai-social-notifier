import { readFileSync, statSync } from 'node:fs';
import { basename, resolve as resolvePath } from 'node:path';
import type { ChannelAdapter, ChannelCapabilities, Inbound, InboundMedia, Outbound, OutboundAttachment, SendResult } from './types.js';
import { decodeCallbackData, encodeCallbackData } from './types.js';
import { captionChunks, formatCaption, planOutbound, safeCut } from '../core/outbox.js';
import { atomicWriteJson, loadJsonOrThrow, stateFile } from '../core/persist.js';
import { TgNotifierError } from '../core/errors.js';

/** Max callback_data size per Telegram Bot API (UTF-8 bytes). */
export const CALLBACK_DATA_MAX_BYTES = 64;

/** Task-30: max длина text в answerCallbackQuery (символы, не байты — Bot API limit 0-200). */
export const ANSWER_CALLBACK_TEXT_MAX_CHARS = 200;

/** Task-32: лимит размера файла sendDocument/sendPhoto (Bot API, байты). */
export const TG_MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Task-32: лимит длины caption в символах (Bot API). */
export const TG_CAPTION_MAX_CHARS = 1024;

/** Task-32: escaper имени файла для multipart Content-Disposition (тот же приём, что в VK R14#2). */
function sanitizeFileName(name: string): string {
  return basename(name).replace(/["\\\r\n]/g, '_');
}

const DEFAULT_BASE_URL = 'https://api.telegram.org';
const DEFAULT_TOKEN_ENV = 'TG_NOTIFIER_BOT_TOKEN';
const DEFAULT_API_BASE_ENV = 'TELEGRAM_API_BASE';
const DEFAULT_TEXT_LIMIT = 4096;
const DEFAULT_POLL_TIMEOUT_SEC = 30;
/** Task-36: дефолтный запас per-request таймаута getUpdates поверх poll timeout (мс): wait+10s. */
const DEFAULT_POLL_FETCH_MARGIN_MS = 10_000;
/** Task-36: дефолтный per-request таймаут коротких API-вызовов (send/getFile/…) — мс,
 *  чтобы зависший send не держал fan-out. */
const DEFAULT_API_TIMEOUT_MS = 30_000;

/** Транзиентные HTTP-статусы: ретрай с экспоненциальным backoff, как сетевые ошибки (R5#4).
 *  Прочие !ok (4xx кроме 429, 501/505…) — фатальная VALIDATION без ретрая. */
const TRANSIENT_HTTP_STATUSES = new Set([500, 502, 503, 504]);

export interface TelegramBackoffOptions {
  /** Initial network-retry delay in ms (doubles each attempt, capped). */
  baseMs?: number;
  capMs?: number;
  factor?: number;
  /** Max consecutive failed attempts before throwing. */
  maxRetries?: number;
}

export interface TelegramOptions {
  /** Bot token; defaults to env TG_NOTIFIER_BOT_TOKEN. */
  token?: string;
  /** API base; defaults to env TELEGRAM_API_BASE, else https://api.telegram.org. */
  baseUrl?: string;
  /** Target chat for send(); may be overridden by caller config (channel.chatId). */
  chatId?: string | number;
  /** Allowed inbound chats; empty/undefined → accept all. */
  allowedChats?: Array<string | number>;
  textLimit?: number;
  /** Env var name holding the proxy URL (e.g. TELEGRAM_PROXY). */
  proxyEnv?: string;
  /** State dir for getUpdates offset persistence. */
  stateDir?: string;
  /** Where planOutbound writes attachments in file-mode. */
  filesDir?: string;
  thresholdChars?: number;
  fileModeEnabled?: boolean;
  /** Long-poll timeout passed to getUpdates (seconds). */
  pollTimeoutSec?: number;
  /** Task-36: запас per-request таймаута long-poll fetch поверх poll timeout (мс). Default 10000. */
  pollFetchMarginMs?: number;
  /** Task-36: per-request таймаут коротких API-вызовов callApi/markRead (мс). Default 30000. */
  apiTimeoutMs?: number;
  backoff?: TelegramBackoffOptions;
  /** Chain head for reply_to_message: (sessionKey[, recipient]) → lastMsgId | undefined.
   *  Head comes from Core's ChainRegistry via callback — no circular dep. Task-27: recipient
   *  (envelope.recipient) прокидывается в тройной ключ цепочки. */
  chainHead?: (sessionKey: string, recipient?: string | number) => string | number | undefined;
  /** Called after every sent chunk so the registry head advances (bind ChannelRegistry.nextHead at call site). */
  setChainHead?: (sessionKey: string, msgId: string | number, recipient?: string | number) => void;
  /** Task-27 (captureIds): входящий от peer вне allowlist'а — хук вместо молчаливого drop
   *  (daemon пишет кандидата в candidates.json). Вызывается ДО отбрасывания апдейта. */
  onUnknownPeer?: (peerId: string | number, text?: string) => void;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  warn?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

/** Result of proxy resolution — exposed on the adapter for tests/observability. */
export interface ProxyResolution {
  url?: string;
  mode: 'direct' | 'proxy-agent' | 'proxy-undici-missing';
  dispatcher?: unknown;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * R10#3: безопасное представление proxy URL для логов — только host:port без userinfo.
 * При ошибке парса исходный URL НЕ печатаем (мог содержать пароль).
 * Exported for unit tests.
 */
export function redactProxyUrl(u?: string): string {
  if (!u) return '<unset>';
  try {
    const parsed = new URL(u);
    return parsed.host || '<parse-error>';
  } catch {
    return '<parse-error>';
  }
}

/**
 * Resolve channel proxy config (proxyEnv = env var NAME holding a URL).
 * - var unset/empty → direct.
 * - set → try undici ProxyAgent (dynamic import; undici is NOT a declared dependency —
 *   it ships with some deployments or can be installed by the operator).
 * - undici unavailable → direct connection + warn. TODO(prod-proxy): implement a manual
 *   HTTP CONNECT agent on node:http(s)/net, or declare `undici` as a real dependency.
 * Exported for unit tests.
 */
export async function resolveProxy(proxyEnv?: string, env: NodeJS.ProcessEnv = process.env): Promise<ProxyResolution> {
  if (!proxyEnv || proxyEnv.trim() === '') return { mode: 'direct' };
  const url = env[proxyEnv]?.trim();
  if (!url) return { mode: 'direct' };
  // Non-literal specifier keeps tsc from resolving 'undici' types (it is optional at runtime).
  const modName = 'undici';
  try {
    const undici = (await import(modName)) as { ProxyAgent?: new (opts: { uri: string }) => unknown };
    if (undici.ProxyAgent) return { url, mode: 'proxy-agent', dispatcher: new undici.ProxyAgent({ uri: url }) };
  } catch {
    // undici not installed → fall through to direct mode
  }
  return { url, mode: 'proxy-undici-missing' };
}

/** Task-33: минимальное описание медиа-полей Bot API (file_size best-effort, может отсутствовать). */
interface RawTgFile {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  width?: number;
  height?: number;
}

interface RawMessageUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: string | number };
    from?: { id: number; first_name?: string; username?: string };
    date?: number;
    text?: string;
    caption?: string;
    reply_to_message?: { message_id: number };
    // Task-33: входящие медиа (photo массив отсортирован по размеру — последний = самый большой)
    photo?: RawTgFile[];
    document?: RawTgFile & { file_name?: string; mime_type?: string };
    voice?: RawTgFile & { mime_type?: string; duration?: number };
    video?: RawTgFile & { mime_type?: string; duration?: number };
    animation?: RawTgFile & { file_name?: string; mime_type?: string };
    sticker?: RawTgFile;
    audio?: RawTgFile & { file_name?: string; mime_type?: string };
    // Task-37: детект форварда. Контент форварда уже в usual полях сообщения
    // (text/photo/document/…) — не трогаем; маркер идёт отдельным полем Inbound.
    forward_origin?: { type: string; date?: number; sender_user?: { user_id?: number }; [k: string]: unknown };
    forward_from?: { id: number; first_name?: string; username?: string };
    forward_sender_name?: string;
  };
  callback_query?: {
    id: string;
    from?: { id: number; first_name?: string; username?: string };
    message?: { message_id: number; chat: { id: string | number } };
    data?: string;
  };
}

interface TgApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

function byteLength(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

/** Truncate a JS string so its UTF-8 encoding is ≤ maxBytes (no lone surrogates). */
function truncateUtf8(s: string, maxBytes: number): string {
  if (byteLength(s) <= maxBytes) return s;
  let cut = Math.max(0, maxBytes);
  // walk back over partial multi-byte sequences by encoding prefixes
  while (cut > 0 && byteLength(s.slice(0, cut)) > maxBytes) cut -= 1;
  // не рвём суррогатные пары: висячий high-surrogate в хвосте тоже отрезаем
  const tail = s.charCodeAt(cut - 1);
  if (tail >= 0xd800 && tail <= 0xdbff && cut < s.length) cut -= 1;
  return s.slice(0, cut);
}

/** shortId fallback derived from sessionKey (3–4 base36 chars) when the envelope omits it. */
function shortIdFromKey(sessionKey: string): string {
  let h = 5381;
  for (let i = 0; i < sessionKey.length; i++) h = ((h << 5) + h + sessionKey.charCodeAt(i)) >>> 0;
  return h.toString(36).slice(0, 4).padEnd(3, 'x');
}

export class TelegramAdapter implements ChannelAdapter {
  readonly name = 'telegram';

  private readonly token: string;
  private readonly baseUrl: string;
  private readonly chatId?: string | number;
  private readonly allowedChats: Array<string | number>;
  private readonly textLimit: number;
  private readonly proxyEnv?: string;
  private readonly stateDir?: string;
  private readonly filesDir?: string;
  private readonly thresholdChars?: number;
  private readonly fileModeEnabled?: boolean;
  private readonly pollTimeoutSec: number;
  /** Task-36: per-request таймауты (live-инцидент 23-12: зависшие fetch блокируют лупы/фан-аут). */
  private readonly pollFetchMarginMs: number;
  private readonly apiTimeoutMs: number;
  private readonly backoffMs: number;
  private readonly backoffCapMs: number;
  private readonly backoffFactor: number;
  private readonly maxRetries: number;
  private readonly chainHead?: (sessionKey: string, recipient?: string | number) => string | number | undefined;
  private readonly setChainHead?: (sessionKey: string, msgId: string | number, recipient?: string | number) => void;
  private readonly onUnknownPeer?: (peerId: string | number, text?: string) => void;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly warn: (line: string) => void;
  private readonly env: NodeJS.ProcessEnv;
  /** Resolved transport proxy state (tests inspect this). */
  proxy: ProxyResolution = { mode: 'direct' };
  /** Ленивый резолв транспорта: ensureTransport() до send()/updates() (R5#3). */
  private transportInitialized = false;
  /** R8#6: abort in-flight long-poll при graceful shutdown. */
  private readonly pollStop = new AbortController();

  constructor(opts: TelegramOptions) {
    const env = opts.env ?? process.env;
    this.env = env;
    this.token = opts.token?.trim() || env[DEFAULT_TOKEN_ENV]?.trim() || '';
    if (this.token === '') {
      throw new TgNotifierError('VALIDATION', `telegram: bot token не задан (opts.token или env ${DEFAULT_TOKEN_ENV}).`);
    }
    this.baseUrl = (opts.baseUrl?.trim() || env[DEFAULT_API_BASE_ENV]?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.chatId = opts.chatId;
    this.allowedChats = opts.allowedChats ?? [];
    this.textLimit = opts.textLimit ?? DEFAULT_TEXT_LIMIT;
    this.proxyEnv = opts.proxyEnv;
    this.stateDir = opts.stateDir;
    this.filesDir = opts.filesDir;
    this.thresholdChars = opts.thresholdChars;
    this.fileModeEnabled = opts.fileModeEnabled;
    this.pollTimeoutSec = opts.pollTimeoutSec ?? DEFAULT_POLL_TIMEOUT_SEC;
    this.pollFetchMarginMs = opts.pollFetchMarginMs ?? DEFAULT_POLL_FETCH_MARGIN_MS;
    this.apiTimeoutMs = opts.apiTimeoutMs ?? DEFAULT_API_TIMEOUT_MS;
    this.backoffMs = opts.backoff?.baseMs ?? 500;
    this.backoffCapMs = opts.backoff?.capMs ?? 8000;
    this.backoffFactor = opts.backoff?.factor ?? 2;
    this.maxRetries = opts.backoff?.maxRetries ?? 10;
    this.chainHead = opts.chainHead;
    this.setChainHead = opts.setChainHead;
    this.onUnknownPeer = opts.onUnknownPeer;
    this.sleepFn = opts.sleep ?? defaultSleep;
    this.log = opts.log ?? ((l) => console.log(`[telegram] ${l}`));
    this.warn = opts.warn ?? ((l) => console.warn(`[telegram] ${l}`));
  }

  /**
   * Resolve proxy transport once (idempotent). В продакшене вызывается ЛЕНИВО из
   * send()/updates() через ensureTransport() — сценарий «забыли init → прямой
   * коннект» исключён (R5#3). Явный вызов оставлен для тестов/переопределения.
   */
  async initTransport(): Promise<ProxyResolution> {
    const res = await resolveProxy(this.proxyEnv, this.env);
    this.proxy = res;
    this.transportInitialized = true;
    if (res.mode === 'proxy-undici-missing') {
      this.warn(
        `proxy ${this.proxyEnv}=${redactProxyUrl(res.url)} задан, но модуль undici недоступен — прямой коннект. ` +
          'TODO(prod-proxy): установить undici или реализовать CONNECT-агент.',
      );
    } else if (res.mode === 'proxy-agent') {
      this.log(`proxy ${this.proxyEnv}: ProxyAgent(${redactProxyUrl(res.url)})`);
    }
    return this.proxy;
  }

  /** Ленивый резолв: если транспорт ещё не создан — создать (resolveProxy) перед работой. */
  private async ensureTransport(): Promise<void> {
    if (!this.transportInitialized) await this.initTransport();
  }

  /** R8#6: прервать in-flight getUpdates long-poll (shutdown). */
  stop(): void {
    this.pollStop.abort();
  }

  /**
   * Task-26: read-receipt ack на канале-источнике после успешной доставки агенту —
   * `sendChatAction(chat_id, action='typing')` («печатает…» в чате; работает для личных
   * чатов и групп). Специально БЕЗ ретрай-цикла callApi: ack fire-and-forget, ошибка
   * propagate'ится одному вызывающему (daemon → warn, маршрутизацию не ломает).
   */
  async markRead(chatId: string | number): Promise<void> {
    await this.ensureTransport(); // R5#3: прокси-транспорт резолвится лениво
    const url = `${this.baseUrl}/bot${this.token}/sendChatAction`;
    // Task-36: per-request таймаут короткого API-вызова (typing-ack — fire-and-forget).
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, action: 'typing' }),
      signal: AbortSignal.timeout(this.apiTimeoutMs),
      ...(this.dispatcherInit() as object),
    });
    const parsed = (await res.json().catch(() => null)) as TgApiResponse<boolean> | null;
    if (!res.ok || parsed === null || !parsed.ok) {
      throw new TgNotifierError(
        'VALIDATION',
        `telegram sendChatAction → HTTP ${res.status}: ${parsed?.description ?? res.statusText}`,
      );
    }
  }

  /**
   * Task-30: тех. ack на inline-callback — гасит клиентский спиннер «в обработке».
   * text обрезается до 200 символов; parse_mode НЕ передаётся (plain-text по спецификации).
   * Ошибки propagate'ятся вызывающему (daemon → warn, маршрутизацию не блокирует).
   */
  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await this.ensureTransport(); // R5#3: прокси-транспорт резолвится лениво
    const body: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (text !== undefined) body.text = text.slice(0, ANSWER_CALLBACK_TEXT_MAX_CHARS);
    await this.callApi<boolean>('answerCallbackQuery', body);
  }

  /**
   * Task-30: правка reply_markup сообщения. emptyKeyboard=true (default) → {inline_keyboard: []}
   * (кнопки исчезают после ответа). Ошибки (message deleted и т.п.) propagate'ятся вызывающему.
   */
  async editMessageReplyMarkup(chatId: string | number, messageId: string | number, emptyKeyboard = true): Promise<void> {
    await this.ensureTransport(); // R5#3: прокси-транспорт резолвится лениво
    await this.callApi<boolean>('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: emptyKeyboard ? { inline_keyboard: [] } : {},
    });
  }

  capabilities(): ChannelCapabilities {
    return {
      buttons: true,
      nativeReply: true,
      edit: false, // v1: no message editing
      reactions: false,
      textLimit: this.textLimit,
      fileUpload: true,
    };
  }

  // ---------------------------------------------------------------- send

  async send(envelope: Outbound): Promise<SendResult> {
    // Task-32: вложения都做 — пустой текст допустим, если есть attachments.
    const hasAttachments = Array.isArray(envelope.attachments) && envelope.attachments.length > 0;
    // R5#2: пустой текст (после trim) → VALIDATION, а не тихий {msgId: undefined} без запросов.
    if (envelope.text.trim() === '' && !hasAttachments) {
      throw new TgNotifierError('VALIDATION', 'telegram: пустой text (после trim) — send() требует непустой текст или attachments[].');
    }
    // Task-27: per-call recipient override (fan-out по recipients[]); default — legacy chatId.
    const target = envelope.recipient ?? this.chatId;
    if (target === undefined) {
      throw new TgNotifierError('VALIDATION', 'telegram: chatId не задан (opts.chatId / envelope.recipient / конфиг канала telegram).');
    }
    await this.ensureTransport(); // R5#3: прокси-транспорт резолвится лениво, до первого запроса
    const shortId = envelope.shortId ?? shortIdFromKey(envelope.sessionKey);
    const plan = planOutbound({
      text: envelope.text,
      shortId,
      limit: this.textLimit,
      thresholdChars: this.thresholdChars,
      fileModeEnabled: this.fileModeEnabled,
      asFile: envelope.asFile,
      askId: envelope.askId,
      filesDir: this.filesDir,
    });
    // R5#1: file-mode без filesDir — planOutbound файл не пишет (filePath=undefined),
    // lead обещал бы «во вложении» при отсутствии документа. Честнее throw (VK ведёт себя аналогично).
    if (plan.mode === 'file' && plan.filePath === undefined) {
      throw new TgNotifierError('VALIDATION', 'telegram: file-mode требует filesDir (opts.filesDir / конфиг канала telegram).');
    }

    let replyTo: string | number | undefined = this.chainHead?.(envelope.sessionKey, envelope.recipient);
    let lastMsgId: string | number | undefined;

    if (plan.mode === 'file') {
      // R6#3: порядок — сначала sendDocument, потом lead. Если документ упал, lead не
      // отправлен вовсе — нет «осиротевшего» lead без вложения. Детерминированнее,
      // чем follow-up «⚠️ не удалось приложить файл» после lead.
      // R7#2: guard `filePath !== undefined` удалён как unreachable — file-mode без filesDir
      // уже throw выше, значит здесь filePath гарантированно определён.
      // R7#3 (docs): если sendMessage (lead) упадёт после успешного документа — документ без
      // текста остаётся в чате; inherent-поведение, оба порядка (doc→lead и lead→doc) suffer.
      // R7#2: guard удалён — filePath гарантирован throw'ом выше (invariant); `!` для TS-narrowing.
      const buf = readFileSync(plan.filePath!);
      const form = new FormData();
      form.append('chat_id', String(target));
      form.append('caption', formatCaption(shortId));
      if (replyTo !== undefined) form.append('reply_to_message', String(replyTo));
      form.append('document', new Blob([new Uint8Array(buf)]), plan.fileName ?? 'report.txt');
      const doc = await this.callApi<{ message_id: number }>('sendDocument', form);
      lastMsgId = doc.message_id;
      this.setChainHead?.(envelope.sessionKey, doc.message_id, envelope.recipient);
      replyTo = doc.message_id;
      // … и lead-сообщение (уже обрезано planOutbound под effective limit) цепочкой на документ.
      const lead = await this.callApi<{ message_id: number }>('sendMessage', {
        chat_id: target,
        text: plan.leadText ?? plan.chunks[0] ?? '',
        ...(replyTo !== undefined ? { reply_to_message: replyTo } : {}),
      });
      lastMsgId = lead.message_id;
      this.setChainHead?.(envelope.sessionKey, lead.message_id, envelope.recipient);
      // Task-32: file-mode + attachments — вложения после lead, цепочкой на lead.
      // R24#2: reply_to для attachments = lead.message_id (НЕ document message_id — устаревший
      // replyTo из строки выше), и msgId результата = ТЕКстовый якорь (lead): file-mode всегда
      // имеет lead-text, медиа-якорь ask-матчинг ломал бы (контракт DESIGN «msgId результата»).
      if (hasAttachments) {
        const att = await this.sendAttachments(envelope.attachments!, target, lead.message_id, shortId, envelope.sessionKey, envelope.recipient);
        return {
          msgId: lead.message_id,
          ...(att.mediaMsgIds.length > 0 ? { mediaMsgIds: att.mediaMsgIds } : {}),
          ...(att.failures.length > 0 ? { attachmentFailures: att.failures } : {}),
        };
      }
      return { msgId: lead.message_id };
    }

    // Task-32: пробельный/пустой текст при наличии attachments — text-путь пропускаем.
    const hasTextBody = envelope.text.trim() !== '';
    const chunks = hasTextBody ? captionChunks(shortId, plan.chunks, this.textLimit) : [];
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const body: Record<string, unknown> = {
        chat_id: target,
        text: chunks[i],
        ...(replyTo !== undefined ? { reply_to_message: replyTo } : {}),
      };
      // Кнопки вешаем на последний чанк (итоговое сообщение ветки).
      if (isLast && envelope.buttons && envelope.buttons.length > 0) {
        body.reply_markup = { inline_keyboard: [this.buttonRow(envelope.askId ?? '0', envelope.buttons)] };
      }
      const res = await this.callApi<{ message_id: number }>('sendMessage', body);
      replyTo = res.message_id;
      lastMsgId = res.message_id;
      this.setChainHead?.(envelope.sessionKey, res.message_id, envelope.recipient);
    }
    // Task-32: attachments[] — каждое вложение отдельным сообщением chain'ом через
    // reply_to_message=lastMsgId после основного text-пути. Per-attachment ошибки не рвут
    // цепочку — уходят в attachmentFailures (failures[] на стороне tools).
    let attachmentResult: { lastMsgId?: string | number; mediaMsgIds: Array<string | number>; failures: string[] } | undefined;
    if (hasAttachments) {
      // R26#3: attachments-only (text-чанков не было) — lastMsgId undefined, а первое
      // вложение должно цепочиться на chain-head (seed replyTo), иначе медиа-пачка
      // «осиротевает» вне ветки.
      attachmentResult = await this.sendAttachments(envelope.attachments!, target, lastMsgId ?? replyTo, shortId, envelope.sessionKey, envelope.recipient);
    }
    // msgId результата: id ТЕКстового пути, если он был (якорь recordPublication/ask-матчинга
    // — reply на текстовое сообщение закрывает ask); без текста — последнее медиа-сообщение.
    const finalMsgId = lastMsgId ?? attachmentResult?.lastMsgId;
    if (finalMsgId === undefined && attachmentResult !== undefined && attachmentResult.mediaMsgIds.length === 0 && attachmentResult.failures.length > 0) {
      // всё упало — msgId нет; tools трактует undefined msgId как отказ канала.
      return { msgId: undefined as unknown as string | number, mediaMsgIds: [], attachmentFailures: attachmentResult.failures };
    }
    return {
      msgId: finalMsgId as string | number,
      ...(attachmentResult?.mediaMsgIds && attachmentResult.mediaMsgIds.length > 0 ? { mediaMsgIds: attachmentResult.mediaMsgIds } : {}),
      ...(attachmentResult?.failures && attachmentResult.failures.length > 0 ? { attachmentFailures: attachmentResult.failures } : {}),
    };
  }

  /**
   * Task-32: отправка attachments[] после основного text-пути. Каждое вложение — отдельное
   * сообщение (sendPhoto при asImage, иначе sendDocument) multipart'ом, chain'ом через
   * reply_to_message=replyTo. Ошибка одного вложения — failures[], остальные продолжают
   * цепочку от последнего успешного сообщения.
   */
  private async sendAttachments(
    attachments: OutboundAttachment[],
    target: string | number,
    replyTo: string | number | undefined,
    shortId: string,
    sessionKey: string,
    recipient: string | number | undefined,
  ): Promise<{ lastMsgId?: string | number; mediaMsgIds: Array<string | number>; failures: string[] }> {
    const mediaMsgIds: Array<string | number> = [];
    const failures: string[] = [];
    let last: string | number | undefined = replyTo;
    /** Последнее УСПЕШНО отправленное медиа-сообщение (не reply-таргет) — для возврата msgId. */
    let sentLast: string | number | undefined;
    for (const att of attachments) {
      // Резолв от cwd демона; существование/читаемость — ДО multipart (tools валидирует тоже).
      const absPath = resolvePath(att.path);
      let size = 0;
      try {
        const st = statSync(absPath);
        if (!st.isFile()) throw new Error('не файл');
        size = st.size;
      } catch {
        failures.push(`${att.path}: файл не найден или не читается`);
        continue;
      }
      if (size > TG_MAX_FILE_BYTES) {
        failures.push(`${att.path}: размер ${size} байт превышает лимит Bot API ${TG_MAX_FILE_BYTES}`);
        continue;
      }
      // caption: provided ?? #short; кап 1024 символов (Bot API) с truncate+warn.
      let caption = att.caption !== undefined && att.caption.trim() !== '' ? att.caption : formatCaption(shortId);
      if (caption.length > TG_CAPTION_MAX_CHARS) {
        this.warn(`caption вложения обрезан до ${TG_CAPTION_MAX_CHARS} символов (${att.path})`);
        // R24 minor (qwen4): surrogate-safe граница среза — safeCut не рвёт суррогатную пару.
        caption = caption.slice(0, safeCut(caption, TG_CAPTION_MAX_CHARS));
      }
      const method = att.asImage === true ? 'sendPhoto' : 'sendDocument';
      const fileField = att.asImage === true ? 'photo' : 'document';
      try {
        const buf = readFileSync(absPath);
        const form = new FormData();
        form.append('chat_id', String(target));
        form.append('caption', caption);
        if (last !== undefined) form.append('reply_to_message', String(last));
        form.append(fileField, new Blob([new Uint8Array(buf)]), sanitizeFileName(absPath));
        const res = await this.callApi<{ message_id: number }>(method, form);
        last = res.message_id;
        sentLast = res.message_id;
        mediaMsgIds.push(res.message_id);
        this.setChainHead?.(sessionKey, res.message_id, recipient);
      } catch (err) {
        failures.push(`${att.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { lastMsgId: sentLast, mediaMsgIds, failures };
  }

  private buttonRow(askId: string, buttons: Array<{ label: string; data: string }>): Array<Record<string, string>> {
    return buttons.map((b) => {
      const encodedFull = encodeCallbackData(askId, b.data);
      if (byteLength(encodedFull) <= CALLBACK_DATA_MAX_BYTES) {
        return { text: b.label, callback_data: encodedFull };
      }
      // R5#5: бюджет считаем ОТ ПОЛНОГО префикса — сам `a:<askId>:` может превысить 64 байта.
      // Сначала байт-безопасно режем askId (не рвём суррогаты), затем data в остаток бюджета.
      let id = askId;
      if (byteLength(`a:${id}:`) > CALLBACK_DATA_MAX_BYTES) {
        id = truncateUtf8(id, CALLBACK_DATA_MAX_BYTES - byteLength('a::'));
        if (id === '') {
          throw new TgNotifierError('VALIDATION', 'telegram: даже минимальный префикс кнопки не влезает в лимит callback_data.');
        }
      }
      const prefix = `a:${id}:`;
      const budget = Math.max(0, CALLBACK_DATA_MAX_BYTES - byteLength(prefix));
      const encoded = `${prefix}${truncateUtf8(b.data, budget)}`;
      this.warn(`callback_data обрезан до ${CALLBACK_DATA_MAX_BYTES} байт (ask=${askId}, исходная data ${b.data.length} симв.)`);
      return { text: b.label, callback_data: encoded };
    });
  }

  // ------------------------------------------------------------ updates

  private offsetFile(): string {
    return stateFile(this.stateDir ?? '.', 'tg-updates-offset.json');
  }

  private loadOffset(): number {
    if (this.stateDir === undefined) return 0;
    const data = loadJsonOrThrow<{ offset: number }>(this.offsetFile(), 'TG updates offset');
    return data?.offset ?? 0;
  }

  /**
   * One long-poll cycle with internal reconnect/backoff (VPN сценарий):
   * сетевые ошибки, 429 и транзиентные 5xx переживаются ЗДЕСЬ, поэтому offset
   * не теряется — ack (персист update_id+1) выполняет сам updates() после
   * успешного разбора/маппинга батча (окно at-most-once — см. DESIGN-заметку в updates()).
   * Цикл «poll → обработать → повторить» — на вызывающей стороне.
   */
  async updates(since?: string | number): Promise<Inbound[]> {
    await this.ensureTransport(); // R5#3: ленивый резолв прокси-транспорта
    let offset = this.loadOffset();
    if (since !== undefined) {
      const n = typeof since === 'number' ? since : Number(since);
      if (Number.isFinite(n)) offset = Math.max(offset, n);
    }

    const raw = await this.pollUpdates(offset);
    const inbound: Inbound[] = [];
    let maxUpdateId = offset - 1;
    for (const u of raw) {
      if (typeof u.update_id === 'number' && u.update_id > maxUpdateId) maxUpdateId = u.update_id;
      const mapped = this.mapUpdate(u);
      if (mapped === undefined) continue; // чужой чат / неизвестный тип — уже залогировано
      inbound.push(mapped);
    }

    // Offset ack: двигать только если батч успешно обработан (макс. update_id seen).
    // DESIGN (окно at-most-once, R5#6): ack делается ЗДЕСЬ — после маппинга батча, но
    // ДО передачи inbound вызывающему коду. Падение процесса между ack и фактической
    // обработкой апдейта вызывающим кодом ⇒ батч потерян (at-most-once, не at-least-once).
    // Персистентность/очередь обработки до ack — ответственность F5 (диспетчер);
    // поведение адаптера при этом не меняем — только документированное окно.
    if (maxUpdateId >= offset) {
      offset = maxUpdateId + 1;
      if (this.stateDir !== undefined) {
        atomicWriteJson(this.offsetFile(), { offset });
      }
    }
    return inbound;
  }

  private async pollUpdates(offset: number): Promise<RawMessageUpdate[]> {
    let attempt = 0;
    for (;;) {
      // Task-36: per-request таймаут каждого long-poll-цикла: wait+margin (дефолт wait+10s).
      // Stalled-соединение рвётся по таймауту и уходит в обычный сетевой retry-путь ниже.
      const pollTimeout = AbortSignal.timeout(this.pollTimeoutSec * 1000 + this.pollFetchMarginMs);
      try {
        const qs = `offset=${offset}&timeout=${this.pollTimeoutSec}`;
        const url = `${this.baseUrl}/bot${this.token}/getUpdates?${qs}`;
        // R8#6: общий сигнал с pollStop — graceful shutdown обрывает long-poll сразу
        const signal = AbortSignal.any([this.pollStop.signal, pollTimeout]);
        const res = await fetch(url, { method: 'GET', signal, ...(this.dispatcherInit() as object) });
        if (res.status === 429) {
          const body = (await res.json().catch(() => ({}))) as TgApiResponse<unknown>;
          const retryAfterSec = body.parameters?.retry_after ?? 1;
          attempt += 1;
          this.guardRetries(attempt, 'getUpdates 429');
          const waitMs = Math.max(retryAfterSec * 1000, this.backoffDelay(attempt));
          this.log(`429 от getUpdates: sleep ${waitMs}ms (attempt ${attempt})`);
          await this.sleepFn(waitMs);
          continue;
        }
        // R5#4: транзиентные 5xx — ретрай с экспоненциальным backoff (как сетевые ошибки)
        if (TRANSIENT_HTTP_STATUSES.has(res.status)) {
          attempt += 1;
          this.guardRetries(attempt, `getUpdates HTTP ${res.status}`);
          const waitMs = this.backoffDelay(attempt);
          this.warn(`getUpdates → HTTP ${res.status}: retry через ${waitMs}ms (attempt ${attempt})`);
          await this.sleepFn(waitMs);
          continue;
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as TgApiResponse<unknown>;
          throw new TgNotifierError('VALIDATION', `getUpdates → HTTP ${res.status}: ${body.description ?? res.statusText}`);
        }
        const body = (await res.json()) as TgApiResponse<RawMessageUpdate[]>;
        if (!body.ok || !Array.isArray(body.result)) {
          throw new TgNotifierError('VALIDATION', `getUpdates → не ok: ${body.description ?? 'unknown'}`);
        }
        return body.result;
      } catch (err) {
        // R8#6: shutdown-abort — не ретраим, отдаём пустой батч и выходим из poll-цикла
        if (this.pollStop.signal.aborted) return [];
        if (err instanceof TgNotifierError) throw err;
        // сетевая ошибка (обрыв VPN и т.п.) → backoff + повтор; offset не теряется
        attempt += 1;
        this.guardRetries(attempt, 'getUpdates network');
        const waitMs = this.backoffDelay(attempt);
        // Task-36: timeout-abort помечаем «timeout» в warn (retry-путь тот же).
        const timedOut = !this.pollStop.signal.aborted && pollTimeout.aborted;
        this.warn(
          timedOut
            ? `getUpdates timeout (${String(err)}): reconnect через ${waitMs}ms (attempt ${attempt})`
            : `getUpdates сетевая ошибка (${String(err)}): reconnect через ${waitMs}ms (attempt ${attempt})`,
        );
        await this.sleepFn(waitMs);
      }
    }
  }

  private mapUpdate(u: RawMessageUpdate): Inbound | undefined {
    if (u.message !== undefined) {
      const chatId = u.message.chat.id;
      if (!this.isAllowed(chatId)) {
        // Task-27 (captureIds): хук кандидата вместо молчаливого drop (daemon пишет candidates.json).
        this.onUnknownPeer?.(chatId, typeof u.message.text === 'string' ? u.message.text : undefined);
        this.log(`ignored update ${u.update_id}: chat ${chatId} вне allowlist`);
        return undefined;
      }
      const from = u.message.from;
      // Task-33: медиа из message.* → Inbound.media[] (text+caption сосуществуют — текстовый путь не ломаем).
      const media = this.mapInboundMedia(u.message);
      // Task-37: маркер форварда ОТДЕЛЬНЫМ полем (зеркало/цепочки не меняются): у TG текст
      // есть всегда (даже у фото-форвардов), поэтому ↪️-префикс в текст НЕ добавляем
      // (в отличие от VK, где ↪️ остаётся в тексте — иначе контент fwd теряется).
      const isForward =
        u.message.forward_origin !== undefined ||
        u.message.forward_from !== undefined ||
        u.message.forward_sender_name !== undefined;
      const forwardFrom =
        u.message.forward_from?.id ?? u.message.forward_sender_name;
      return {
        channel: this.name,
        chatId,
        msgId: u.message.message_id,
        ...(u.message.reply_to_message ? { replyToMsgId: u.message.reply_to_message.message_id } : {}),
        ...(u.message.text !== undefined ? { text: u.message.text } : {}),
        ...(media.length > 0 ? { media } : {}),
        ...(from ? { author: from.username ?? from.first_name ?? String(from.id) } : {}),
        ...(isForward
          ? {
              forwarded: true,
              ...(forwardFrom !== undefined ? { forwardFrom } : {}),
            }
          : {}),
      };
    }
    if (u.callback_query !== undefined) {
      const msg = u.callback_query.message;
      const chatId = msg?.chat.id ?? 0;
      if (!this.isAllowed(chatId)) {
        this.onUnknownPeer?.(chatId);
        this.log(`ignored callback ${u.update_id}: chat ${chatId} вне allowlist`);
        return undefined;
      }
      const from = u.callback_query.from;
      return {
        channel: this.name,
        chatId,
        msgId: msg?.message_id ?? u.callback_query.id,
        ...(u.callback_query.data !== undefined ? { callbackData: u.callback_query.data } : {}),
        // Task-30: id callback_query — daemon зовёт answerCallbackQuery им (гашение спиннера).
        callbackQueryId: u.callback_query.id,
        ...(from ? { author: from.username ?? from.first_name ?? String(from.id) } : {}),
      };
    }
    return undefined; // прочие типы апдейтов (edited_*, channel_post…) — v1 не поддерживаем
  }

  /**
   * Task-33: маппинг message.{photo, document, voice, video, animation, sticker, audio}
   * в Inbound.media[]. photo: последний элемент массива = самый большой (сортировка Bot API
   * по возрастанию размера). caption подставляем каждому элементу (у сообщения один caption).
   */
  private mapInboundMedia(m: NonNullable<RawMessageUpdate['message']>): InboundMedia[] {
    const out: InboundMedia[] = [];
    if (Array.isArray(m.photo) && m.photo.length > 0) {
      const best = m.photo[m.photo.length - 1]!; // последний = максимальный размер
      out.push({ kind: 'photo', fileId: best.file_id, ...(best.file_size !== undefined ? { sizeBytes: best.file_size } : {}), ...(m.caption !== undefined ? { caption: m.caption } : {}) });
    }
    if (m.document !== undefined) {
      out.push({ kind: 'document', fileId: m.document.file_id, ...(m.document.file_name !== undefined ? { fileName: m.document.file_name } : {}), ...(m.document.mime_type !== undefined ? { mime: m.document.mime_type } : {}), ...(m.document.file_size !== undefined ? { sizeBytes: m.document.file_size } : {}), ...(m.caption !== undefined ? { caption: m.caption } : {}) });
    }
    if (m.voice !== undefined) {
      out.push({ kind: 'voice', fileId: m.voice.file_id, ...(m.voice.mime_type !== undefined ? { mime: m.voice.mime_type } : {}), ...(m.voice.file_size !== undefined ? { sizeBytes: m.voice.file_size } : {}), ...(m.caption !== undefined ? { caption: m.caption } : {}) });
    }
    if (m.video !== undefined) {
      out.push({ kind: 'video', fileId: m.video.file_id, ...(m.video.mime_type !== undefined ? { mime: m.video.mime_type } : {}), ...(m.video.file_size !== undefined ? { sizeBytes: m.video.file_size } : {}), ...(m.caption !== undefined ? { caption: m.caption } : {}) });
    }
    if (m.animation !== undefined) {
      out.push({ kind: 'animation', fileId: m.animation.file_id, ...(m.animation.file_name !== undefined ? { fileName: m.animation.file_name } : {}), ...(m.animation.mime_type !== undefined ? { mime: m.animation.mime_type } : {}), ...(m.animation.file_size !== undefined ? { sizeBytes: m.animation.file_size } : {}), ...(m.caption !== undefined ? { caption: m.caption } : {}) });
    }
    if (m.sticker !== undefined) {
      out.push({ kind: 'sticker', fileId: m.sticker.file_id, ...(m.sticker.file_size !== undefined ? { sizeBytes: m.sticker.file_size } : {}), ...(m.caption !== undefined ? { caption: m.caption } : {}) });
    }
    if (m.audio !== undefined) {
      out.push({ kind: 'audio', fileId: m.audio.file_id, ...(m.audio.file_name !== undefined ? { fileName: m.audio.file_name } : {}), ...(m.audio.mime_type !== undefined ? { mime: m.audio.mime_type } : {}), ...(m.audio.file_size !== undefined ? { sizeBytes: m.audio.file_size } : {}), ...(m.caption !== undefined ? { caption: m.caption } : {}) });
    }
    return out;
  }

  // ------------------------------------------------------ task-33 media

  /** Task-33: getFile(file_id) → file_path (+file_size best-effort). */
  async getFileRef(fileId: string): Promise<{ filePath: string; sizeBytes?: number }> {
    const res = await this.callApi<{ file_id: string; file_path: string; file_size?: number }>('getFile', { file_id: fileId });
    if (!res?.file_path) throw new TgNotifierError('VALIDATION', `telegram getFile(${fileId}): ответ без file_path.`);
    return { filePath: res.file_path, ...(res.file_size !== undefined ? { sizeBytes: res.file_size } : {}) };
  }

  /** Task-33: скачать файл по file_path из getFile (GET /file/bot<token>/<path>). */
  async downloadFile(filePath: string): Promise<Buffer> {
    await this.ensureTransport();
    const url = `${this.baseUrl}/file/bot${this.token}/${filePath.replace(/^\/+/, '')}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000), ...(this.dispatcherInit() as object) });
    if (!res.ok) throw new TgNotifierError('VALIDATION', `telegram file download → HTTP ${res.status} (${filePath})`);
    const buf = Buffer.from(await res.arrayBuffer());
    return buf;
  }

  private isAllowed(chatId: string | number): boolean {
    if (this.allowedChats.length === 0) return true;
    return this.allowedChats.some((c) => String(c) === String(chatId));
  }

  // ------------------------------------------------------------- http

  private dispatcherInit(): Record<string, unknown> {
    const d = this.proxy.dispatcher;
    return d === undefined ? {} : { dispatcher: d };
  }

  private backoffDelay(attempt: number): number {
    return Math.min(this.backoffCapMs, this.backoffMs * this.backoffFactor ** (attempt - 1));
  }

  private guardRetries(attempt: number, what: string): void {
    if (attempt > this.maxRetries) {
      throw new TgNotifierError('VALIDATION', `telegram: ${what} — исчерпан бюджет ретраев (${this.maxRetries}).`);
    }
  }

  /** POST bot API method with 429/network retry; JSON body or FormData. Returns `result`. */
  private async callApi<T>(method: string, body?: Record<string, unknown> | FormData): Promise<T> {
    const url = `${this.baseUrl}/bot${this.token}/${method}`;
    let attempt = 0;
    for (;;) {
      // Task-36: per-request таймаут каждого вызова (свежий на каждый attempt — ретраи сохраняются).
      // Короткие API-вызовы (send/getFile/…) — консервативный кап apiTimeoutMs (дефолт 30s):
      // зависший send не держит fan-out демона.
      let reqTimeout: AbortSignal | undefined;
      try {
        const init: RequestInit & { dispatcher?: unknown } = { method: 'POST' };
        if (body instanceof FormData) {
          init.body = body; // content-type с boundary ставит fetch
        } else if (body !== undefined) {
          init.headers = { 'content-type': 'application/json' };
          init.body = JSON.stringify(body);
        }
        Object.assign(init, this.dispatcherInit());
        reqTimeout = AbortSignal.timeout(this.apiTimeoutMs);
        init.signal = reqTimeout;
        const res = await fetch(url, init);
        if (res.status === 429) {
          const errBody = (await res.json().catch(() => ({}))) as TgApiResponse<unknown>;
          const retryAfterSec = errBody.parameters?.retry_after ?? 1;
          attempt += 1;
          this.guardRetries(attempt, `${method} 429`);
          const waitMs = Math.max(retryAfterSec * 1000, this.backoffDelay(attempt));
          this.log(`429 от ${method}: sleep ${waitMs}ms (attempt ${attempt})`);
          await this.sleepFn(waitMs);
          continue;
        }
        // R5#4: транзиентные 5xx (500/502/503/504) — ретрай с backoff (cap), как сетевые ошибки;
        // прочие 4xx (кроме 429 выше) проваливаются ниже в фатальную VALIDATION без ретрая.
        if (TRANSIENT_HTTP_STATUSES.has(res.status)) {
          attempt += 1;
          this.guardRetries(attempt, `${method} HTTP ${res.status}`);
          const waitMs = this.backoffDelay(attempt);
          this.warn(`${method} → HTTP ${res.status}: retry через ${waitMs}ms (attempt ${attempt})`);
          await this.sleepFn(waitMs);
          continue;
        }
        const parsed = (await res.json().catch(() => null)) as TgApiResponse<T> | null;
        if (!res.ok || parsed === null || !parsed.ok) {
          throw new TgNotifierError(
            'VALIDATION',
            `telegram ${method} → HTTP ${res.status}: ${parsed?.description ?? res.statusText}`,
          );
        }
        return parsed.result as T;
      } catch (err) {
        if (err instanceof TgNotifierError) throw err;
        attempt += 1;
        this.guardRetries(attempt, `${method} network`);
        const waitMs = this.backoffDelay(attempt);
        // Task-36: timeout-abort помечаем «timeout» в warn (retry-путь тот же).
        const timedOut = reqTimeout !== undefined && reqTimeout.aborted;
        this.warn(
          timedOut
            ? `${method} timeout (${String(err)}): retry через ${waitMs}ms (attempt ${attempt})`
            : `${method} сетевая ошибка (${String(err)}): retry через ${waitMs}ms (attempt ${attempt})`,
        );
        await this.sleepFn(waitMs);
      }
    }
  }
}

export { decodeCallbackData, encodeCallbackData };