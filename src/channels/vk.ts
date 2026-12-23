// VkAdapter — VK Bots API канал (каркас).
// Контракт тот же, что у TelegramAdapter: send/updates/capabilities по ChannelAdapter.
// См. flow-ai/task-07-vk.md и DESIGN.md (Абстракция каналов, Reply-цепочки, Chunking).
import { readFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { planOutbound, captionChunks, formatCaption, safeCut } from '../core/outbox.js';
import { ChainRegistry } from '../core/chain.js';
import { KEYBOARD_LABEL_MAX, truncateLabel } from '../core/label.js';
import { TgNotifierError } from '../core/errors.js';
import type {
  Button,
  ChannelAdapter,
  ChannelCapabilities,
  Inbound,
  InboundMedia,
  Outbound,
  OutboundAttachment,
  SendResult,
} from './types.js';

export interface VkAdapterOptions {
  /** ID группы (group_id для getLongPollServer/docs API). */
  groupId: string | number;
  /** Access token (из env:VK_TOKEN и т.п. — уже развёрнут конфигом). */
  token: string;
  /** Целевой peer_id для отправки (по умолчанию = -groupId: в VK группы адресуются отрицательным peer_id). Конфиг-переопределение имеет приоритет. */
  peerId?: string | number;
  /** Allowlist peer_id для входящих апдейтов (чужие игнорируются). */
  allowedPeerIds?: Array<string | number>;
  /** Лимит текста messages.send (default 4000). */
  textLimit?: number;
  /** Базовый URL API (default https://api.vk.com/method/). Для тестов указывается мок. */
  baseUrl?: string;
  /** Имя env-переменной с прокси (опционально, паттерн proxyEnv как у TG). См. TODO ниже. */
  proxyEnv?: string;
  /** Registry цепочек (sessionKey+channel → lastMsgId). Если не передан — без цепочек. */
  chain?: ChainRegistry;
  /** Threshold file-mode из конфига largeMessageAsFile. */
  thresholdChars?: number;
  fileModeEnabled?: boolean;
  /** Куда писать файл в file-mode (обычно <stateDir>/files). */
  filesDir?: string;
  /** fetch-реализация (для тестов). По умолчанию global fetch. */
  fetchImpl?: typeof fetch;
  /** База backoff для flood/network retry (мс). Default 500. */
  backoffBaseMs?: number;
  /** Кап экспоненциального backoff (мс). Default 8000. */
  backoffCapMs?: number;
  /** Множитель backoff (default 2). */
  backoffFactor?: number;
  /** Jitter в backoff (±50%, default false). */
  jitter?: boolean;
  /** Task-25: legacy-режим inline-клавиатуры (config channels.vk.inlineKeyboard).
   * true → {inline:true} БЕЗ one_time (прежний UX «кнопки внутри сообщения»);
   * false/не задан (default) → чат-клавиатура {inline:false, one_time:true} с автоскрытием после клика. */
  inlineKeyboard?: boolean;
  /** Максимум flood(9)-retry на один send (отдельный бюджет от сетевых ретраев). Default 3. */
  maxFloodRetries?: number;
  /** Максимум network-retry на один send (отдельный бюджет от flood-ретраев, R6#2). Default 3. */
  maxNetworkRetries?: number;
  /** Task-27 (captureIds): входящий от peer вне allowlist'а — хук вместо молчаливого drop
   *  (daemon пишет кандидата в candidates.json). Вызывается ДО отбрасывания апдейта. */
  onUnknownPeer?: (peerId: string | number, text?: string) => void;
  /** Кап flood(9) wait (мс) — уважать retry_after полностью, но не ждать бесконечно. Default 30000. */
  floodCapMs?: number;
  /** sleep-реализация (для тестов/mock-clock). Default setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Логгер (для observability). Default console.log('[vk] ...'). */
  log?: (line: string) => void;
  /** Ворнер (allowlist-игнор, proxy-warn, reconnect-warn). Default console.warn('[vk] ...'). */
  warn?: (line: string) => void;
  now?: () => number;
  /** Task-36: wait long-poll key в a_check URL (секунды). Default 25; укорачивается в тестах. */
  pollWaitSec?: number;
  /** Task-36: запас long-poll таймаута поверх wait long-poll key (мс). Default 10000 (wait+10s). */
  pollFetchMarginMs?: number;
  /** Task-36: per-request таймаут коротких API-вызовов vkFormPost (send/docs.* и т.п., мс).
   *  Зависший send не должен держать fan-out. Default 30000. */
  apiTimeoutMs?: number;
  /** Task-36: per-request таймаут multipart-загрузки на VK upload server (мс). Default 60000. */
  uploadTimeoutMs?: number;
}

const DEFAULT_BASE_URL = 'https://api.vk.com/method/';
/** Версия VK API во всех вызовах (параметр `v`). См. flow-ai/task-17-vk-live.md. */
const API_VERSION = '5.199';
const DEFAULT_TEXT_LIMIT = 4000;
const MAX_POLL_ITERATIONS = 5;
const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_BACKOFF_CAP_MS = 8000;
const DEFAULT_FLOOD_CAP_MS = 30000;
/** Явные дефолты раздельных бюджетов ретраев messages.send (R6#2). */
const DEFAULT_MAX_FLOOD_RETRIES = 3;
const DEFAULT_MAX_NETWORK_RETRIES = 3;
/** Task-36: дефолтный wait long-poll key VK в a_check URL (секунды); opts.pollWaitSec переопределяет. */
const DEFAULT_LONG_POLL_WAIT_SEC = 25;
/** Task-36: дефолтный запас per-request таймаута long-poll fetch поверх wait (мс): wait+10s. */
const DEFAULT_POLL_FETCH_MARGIN_MS = 10_000;
/** Task-36: дефолтный per-request таймаут коротких API-вызовов (messages.send/docs.*) — мс. */
const DEFAULT_API_TIMEOUT_MS = 30_000;
/** Task-36: дефолтный per-request таймаут VK upload server (multipart) — мс. */
const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000;
/** Максимальная длина payload text-кнопки (JSON-строка в {}); не влезает — кнопка без payload (task-23, results-22 §2). */
const PAYLOAD_MAX = 255;
/** Task-32: лимит размера документа VK (docs upload, байты) — сверх → failures без публикации. */
export const VK_MAX_FILE_BYTES = 100 * 1024 * 1024;
/** Task-25 (results-22 §1): лимиты чат-клавиатуры VK — ≤40 кнопок, ≤10 рядов (×5). Свыше — обрезка с warn. */
const CHAT_KEYBOARD_BUTTONS_MAX = 40;
const CHAT_KEYBOARD_ROWS_MAX = 10;

/** Task-33: ext входящего VK doc → mime для meta/дефолтного расширения файла. */
function docExtToMime(ext: string): string {
  const map: Record<string, string> = {
    pdf: 'application/pdf', txt: 'text/plain', zip: 'application/zip', rar: 'application/vnd.rar',
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
    mp3: 'audio/mpeg', ogg: 'audio/ogg', mp4: 'video/mp4', doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
  return map[ext] ?? `application/${ext}`;
}

export class VkAdapter implements ChannelAdapter {
  readonly name = 'vk';

  private readonly groupId: string | number;
  private readonly token: string;
  private readonly peerId: string | number;
  private readonly allowedPeerIds: Set<string> | null;
  private readonly textLimit: number;
  private readonly baseUrl: string;
  private readonly proxyEnv?: string;
  private readonly chain?: ChainRegistry;
  private readonly thresholdChars?: number;
  private readonly fileModeEnabled: boolean;
  private readonly filesDir?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly backoffBaseMs: number;
  private readonly backoffCapMs: number;
  private readonly backoffFactor: number;
  private readonly jitter: boolean;
  /** Task-25: режим клавиатуры (см. VkAdapterOptions.inlineKeyboard). */
  private readonly inlineKeyboard: boolean;
  private readonly maxFloodRetries: number;
  private readonly maxNetworkRetries: number;
  private readonly floodCapMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly warn: (line: string) => void;
  private readonly now: () => number;
  private readonly onUnknownPeer?: (peerId: string | number, text?: string) => void;
  /** Task-36: per-request таймауты fetch (live-инцидент 23-12: зависший a_check блокировал pollLoop намертво). */
  private readonly pollWaitSec: number;
  private readonly pollFetchMarginMs: number;
  private readonly apiTimeoutMs: number;
  private readonly uploadTimeoutMs: number;
  /** R8#6: abort in-flight long-poll при graceful shutdown. */
  private readonly pollStop = new AbortController();
  /** Монотонный счётчик для random_id (task-19): сбрасывается при смене миллисекунды. */
  private lastRandomTs = -1;
  private randomSeq = 0;

  constructor(opts: VkAdapterOptions) {
    if (!opts.groupId && opts.groupId !== 0) throw new TgNotifierError('CONFIG_INVALID', 'VK adapter: groupId обязателен.');
    if (!opts.token || String(opts.token).trim() === '') {
      throw new TgNotifierError('CONFIG_INVALID', 'VK adapter: token обязателен.');
    }
    this.groupId = opts.groupId;
    this.token = opts.token;
    // VK-группы адресуются отрицательным peer_id (peer_id = -group_id) — см. task-17.
    // Явный peerId из конфига переопределяет правило; groupId уже отрицательный — не инвертируем.
    const gidNum = Number(String(opts.groupId));
    this.peerId = opts.peerId ?? (Number.isFinite(gidNum) && gidNum > 0 ? -gidNum : opts.groupId);
    this.allowedPeerIds = opts.allowedPeerIds ? new Set(opts.allowedPeerIds.map(String)) : null;
    this.textLimit = opts.textLimit ?? DEFAULT_TEXT_LIMIT;
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    this.proxyEnv = opts.proxyEnv;
    this.chain = opts.chain;
    this.thresholdChars = opts.thresholdChars;
    this.fileModeEnabled = opts.fileModeEnabled ?? true;
    this.filesDir = opts.filesDir;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.backoffBaseMs = opts.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.backoffCapMs = opts.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS;
    this.backoffFactor = opts.backoffFactor ?? 2;
    this.jitter = opts.jitter ?? false;
    this.inlineKeyboard = opts.inlineKeyboard ?? false;
    this.maxFloodRetries = opts.maxFloodRetries ?? DEFAULT_MAX_FLOOD_RETRIES;
    this.maxNetworkRetries = opts.maxNetworkRetries ?? DEFAULT_MAX_NETWORK_RETRIES;
    this.floodCapMs = opts.floodCapMs ?? DEFAULT_FLOOD_CAP_MS;
    this.sleepFn = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    this.log = opts.log ?? ((l) => console.log(`[vk] ${l}`));
    this.warn = opts.warn ?? ((l) => console.warn(`[vk] ${l}`));
    this.now = opts.now ?? Date.now;
    this.onUnknownPeer = opts.onUnknownPeer;
    this.pollWaitSec = opts.pollWaitSec ?? DEFAULT_LONG_POLL_WAIT_SEC;
    this.pollFetchMarginMs = opts.pollFetchMarginMs ?? DEFAULT_POLL_FETCH_MARGIN_MS;
    this.apiTimeoutMs = opts.apiTimeoutMs ?? DEFAULT_API_TIMEOUT_MS;
    this.uploadTimeoutMs = opts.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;

    // Прокси: VK не блокируется, паттерн proxyEnv сохранён для единообразия с TG.
    // TODO(v1): ручной CONNECT-агент — пока только предупреждение; прямая отправка.
    if (this.proxyEnv && process.env[this.proxyEnv]) {
      this.warn(`proxyEnv "${this.proxyEnv}" задан, но прокси-маршрутизация в v1 не реализована — отправка напрямую.`);
    }
  }

  capabilities(): ChannelCapabilities {
    return {
      buttons: true,
      nativeReply: true,
      edit: false,
      reactions: false,
      textLimit: this.textLimit,
      fileUpload: true,
    };
  }

  /** R8#6: прервать in-flight long-poll (shutdown демона). */
  stop(): void {
    this.pollStop.abort();
  }

  /**
   * Task-26: read-receipt ack на канале-источнике после успешной доставки агенту.
   *
   * Live-исследование (GL-production, community-токен, task-26):
   *   - messages.setActivity (peer_id, type_id=1/3 «печатает…») → **error 5 «User
   *     authorization failed»** — метод требует USER-токена, боту сообщества недоступен
   *     (проверено с group_id и без); typing-индикатор для сообществ отпал;
   *   - messages.markAsRead(peer_id) → **{response: 1}** — принимает community-токен
   *     (message_ids-вариант deprecated с v5.80; актуальная сигнатура peer_id[/start_message_id]);
   *     markAsAnsweredConversation тоже принимает токен, но это «отвечено», не «прочитано».
   * Выбран messages.markAsRead; видимость маркера «прочитано» юзеру подтверждает owner
   * визуально (см. DESIGN.md «Read-receipt» и flow-ai/results-26.md).
   *
   * Без ретраев (fire-and-forget): ошибки propagate'ятся — daemon ловит warn'ом.
   */
  async markRead(peerId: string | number): Promise<void> {
    const { ok, status, data } = await this.vkFormPost('messages.markAsRead', {
      peer_id: String(peerId),
    });
    if (!ok || !data || (typeof data === 'object' && data.error_code !== undefined)) {
      throw this.mapError(data ?? { error_code: status, error_msg: `HTTP ${status}` });
    }
  }

  /**
   * Build keyboard JSON string for messages.send. Кнопки action.type 'text'.
   * Task-23: text-кнопки УЖЕ поддерживают payload (JSON-строка {"a":"<askId>","d":"<data>"},
   * ≤255 симв, в фигурных скобках — results-22 §2). При клике payload приходит в message_new
   * → mapUpdate декодирует его в callbackData `a:<askId>:<data>` (основной путь ответа).
   * askId берётся из envelope.askId (уже прокидывается tools/daemon для tg_ask).
   *
   * Task-25 (live-факты owner'а, GL-production 23-12-2026):
   *   - {inline:true, one_time:true} → error 911 «one_time field is not available for inline keyboard»;
   *   - {inline:false, one_time:true} + message текст → OK; клавиатура ИСЧЕЗАЕТ после клика
   *     (автоскрытие чат-клавиатуры подтверждено owner'ом, msg id 16944). Клик приходит как обычно:
   *     message_new с text=label (+ payload в message_new.message.payload).
   * Поэтому по умолчанию строим {inline:false, one_time:true}; legacy-режим (config
   * channels.vk.inlineKeyboard=true) — {inline:true} БЕЗ one_time.
   * Лимиты чат-клавиатуры: ≤40 кнопок, ≤10 рядов (обрезка с warn); ≤5 кнопок в ряду сохраняется.
   */
  private buildKeyboard(buttons: Button[], askId?: string): string {
    // Task-25: кап числа кнопок — обрезка с warn до построения рядов.
    let list = buttons;
    if (list.length > CHAT_KEYBOARD_BUTTONS_MAX) {
      this.warn(
        `кнопок больше ${CHAT_KEYBOARD_BUTTONS_MAX} (${list.length}) — обрезано до ${CHAT_KEYBOARD_BUTTONS_MAX}`,
      );
      list = list.slice(0, CHAT_KEYBOARD_BUTTONS_MAX);
    }
    const rows = list.map((b) => {
      // R14 #1 / task-23: label > KEYBOARD_LABEL_MAX — обрезаем до капа с warn (живой лимит VK = 40).
      // R16#4: тот же кап хранится в Ask Registry (tools.ts truncates при создании ask'а) —
      // label-матч демона сравнивает текст клика с registry-label, т.е. с обрезанной формой.
      let label = String(b.label ?? '');
      if (label.length > KEYBOARD_LABEL_MAX) {
        this.warn(`label кнопки длиннее ${KEYBOARD_LABEL_MAX} символов (${label.length}) — обрезано до ${KEYBOARD_LABEL_MAX}`);
        label = truncateLabel(label);
      }
      const action: Record<string, unknown> = { type: 'text', label };
      const data = b.data !== undefined && b.data !== null ? String(b.data) : '';
      if (data !== '' && askId !== undefined && askId !== '') {
        const payload = JSON.stringify({ a: askId, d: data });
        if (payload.length <= PAYLOAD_MAX && payload.startsWith('{') && payload.endsWith('}')) {
          action.payload = payload;
        } else {
          // Payload не влезает в VK-лимит — кнопка без payload; ответ матчится label-матчем (fallback).
          this.warn(
            `payload кнопки длиннее ${PAYLOAD_MAX} символов (${payload.length}) — кнопка без payload (fallback на label-матч)`,
          );
        }
      } else if (data !== '') {
        // R14 #1: нет askId в envelope — data кнопки физически некуда положить.
        this.warn('data кнопки отброшена (нет askId в envelope, VK keyboard action=text)');
      }
      return [{ action }];
    });
    // Task-25: кап числа рядов — обрезка с warn (по одной кнопке в ряду → рядов не больше числа кнопок).
    if (rows.length > CHAT_KEYBOARD_ROWS_MAX) {
      this.warn(`рядов клавиатуры больше ${CHAT_KEYBOARD_ROWS_MAX} (${rows.length}) — обрезано до ${CHAT_KEYBOARD_ROWS_MAX}`);
      rows.length = CHAT_KEYBOARD_ROWS_MAX;
    }
    // Task-25: default — чат-клавиатура с автоскрытием; legacy inlineKeyboard:true — inline без one_time
    // (one_time + inline = error 911, live-факт owner'а; поэтому в legacy-ветке one_time НЕ кладём).
    return this.inlineKeyboard
      ? JSON.stringify({ inline: true, buttons: rows })
      : JSON.stringify({ inline: false, one_time: true, buttons: rows });
  }

  async send(envelope: Outbound): Promise<SendResult> {
    // Task-32: пустой текст допустим при наличии attachments[].
    const hasAttachments = Array.isArray(envelope.attachments) && envelope.attachments.length > 0;
    if (!envelope || typeof envelope.text !== 'string' || (envelope.text.trim() === '' && !hasAttachments)) {
      throw new TgNotifierError('VALIDATION', 'VK adapter: текст сообщения пуст (нужен непустой text или attachments[]).');
    }
    const shortId = envelope.shortId ?? '?';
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

    let head = this.chain?.current(envelope.sessionKey, 'vk', envelope.recipient);
    // R24#1: msgId результата / якорь ask-матчинга = id ТЕКстового пути, если текст был
    // (DESIGN «msgId результата»); при attachments-only (текста не было) — последнее
    // УСПЕШНО отправленное медиа-сообщение (задокументировано в DESIGN, раздел Media).
    // Медиа-якорь больше НЕ перезатирает text-anchor (баг R24 vk.ts:366-373).
    let textAnchor: string | number | undefined;
    let mediaAnchor: string | number | undefined;

    if (plan.mode === 'file') {
      // File-mode: upload doc → docs.save → messages.send с attachment + lead-сообщением.
      const attachment = await this.uploadDocument(plan.filePath ?? '', envelope.recipient ?? this.peerId);
      const leadText = plan.leadText ?? plan.chunks[0] ?? '';
      // Task-27: per-call recipient override (fan-out по recipients[]); default — legacy peerId.
      const peer = envelope.recipient ?? this.peerId;
      const res = await this.sendMessageWithRetry({
        peer_id: String(peer),
        random_id: this.randomId(),
        // VK messages.send ждёт поле `message` (не `text`) — live-подтверждено task-17/18 (error 100 на `text`).
        message: leadText,
        reply_to: head !== undefined ? String(head) : undefined,
        attachment,
      });
      const msgId = res?.message?.id;
      if (msgId === undefined || msgId === null || String(msgId).trim() === '') {
        throw new TgNotifierError('VALIDATION', 'VK messages.send (file-mode): ответ без message.id.');
      }
      this.chain?.nextHead(envelope.sessionKey, 'vk', msgId, envelope.recipient);
      head = msgId;
      // file-mode: сообщение содержит lead-text (+ документ) — оно и есть текстовый якорь.
      textAnchor = msgId;
    } else {
    // Chunks-mode: captions prepended by us (captionChunks), keyboard on the first chunk.
    // Task-32: пробельный/пустой текст при наличии attachments — text-путь пропускаем.
    const captioned = envelope.text.trim() === '' ? [] : captionChunks(shortId, plan.chunks, this.textLimit);
    let lastMsgId: string | number | undefined;
    for (let i = 0; i < captioned.length; i++) {
      const isFirst = i === 0;
      const keyboard = isFirst && envelope.buttons?.length
        ? this.buildKeyboard(envelope.buttons, envelope.askId)
        : undefined;
      const peer = envelope.recipient ?? this.peerId;
      const res = await this.sendMessageWithRetry({
        peer_id: String(peer),
        random_id: this.randomId(),
        // VK messages.send ждёт поле `message` (не `text`) — live-подтверждено task-17/18.
        message: captioned[i] as string,
        reply_to: head !== undefined ? String(head) : undefined,
        keyboard,
      });
      const msgId = res?.message?.id;
      if (msgId === undefined || msgId === null || String(msgId).trim() === '') {
        throw new TgNotifierError('VALIDATION', `VK messages.send (chunk ${i + 1}/${captioned.length}): ответ без message.id.`);
      }
      this.chain?.nextHead(envelope.sessionKey, 'vk', msgId, envelope.recipient);
      head = msgId;
      lastMsgId = msgId;
    }
    if (captioned.length > 0) textAnchor = lastMsgId; // R24#1: якорь — ПОСЛЕДНЕЕ text-сообщение ветки
    if (lastMsgId === undefined && !hasAttachments) {
      throw new TgNotifierError('VALIDATION', 'VK messages.send: нечего отправлять (пустой план чанков).');
    }
    } // end chunks-mode else

    // Task-32: attachments[] — doc-пайплайн по одному вложению на сообщение (VK single-
    // attachment/message), цепочка reply_to. Изображения — ТОЖЕ doc-пайплайн (v1; native
    // photo flow — v2 TODO, см. results-31 §B). Ошибка пайплайна → attachmentFailures[].
    let mediaMsgIds: Array<string | number> = [];
    let attachmentFailures: string[] = [];
    if (hasAttachments) {
      const attResult = await this.sendAttachments(
        envelope.attachments!,
        envelope.recipient ?? this.peerId,
        head,
        shortId,
        envelope.sessionKey,
        envelope.recipient,
      );
      mediaMsgIds = attResult.mediaMsgIds;
      attachmentFailures = attResult.failures;
      if (attResult.lastSent !== undefined) {
        head = attResult.lastSent;
        mediaAnchor = attResult.lastSent; // R24#1: медиа-якорь — ТОЛЬКО если текстового не было
      }
    }
    return {
      // Контракт (R24#1): text-anchor при наличии текста; иначе — последнее медиа-сообщение.
      msgId: (textAnchor ?? mediaAnchor) as string | number,
      ...(mediaMsgIds.length > 0 ? { mediaMsgIds } : {}),
      ...(attachmentFailures.length > 0 ? { attachmentFailures } : {}),
    };
  }

  /**
   * Task-32: отправка attachments[] через существующий uploadDocument-pipeline:
   * docs.getMessagesUploadServer → multipart upload → docs.save (task-35: saveMessagesUpload
   * умерла) → messages.send с attachment="doc<owner>_<id>". Одно вложение = одно сообщение
   * (VK single-attachment/message), цепочка reply_to=предыдущее. Caption уходит в
   * текст сообщения-подписи (native-caption у VK doc-вложений нет). Ошибка одного
   * вложения — failures[], остальные продолжают.
   */
  private async sendAttachments(
    attachments: OutboundAttachment[],
    peer: string | number,
    head: string | number | undefined,
    shortId: string,
    sessionKey: string,
    recipient: string | number | undefined,
  ): Promise<{ lastSent?: string | number; mediaMsgIds: Array<string | number>; failures: string[] }> {
    const mediaMsgIds: Array<string | number> = [];
    const failures: string[] = [];
    let lastSent: string | number | undefined;
    let replyTo = head !== undefined ? String(head) : undefined;
    for (const att of attachments) {
      const absPath = resolvePath(att.path);
      // Валидация размера ДО загрузки (>100MB → failures без публикации, results-31 §B).
      let size = 0;
      try {
        const st = statSync(absPath);
        if (!st.isFile()) throw new Error('не файл');
        size = st.size;
      } catch {
        failures.push(`${att.path}: файл не найден или не читается`);
        continue;
      }
      if (size > VK_MAX_FILE_BYTES) {
        failures.push(`${att.path}: размер ${size} байт превышает лимит VK ${VK_MAX_FILE_BYTES}`);
        continue;
      }
      try {
        const attachment = await this.uploadDocument(absPath, peer);
        // VK без native-caption у вложений: подпись уходит в lead-text сообщения-подписи.
        // R24#5: кап до textLimit с warn (консистентность с TG) + surrogate-safe граница среза
        // (safeCut из outbox — не рвём суррогатную пару, как в TG caption-chunking).
        let captionText = formatCaption(shortId);
        if (att.caption !== undefined && att.caption.trim() !== '') {
          captionText = att.caption;
          if (captionText.length > this.textLimit) {
            this.warn(`caption вложения обрезан до ${this.textLimit} символов (${att.path})`);
            captionText = captionText.slice(0, safeCut(captionText, this.textLimit));
          }
        }
        const res = await this.sendMessageWithRetry({
          peer_id: String(peer),
          random_id: this.randomId(),
          message: captionText,
          reply_to: replyTo,
          attachment,
        });
        const msgId = res?.message?.id;
        if (msgId === undefined || msgId === null || String(msgId).trim() === '') {
          throw new TgNotifierError('VALIDATION', `VK messages.send (attachment ${att.path}): ответ без message.id.`);
        }
        this.chain?.nextHead(sessionKey, 'vk', msgId, recipient);
        lastSent = msgId;
        replyTo = String(msgId);
        mediaMsgIds.push(msgId);
      } catch (err) {
        failures.push(`${att.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { lastSent, mediaMsgIds, failures };
  }

  /** Long-poll updates. `since` игнорируется (VK не имеет offset-семантики) — задокументировано. */
  async updates(_since?: string | number): Promise<Inbound[]> {
    let server = await this.getLongPollServer();
    for (let attempt = 0; attempt < MAX_POLL_ITERATIONS; attempt++) {
      let data: any;
      // Task-36: per-request таймаут a_check-fetch — stalled-соединение больше не блокирует
      // pollLoop вечностью (live-инцидент 23-12-2026). wait из URL + margin (wait+10s по дефолту);
      // комбинирован с pollStop через AbortSignal.any (graceful shutdown как и раньше).
      let pollTimeout: AbortSignal | undefined;
      try {
        const url = `${server.server}?act=a_check&key=${encodeURIComponent(server.key)}&ts=${encodeURIComponent(String(server.ts))}&wait=${this.pollWaitSec}`;
        // Task-36: per-request таймаут = wait (сек) + margin (мс) — wait+10s по дефолту.
        pollTimeout = AbortSignal.timeout(this.pollWaitSec * 1000 + this.pollFetchMarginMs);
        // R8#6: signal для graceful shutdown — fetch обрывается немедленно при stop()
        const res = await this.fetchImpl(url, { signal: AbortSignal.any([this.pollStop.signal, pollTimeout]) });
        data = await res.json();
      } catch (err) {
        // R8#6: shutdown-abort — не ретраим, отдаём пустой батч
        if (this.pollStop.signal.aborted) return [];
        // drop/network обрыв → backoff + retry, ts не теряется
        if (attempt === MAX_POLL_ITERATIONS - 1) {
          throw new TgNotifierError('VALIDATION', `VK long-poll failed after retries: ${String(err)}`);
        }
        const waitMs = this.backoffDelay(attempt + 1);
        // Task-36: timeout-abort помечаем «timeout» в warn (retry-путь тот же — attempt++/backoff).
        const timedOut = pollTimeout !== undefined && pollTimeout.aborted;
        this.warn(
          timedOut
            ? `long-poll timeout (${String(err)}): retry через ${waitMs}ms (attempt ${attempt + 1})`
            : `long-poll сетевая ошибка (${String(err)}): retry через ${waitMs}ms (attempt ${attempt + 1})`,
        );
        await this.sleepFn(waitMs);
        continue;
      }
      if (data?.failed === 1) {
        // ts устарел → обновить ts и повторить на том же сервере
        server = { ...server, ts: data.ts ?? server.ts };
        continue;
      }
      if (data?.failed === 2) {
        // сервер мёртв → пере-получить getLongPollServer
        server = await this.getLongPollServer();
        continue;
      }
      if (data?.failed === 3) {
        // «слишком много апдейтов» / лимит → повторить poll на том же сервере с обновлённым ts
        // (без пере-получения сервера). Task-19 / results-18 §5.3.
        if (data.ts !== undefined && data.ts !== null) {
          server = { ...server, ts: data.ts };
        }
        // R14 #6: отличаем от сетевого ретрая — это штатный повторный poll с обновлённым ts.
        this.warn(`long-poll failed=3 (too many updates): повторный poll с обновлённым ts (attempt ${attempt + 1})`);
        continue;
      }
      if (data?.error_code !== undefined) {
        throw this.mapError(data);
      }
      const updates = Array.isArray(data?.updates) ? data.updates : [];
      return (updates as any[])
        .map((u) => this.mapUpdate(u))
        .filter((inbound): inbound is Inbound => inbound !== null)
        .filter((inbound) => this.isAllowedPeer(inbound));
    }
    throw new TgNotifierError('VALIDATION', 'VK long-poll: too many retries');
  }

  /**
   * Task-23: декодирование payload клика VK-кнопки во внутренний формат демона `a:<askId>:<data>`
   * (формат Inbound.callbackData НЕ меняем). Принимаем:
   *   - JSON-строку {"a":"<askId>","d":"<data>"} — спецификация results-22 §2/§5.1;
   *   - legacy-строку `a:<askId>:<data>` — старые/чужие формы.
   * Невалидный payload → null (молча ignore — кнопка могла быть чужой; daemon откатится на label-матч).
   */
  private decodeButtonPayload(payload: unknown): string | null {
    if (typeof payload !== 'string' || payload.trim() === '') return null;
    const raw = payload.trim();
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const a = (parsed as Record<string, unknown>).a;
          const d = (parsed as Record<string, unknown>).d;
          if (typeof a === 'string' && a !== '') {
            return `a:${a}:${d === undefined || d === null ? '' : String(d)}`;
          }
        }
      } catch {
        // невалидный JSON — молча ignore
      }
      return null;
    }
    // legacy-строка `a:<askId>:<data>`
    return /^a:[^:]+:[\s\S]*$/.test(raw) ? raw : null;
  }

  /**
   * Task-23 / results-22 §2.3: ответ на callback-кнопку через messages.sendMessageEventAnswer
   * (event_id живёт ~1 минуту!). Реализовано для будущего message_event-пути; daemon v1 НЕ вызывает
   * (TODO task-24+: при message_event сразу звать answerEvent со show_snackbar «Готово», event_data ≤90 симв).
   */
  async answerEvent(
    eventId: string | number,
    userId: string | number,
    peerId: string | number,
    snackbar?: string,
  ): Promise<void> {
    const params: Record<string, unknown> = {
      event_id: String(eventId),
      user_id: String(userId),
      peer_id: String(peerId),
    };
    if (snackbar !== undefined && snackbar.trim() !== '') {
      params.event_data = JSON.stringify({ type: 'show_snackbar', text: snackbar.slice(0, 90) });
    }
    await this.vkFormPost('messages.sendMessageEventAnswer', params);
  }

  private mapUpdate(update: any): Inbound | null {
    if (!update || typeof update !== 'object') return null;
    // Task-21: VK text-кнопки приходят как message_new с text=label; task-23 — такой же message_new
    // теперь может нести payload (JSON {"a","d"}), который mapUpdate декодирует в callbackData
    // (основной путь). Label-матч демона остаётся fallback'ом для апдейтов без payload.
    // Passthrough message_callback оставлен (harmless): R16#3 — payload проходит через тот же
    // decodeButtonPayload, а НЕ отдаётся сырым как callbackData.
    if (update.type === 'message_callback') {
      const obj = update.object ?? {};
      const peerId = obj.peer_id ?? obj.message?.peer_id;
      const msgId = obj.message?.id ?? update.event_id;
      if (peerId === undefined || peerId === null || peerId === '') return null;
      if (msgId === undefined || msgId === null || String(msgId).trim() === '') {
        this.warn('message_callback update без id (event_id/message.id) — апдейт пропущен');
        return null;
      }
      // R16#3: JSON-payload {a,d} / legacy «a:id:data» → декодированный callbackData; прочий
      // payload (чужой кнопки) → апдейт остаётся обычным сообщением без callbackData.
      const callbackData = this.decodeButtonPayload(obj.payload);
      return {
        channel: 'vk',
        chatId: String(peerId),
        msgId,
        ...(typeof obj.text === 'string' ? { text: obj.text } : {}),
        ...(callbackData !== null ? { callbackData } : {}),
      };
    }
    // Task-23 / results-22 §3: message_event — клик по кнопке (object.{user_id, peer_id,
    // event_id, payload}). Декодируем payload в callbackData; eventId/peerId сохраняем для
    // будущего answerEvent (sendMessageEventAnswer) — в daemon v1 не используется.
    // R16#6: порядок проверок — сначала валидация event_id/payload (битый payload → warn +
    // return null ДО peer-маппинга), затем peerId.
    if (update.type === 'message_event') {
      const obj = update.object ?? {};
      const eventId = obj.event_id;
      if (eventId === undefined || eventId === null || String(eventId).trim() === '') {
        this.warn('message_event update без event_id — апдейт пропущен');
        return null;
      }
      const callbackData = this.decodeButtonPayload(obj.payload);
      if (callbackData === null) {
        // R16#6: чужой/битый payload — теперь с warn (раньше молча ignore); до peer-маппинга.
        this.warn(`message_event ${String(eventId)}: невалидный/чужой payload — апдейт пропущен`);
        return null;
      }
      // Fallback user_id оставлен: в приватных диалогах VK peer_id и user_id — один и тот же id
      // (факт из доков VK Bots API §4), поэтому peer_id ?? user_id корректен для личных чатов.
      const peerId = obj.peer_id ?? obj.user_id;
      if (peerId === undefined || peerId === null || peerId === '') return null;
      return {
        channel: 'vk',
        chatId: String(peerId),
        msgId: String(eventId),
        callbackData,
        eventId: String(eventId),
        peerId,
      };
    }
    if (update.type !== 'message_new') return null;
    const msg = update.object?.message;
    if (!msg) return null;
    const peerId = msg.peer_id;
    // R7#1: отсеиваем и пустую строку — peer_id '' невалиден так же, как undefined/null.
    if (peerId === undefined || peerId === null || peerId === '') return null;
    // R6#1: message_new без msg.id — пропускаем апдейт с warn, НЕ генерим фейковый id 0:
    // downstream-код привязывается к msgId (цепочки/дедупликация), 0 — коллизируемый мусор.
    const rawId = msg.id;
    if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
      this.warn(`message_new update без msg.id (peer ${String(peerId)}) — апдейт пропущен`);
      return null;
    }
    // Task-23: payload клика по text-кнопке → callbackData во внутреннем формате `a:<askId>:<data>`.
    // Невалидный payload молча игнорируется (кнопка могла быть чужой) — апдейт уходит дальше
    // как обычное сообщение, daemon откатится на label-матч.
    let callbackData = this.decodeButtonPayload(msg.payload);
    // Task-37: fwd_messages — пересланные сообщения. Верхний text/attachments могут быть
    // пустыми (live-инцидент: message_new id 16975 — text:"", attachments:[], контент в
    // fwd_messages[].text/attachments). Payload тоже может приходить внутри форварда —
    // если верхний payload не декодировался, пробуем payload'ы fwd (обычная обработка).
    const fwdMessages: Array<Record<string, any>> = Array.isArray(msg.fwd_messages)
      ? (msg.fwd_messages as Array<Record<string, any>>).filter((f) => f !== null && typeof f === 'object')
      : [];
    const hasFwd = fwdMessages.length > 0;
    if (callbackData === null && hasFwd) {
      for (const f of fwdMessages) {
        const cd = this.decodeButtonPayload(f?.payload);
        if (cd !== null) {
          callbackData = cd;
          break;
        }
      }
    }
    // Task-33 / Task-37: attachments[] → Inbound.media[] (photo/doc; прочие типы — warn+пропуск).
    // Гибрид «переслал с подписью»: свои верхнеуровневые вложения + вложения форвардов,
    // dedupe по attachment id (общий seen-set: owner мог переслать своё же фото — id идентичен).
    const seenAttIds = new Set<string>();
    const media = this.mapInboundAttachments(msg.attachments, seenAttIds);
    for (const f of fwdMessages) {
      media.push(...this.mapInboundAttachments(f?.attachments, seenAttIds));
    }
    // Task-37: текст. Пустой/пробельный верхний text + непустые fwd → собранный ↪️-контент
    // (↪️ на каждый fwd с текстом; перевод строки между несколькими). Иначе текст как есть.
    let text = typeof msg.text === 'string' ? msg.text : undefined;
    if (hasFwd && (text === undefined || text.trim() === '')) {
      const fwdLines: string[] = [];
      for (const f of fwdMessages) {
        const t = typeof f?.text === 'string' ? f.text : '';
        if (t !== '') fwdLines.push(`↪️ ${t}`);
      }
      if (fwdLines.length > 0) text = fwdLines.join('\n');
    }
    // Task-37: от кого переслано — from_id первого форварда (human-вид требовал бы
    // users.getById — лишний вызов; используем id как есть).
    const firstFromId = fwdMessages.find((f) => f?.from_id !== undefined && f?.from_id !== null)?.from_id;
    return {
      channel: 'vk',
      chatId: String(peerId),
      msgId: rawId,
      replyToMsgId: msg.reply_id !== undefined ? String(msg.reply_id) : undefined,
      text,
      ...(media.length > 0 ? { media } : {}),
      ...(callbackData !== null ? { callbackData } : {}),
      ...(hasFwd
        ? {
            forwarded: true,
            ...(firstFromId !== undefined ? { forwardFrom: firstFromId as string | number } : {}),
          }
        : {}),
    };
  }

  /**
   * Task-33: message.attachments[] → Inbound.media[].
   * photo — sizes[].url прямые CDN-ссылки, берём максимум по ширине (w/x/y);
   * doc — ссылка (ownerId, docId) + title/ext/size; прочие типы (audio/video/link…)
   * — пропуск с warn «media kind X: пока не поддерживается» (1 строка на тип за апдейт).
   *
   * Task-37: опциональный seenIds — dedupe по attachment id (type + owner_id + id): вызывается
   * один раз на апдейт с общим set'ом для своих attachments и всех fwd_messages[].attachments.
   */
  private mapInboundAttachments(attachments: unknown, seenIds?: Set<string>): InboundMedia[] {
    if (!Array.isArray(attachments)) return [];
    const out: InboundMedia[] = [];
    const warnedKinds = new Set<string>();
    for (const att of attachments as Array<Record<string, any>>) {
      const type = typeof att?.type === 'string' ? att.type : undefined;
      // Task-37: dedupe attachment'ов по id (одно и то же фото/док в top-level и внутри форварда
      // или два одинаковых форварда — кладём один раз; ключ строится до ветвления по типу).
      if (seenIds !== undefined) {
        const inner = att?.photo ?? att?.doc;
        // без id дедуп не делаем (иначе безымянные вложения ложно склеятся)
        if (inner !== undefined && inner?.id !== undefined) {
          const key = `${String(type ?? '')}:${String(inner?.owner_id ?? '')}:${String(inner.id)}`;
          if (seenIds.has(key)) continue;
          seenIds.add(key);
        }
      }
      if (type === 'photo') {
        const sizes = Array.isArray(att.photo?.sizes) ? att.photo.sizes : [];
        // максимальная доступная ширина: prefer w, затем x/y/z
        let bestUrl: string | undefined;
        let bestWidth = -1;
        for (const s of sizes) {
          const width = Number(s?.w ?? s?.width ?? s?.x ?? 0);
          if (typeof s?.url === 'string' && s.url !== '' && width >= bestWidth) {
            bestUrl = s.url;
            bestWidth = width;
          }
        }
        if (bestUrl !== undefined) {
          out.push({ kind: 'photo', url: bestUrl });
        } else {
          this.warn('media kind photo: в attachment нет usable sizes[].url — пропуск');
        }
        continue;
      }
      if (type === 'doc') {
        const doc = att.doc;
        const ownerId = Number(doc?.owner_id);
        const docId = Number(doc?.id ?? doc?.doc_id);
        if (!Number.isFinite(ownerId) || !Number.isFinite(docId)) {
          this.warn('media kind document: doc без owner_id/id — пропуск');
          continue;
        }
        const size = Number(doc?.size);
        const ext = typeof doc?.ext === 'string' ? doc.ext.toLowerCase() : '';
        out.push({
          kind: 'document',
          ownerId,
          docId,
          ...(typeof doc?.title === 'string' && doc.title !== '' ? { fileName: doc.title } : {}),
          ...(ext !== '' ? { mime: docExtToMime(ext) } : {}),
          ...(Number.isFinite(size) && size > 0 ? { sizeBytes: size } : {}),
        });
        continue;
      }
      // Прочие типы — пропуск с warn (1 строка на тип за апдейт).
      if (type !== undefined && !warnedKinds.has(type)) {
        warnedKinds.add(type);
        this.warn(`media kind ${type}: пока не поддерживается`);
      }
    }
    return out;
  }

  // ------------------------------------------------------ task-33 media

  /**
   * Task-33: docs.getById(owner_id, doc_id) → url документа для скачивания входящего doc.
   * Live-вердикт (community-токен): см. flow-ai/results-33.md — если метод/права не дают URL,
   * возвращаем undefined (daemon пишет meta-only + warn, входящее не блокируется).
   */
  async resolveDocUrl(ownerId: number, docId: number): Promise<string | undefined> {
    const { ok, data } = await this.vkFormPost('docs.getById', {
      docs: `${ownerId}_${docId}`,
    });
    if (!ok || !data || data.error_code !== undefined) return undefined;
    const items = Array.isArray(data.items) ? data.items : Array.isArray(data) ? data : [];
    const url = items[0]?.url;
    return typeof url === 'string' && url !== '' ? url : undefined;
  }

  private isAllowedPeer(inbound: Inbound): boolean {
    if (!this.allowedPeerIds) return true;
    if (!this.allowedPeerIds.has(String(inbound.chatId))) {
      // Task-27 (captureIds): хук кандидата вместо молчаливого drop.
      this.onUnknownPeer?.(inbound.chatId, inbound.text);
      this.warn(`игнорирую апдейт из не-allowlisted peer ${inbound.chatId}`);
      return false;
    }
    return true;
  }

  private backoffDelay(attempt: number): number {
    const base = Math.min(this.backoffCapMs, this.backoffBaseMs * this.backoffFactor ** (attempt - 1));
    if (!this.jitter) return base;
    return Math.floor(base * (0.5 + Math.random()));
  }

  /**
   * VK Bots API понимает ТОЛЬКО form-urlencoded / query-параметры (не JSON-body).
   * Все вызовы messages.* / groups.* / docs.* идут через этот хелпер.
   * См. диагностику в flow-ai/task-17-vk-live.md.
   */
  private async vkFormPost(
    method: string,
    params: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; data: any }> {
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries({ ...params, access_token: this.token, v: API_VERSION })) {
      if (value !== undefined && value !== null) body.append(key, String(value));
    }
    // Task-36: per-request таймаут короткого API-вызова — зависший send/docs.* не держит вызывающего.
    const res = await this.fetchImpl(`${this.baseUrl}${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(this.apiTimeoutMs),
    });
    let data = await res.json().catch(() => null);
    // Real VK (v5.x) заворачивает результат в `response`, ошибку в `error`.
    // Мок возвращает плоские объекты — разворачиваем только когда обёртка реально есть.
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if (data.error !== undefined && data.error !== null) data = data.error;
      else if ('response' in data) data = data.response;
    }
    return { ok: res.ok, status: res.status, data };
  }

  private async getLongPollServer(): Promise<{ server: string; key: string; ts: number | string }> {
    const { ok, status, data } = await this.vkFormPost('groups.getLongPollServer', { group_id: this.groupId });
    if (!ok || !data || data.error_code !== undefined) {
      throw this.mapError(data ?? { error_code: status, error_msg: `HTTP ${status}` });
    }
    if (!data.server || !data.key) {
      throw new TgNotifierError('VALIDATION', 'VK groups.getLongPollServer: ответ без server/key');
    }
    return { server: String(data.server), key: String(data.key), ts: data.ts ?? 0 };
  }

  private async sendMessageWithRetry(params: Record<string, unknown>): Promise<any> {
    // R6#2: два РАЗДЕЛЬНЫХ счётчика ретраев с независимыми бюджетами/backoff-цепочками:
    //   - floodRetries — VK FloodControl (error_code 9), ожидание по retry_after (кап floodCapMs);
    //   - networkRetries — сетевые ошибки fetch/JSON, экспоненциальный backoff (backoffDelay).
    // Счётчики не общие: сетевые ретраи не съедают flood-бюджет и наоборот.
    let floodRetries = 0;
    let networkRetries = 0;
    for (;;) {
      try {
        const { ok, status, data } = await this.vkFormPost('messages.send', params);
        // R14 #4: 2xx с пустым телом / {"response": null} — явная валидация,
        // а не mapError «unknown VK error» (data здесь уже развёрнут vkFormPost'ом).
        if (ok && (data === null || data === undefined)) {
          throw new TgNotifierError('VALIDATION', 'VK messages.send: пустой ответ VK.');
        }
        // Реальный VK возвращает id сообщения в `response` (число); мок — {message:{id}}.
        if (ok && data && data.error_code === undefined) {
          // id: числовой `response` (реальный VK) либо data.message.id (мок/плоский ответ)
          const id = typeof data === 'number'
            ? data
            : (data as any)?.message?.id ?? (data && typeof data === 'object' ? (data as any).response : undefined);
          if (id !== undefined && id !== null && String(id).trim() !== '') {
            return { message: { id } };
          }
          // 2xx-ответ без id (аномалия/сценарий мока no_msg_id) — валидационная ошибка, не mapError.
          throw new TgNotifierError('VALIDATION', 'VK messages.send: ответ без id сообщения.');
        }
        // Ошибка VK — маппим/ретраим
        if (data?.error_code === 9) {
          // FloodControl → retry с бэкоффом; уважаем retry_after полностью (кап floodCapMs)
          floodRetries += 1;
          if (floodRetries > this.maxFloodRetries) {
            throw new TgNotifierError('VALIDATION', `VK FloodControl после ${this.maxFloodRetries} retry: ${data.error_msg ?? ''}`);
          }
          const retryAfter = Number(data.retry_after ?? 0);
          const waitMs = Math.min(Math.max(this.backoffBaseMs, retryAfter * 1000), this.floodCapMs);
          this.log(`messages.send flood(9): sleep ${waitMs}ms (floodRetry ${floodRetries}/${this.maxFloodRetries})`);
          await this.sleepFn(waitMs);
          continue;
        }
        throw this.mapError(data ?? { error_code: status, error_msg: `HTTP ${status}` });
      } catch (err) {
        if (err instanceof TgNotifierError) throw err;
        // сетевая ошибка → свой backoff-счётчик + retry
        networkRetries += 1;
        if (networkRetries > this.maxNetworkRetries) {
          throw new TgNotifierError('VALIDATION', `VK messages.send network error after ${this.maxNetworkRetries} retries: ${String(err)}`);
        }
        const waitMs = this.backoffDelay(networkRetries);
        this.warn(`messages.send сетевая ошибка (${String(err)}): retry через ${waitMs}ms (networkRetry ${networkRetries}/${this.maxNetworkRetries})`);
        await this.sleepFn(waitMs);
      }
    }
  }

  /**
   * VK doc-пайплайн (task-35, LIVE-ФАКТЫ owner-probe 23-12-2026, v=5.199, community-токен;
   * см. flow-ai/results-35.md):
   * 1. docs.getMessagesUploadServer {group_id, peer_id} → {upload_url} — ЕДИНСТВЕННОЕ поле;
   *    upload_url содержит mid=<peer> и работает;
   * 2. multipart upload на upload_url → ответ **только {file: "<token>"}** — полей server/hash
   *    у актуального API БОЛЬШЕ НЕТ (шаг 2 ниже file обязателен, server НЕ требуется);
   * 3. docs.saveMessagesUpload → error 3 «Unknown method» — МЕТОД УМЕР (все проверенные
   *    версии/поля). РАБОЧИЙ метод сохранения: **docs.save** {group_id, file, title} →
   *    {doc: {id, owner_id, ...}}; ЖИВОЙ пример: owner_id в ответе вернулся = 60638058
   *    (peer/владелец диалога, НЕ group!) — attachment строим из doc.owner_id ОТВЕТА save,
   *    а не из groupId;
   * 4. messages.send {peer_id, random_id, attachment: "doc<owner_id>_<id>"} → доставлено
   *    владельцу в личный диалог (response 16959, live).
   */
  private async uploadDocument(filePath: string, peerId?: string | number): Promise<string> {
    if (!filePath || filePath === '') {
      throw new TgNotifierError('VALIDATION', 'VK file-mode: нет файла для загрузки.');
    }
    const data = await readFile(filePath);
    // 1) docs.getMessagesUploadServer → upload_url. Task-32 live-факт (probe 32): актуальный
    // API требует `peer_id` («One of the parameters…: peer_id is required for community
    // messages», error 100 без него) — передаём BOTH group_id и peer_id таргета отправки.
    const r1 = await this.vkFormPost('docs.getMessagesUploadServer', {
      group_id: this.groupId,
      ...(peerId !== undefined ? { peer_id: String(peerId) } : {}),
    });
    const info = r1.data;
    if (!r1.ok || !info || info.error_code !== undefined) {
      throw this.mapError(info ?? { error_code: r1.status, error_msg: `HTTP ${r1.status}` });
    }
    const uploadUrl = info.upload_url ?? info.uploadUrl;
    if (!uploadUrl) throw new TgNotifierError('VALIDATION', 'VK docs.getMessagesUploadServer: нет upload_url');
    // 2) multipart upload → {file} (task-35: актуальный API отвечает ТОЛЬКО file-токеном —
    // server/hash больше не приходят и больше не требуются; live-факт, results-35).
    const boundary = `----vkmock${this.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    // R14 #2: кавычки/бэкслеш/CR/LF в имени файла ломают Content-Disposition multipart —
    // экранируем подчёркиванием до подстановки в заголовок формы.
    const filename = (filePath.split('/').pop() ?? 'report.txt').replace(/["\\\r\n]/g, '_');
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`,
      ),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    // Task-36: per-request таймаут VK upload server (60s) — multipart до ≤100MB файла.
    const res2 = await this.fetchImpl(String(uploadUrl), {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: payload,
      signal: AbortSignal.timeout(this.uploadTimeoutMs),
    });
    const uploaded = await res2.json().catch(() => null);
    if (!res2.ok || !uploaded || uploaded.error_code !== undefined) {
      throw this.mapError(uploaded ?? { error_code: res2.status, error_msg: `HTTP ${res2.status}` });
    }
    const file = uploaded?.file;
    if (!file) {
      throw new TgNotifierError('VALIDATION', 'VK docs upload: ответ без file.');
    }
    // 3) docs.save {group_id, file, title} → {doc: {id, owner_id, ...}} (task-35: живой
    //    метод; docs.saveMessagesUpload умерла — error 3 «Unknown method»). group_id+file+
    //    title live-подтверждены; owner_id в ответе может быть peer'ом диалога — attachment
    //    строим ниже из doc.owner_id ОТВЕТА, а не из groupId (results-35).
    const r3 = await this.vkFormPost('docs.save', {
      group_id: this.groupId,
      file,
      title: filename,
    });
    const saved = r3.data;
    if (!r3.ok || !saved || saved.error_code !== undefined) {
      throw this.mapError(saved ?? { error_code: r3.status, error_msg: `HTTP ${r3.status}` });
    }
    const doc = saved?.doc;
    const ownerId = doc?.owner_id;
    const docId = doc?.id;
    if (ownerId === undefined || ownerId === null || docId === undefined || docId === null) {
      throw new TgNotifierError('VALIDATION', 'VK docs.save: ответ без doc{id,owner_id}.');
    }
    return `doc${ownerId}_${docId}`;
  }

  private mapError(data: any): TgNotifierError {
    const code = data?.error_code;
    const msg = String(data?.error_msg ?? data?.description ?? 'unknown VK error');
    // VK error-коды (сверить на живом прогоне):
    //   1  unknown                     → VALIDATION (generic)
    //   5  user auth / community key invalid → CONFIG_INVALID
    //   6  token invalid               → CONFIG_INVALID
    //   9  FloodControl                → VALIDATION (retry-цикл перехватывает)
    //   15 access denied               → VALIDATION
    //   17/18 messages perms / moved   → VALIDATION
    //   29 deny                        → VALIDATION
    switch (code) {
      case 5:
      case 6:
        return new TgNotifierError('CONFIG_INVALID', `VK credentials недействительны: ${msg}`);
      case 9:
        return new TgNotifierError('VALIDATION', `VK FloodControl: ${msg}`);
      case 15:
      case 17:
      case 18:
      case 29:
        return new TgNotifierError('VALIDATION', `VK доступ запрещён: ${msg}`);
      default:
        return new TgNotifierError('VALIDATION', `VK error ${code}: ${msg}`);
    }
  }

  /**
   * Монотонный уникальный random_id для messages.send (task-19; VK требует положительное
   * int64-целое, уникальное на сообщение). Формула Date.now()*1000 + seq: даёт монотонность
   * и уникальность между вызовами внутри одной миллисекунды; результат влезает в
   * Number.MAX_SAFE_INTEGER (~1e15 мс ⇒ ≈2255 год) — при приближении к капу перемешиваем.
   *
   * Edge-case коллизии (R14 #5, документировано как принято): если в одну и ту же
   * миллисекунду будет >1000 вызовов, seq достигнет 1000 и id сравняется с базой
   * следующей мс ((ts+1)*1000). Риск принят как низкий: отправка идёт сериализованно
   * через чанк-цикл send(), ≥1000 messages.send за мс недостижимо (каждый — HTTP-запрос).
   * Формула `(Date.now()%86400000)*1e6+seq%1e6` не выбрана: она ломает глобальную
   * монотонность на границе суток и не нужна при фактических частотах.
   */
  private randomId(): number {
    const ts = this.now();
    if (ts !== this.lastRandomTs) {
      this.lastRandomTs = ts;
      this.randomSeq = 0;
    } else {
      this.randomSeq += 1;
    }
    const id = ts * 1000 + this.randomSeq;
    if (!Number.isSafeInteger(id)) {
      // Approaching MAX_SAFE_INTEGER — fallback с перемешиванием (редко, после ≈2255 года).
      return Math.floor(ts / 1000) + Math.floor(Math.random() * 1e9);
    }
    return id;
  }
}
