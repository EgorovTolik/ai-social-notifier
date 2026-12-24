// VkAdapter — VK Bots API канал.
// Контракт тот же, что у TelegramAdapter: send/updates/capabilities по ChannelAdapter.
// Task-41: движок канала — vk-io (обёрнут внутрь VkAdapter; фасад не менялся):
//   - updates: vk.updates.startPolling() + подписки message_new/message_event → буфер Inbound,
//     updates() демона = drain буфера (key/server/reconnect — внутри vk-io, свой поллер выкинут);
//   - API-вызовы (messages.send/docs.*) — через vk.api.* (apiBaseUrl подставляется из opts.baseUrl
//     для мок-сервера тестов); multipart-загрузка на upload_url — обычный fetch (fetchImpl).
// Референс паттернов: @openclaw-vk/vk (npm pack, НЕ зависимость). См. flow-ai/results-41-vk-io-integration.md.
// См. flow-ai/task-07-vk.md и DESIGN.md (Абстракция каналов, Reply-цепочки, Chunking).
import { VK } from 'vk-io';
import { Agent as HttpAgent } from 'node:http';
import type { Agent } from 'node:https';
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
  /** ID группы (group_id для pollingGroupId/docs API). */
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
  /** Task-41: HTTPS-agent для vk-io (api + long-poll). В конфиге пока не используется. */
  agent?: Agent;
  /** Registry цепочек (sessionKey+channel → lastMsgId). Если не передан — без цепочек. */
  chain?: ChainRegistry;
  /** Threshold file-mode из конфига largeMessageAsFile. */
  thresholdChars?: number;
  fileModeEnabled?: boolean;
  /** Куда писать файл в file-mode (обычно <stateDir>/files). */
  filesDir?: string;
  /** @deprecated (task-41) fetch-реализация: API-вызовы и long-poll теперь внутри vk-io (node-fetch),
   *  fetchImpl используется ТОЛЬКО multipart-загрузкой на VK upload server. Оставлен для совместимости. */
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
  /** @deprecated (task-41) wait long-poll key: поллинг ведёт vk-io — опция не используется (принята для совместимости). */
  pollWaitSec?: number;
  /** @deprecated (task-41) запас long-poll таймаута: поллинг ведёт vk-io — опция не используется (принята для совместимости). */
  pollFetchMarginMs?: number;
  /** Task-36: per-request таймаут коротких API-вызовов (send/docs.* и т.п., мс) — прокинут в vk-io apiTimeout.
   *  Зависший send не должен держать fan-out. Default 30000. */
  apiTimeoutMs?: number;
  /** Task-36: per-request таймаут multipart-загрузки на VK upload server (мс). Default 60000. */
  uploadTimeoutMs?: number;
}

const DEFAULT_BASE_URL = 'https://api.vk.com/method/';
/** Версия VK API во всех вызовах (параметр `v`). См. flow-ai/task-17-vk-live.md. */
const API_VERSION = '5.199';
const DEFAULT_TEXT_LIMIT = 4000;
const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_BACKOFF_CAP_MS = 8000;
const DEFAULT_FLOOD_CAP_MS = 30000;
/** Явные дефолты раздельных бюджетов ретраев messages.send (R6#2). */
const DEFAULT_MAX_FLOOD_RETRIES = 3;
const DEFAULT_MAX_NETWORK_RETRIES = 3;
/** Task-41: rate-limit vk-io api-воркера (запросов/сек; default vk-io = 3 — чанк-серии длинных
 *  сообщений замедлялись бы до ~12мс×N… нет, до 378мс на вызов). Поднятый лимит снимает троттлинг. */
const VK_API_LIMIT = 100;
/** Task-41: grace-окно drain'а буфера после старта поллинга (мс): первый a_check-цикл
 *  (getLongPollServer + fetch) мог ещё не вернуться — без окна ранний updates() вернул бы []. */
const DEFAULT_UPDATES_GRACE_MS = 400;
/** Task-41: кап размера буфера Inbound (защита от накопления при молчащем drain). */
const UPDATE_BUFFER_MAX = 5000;
/** Task-36: дефолтный per-request таймаут коротких API-вызовов (messages.send/docs.*) — мс.
 *  Прокинут в vk-io apiTimeout. */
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
  /** Task-36→41: per-request таймаут API-вызовов (прокинут в vk-io apiTimeout). */
  private readonly apiTimeoutMs: number;
  private readonly uploadTimeoutMs: number;
  /** Task-41: движок vk-io — API-слой (vk.api.*) + updates.long-poll. */
  private readonly vk: VK;
  /** Task-41: буфер нормализованных Inbound — подписки message_new/message_event пишут сюда,
   *  updates() демона = drain. Кап UPDATE_BUFFER_MAX (drop oldest + warn). */
  private readonly updateBuffer: Inbound[] = [];
  /** Task-41: graceful-stop флаг (stop()). */
  private stopped = false;
  /** Task-41: ленивый старт поллинга (первый updates()); ретрай старта не чаще раз в 5с. */
  private startPromise?: Promise<void>;
  private pollingStartedOk = false;
  private pollingFailedAt?: number;
  private pollingStartedAt = 0;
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
    this.apiTimeoutMs = opts.apiTimeoutMs ?? DEFAULT_API_TIMEOUT_MS;
    this.uploadTimeoutMs = opts.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;

    // Прокси: VK не блокируется, паттерн proxyEnv сохранён для единообразия с TG.
    // TODO(v1): ручной CONNECT-агент — пока только предупреждение; прямая отправка.
    if (this.proxyEnv && process.env[this.proxyEnv]) {
      this.warn(`proxyEnv "${this.proxyEnv}" задан, но прокси-маршрутизация в v1 не реализована — отправка напрямую.`);
    }

    // Task-41: движок vk-io. apiBaseUrl из opts.baseUrl (хвостовой '/' срезан — vk-io сам доклеивает
    // '/method'): мок-сервер тестов живёт на http://127.0.0.1:PORT/method и парсит form-urlencoded
    // тело vk-io (URLSearchParams) — DI-точка сохранена. pollingGroupId → Bots Long Poll внутри SDK.
    this.vk = new VK({
      token: this.token,
      pollingGroupId: Number.isFinite(gidNum) && gidNum !== 0 ? Math.trunc(gidNum) : undefined,
      apiVersion: API_VERSION,
      apiBaseUrl: this.baseUrl.replace(/\/+$/, ''),
      apiLimit: VK_API_LIMIT,
      // Сетевые сбои API-вызовов → мгновенный reject в свой retry-цикл sendMessageWithRetry
      // (раздельные бюджеты flood/network, R6#2), без внутренних повторов vk-io с задержкой apiWait.
      apiRetryLimit: 0,
      apiTimeout: this.apiTimeoutMs,
      // DI мок-сервера: http://-baseUrl требует http.Agent — дефолтный https.globalAgent node-fetch
      // реджектит http-URL (ERR_INVALID_PROTOCOL «Protocol http: not supported»). opts.agent приоритетен.
      // Каст: vk-io типизирует поле как https.Agent, но node-fetch принимает любой агент рантайма.
      agent: (opts.agent ?? (this.baseUrl.startsWith('http://') ? (new HttpAgent() as unknown as Agent) : undefined)),
    });
    // Task-41: ПОДПИСКА НА СЫРОЙ longpoll-апдейт. Прямые подписки vk.updates.on('message_new') не
    // годятся для mapUpdate: MessageContext.applyPayload полифиллит object апдейтов БЕЗ client_info
    // двойной обёрткой {message:{message:…}} — сырой объект теряется (проверено мок-прогоном).
    // PollingTransport биндит handleWebhookUpdate в момент startPolling() (наш поллинг ленивый —
    // стартует на первом updates()), поэтому подменяем метод раньше и кормим буфер СЫРЫМ апдейтом
    // (та же форма, что давал старый поллер → mapUpdate 1-в-1), пропуская вызов в оригинальный
    // dispatch vk-io (контексты/прочие middleware — для паритета).
    const updatesAny = this.vk.updates as unknown as {
      handleWebhookUpdate: (update: Record<string, any>) => Promise<void>;
      on: (ev: string, h: (e: unknown) => void) => void;
    };
    const baseHandleWebhookUpdate = updatesAny.handleWebhookUpdate.bind(this.vk.updates);
    updatesAny.handleWebhookUpdate = (update: Record<string, any>): Promise<void> => {
      try {
        if (update && typeof update === 'object' && typeof update.type === 'string') {
          this.enqueueRawUpdate(update);
        }
      } catch (err) {
        this.warn(`updates: ошибка нормализации апдейта — ${err instanceof Error ? err.message : String(err)}`);
      }
      return baseHandleWebhookUpdate(update);
    };
    // 'error'-событие transport/composer'а (вне типов контекстов — через cast; паттерн из спайка).
    updatesAny.on('error', (err) => this.warn(`updates error: ${err instanceof Error ? err.message : String(err)}`));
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

  /** R8#6/Task-41: graceful stop — останавливает vk-io updates-поллинг и grace-цикл drain'а. */
  stop(): void {
    this.stopped = true;
    try {
      void this.vk.updates.stop().catch((err: unknown) => this.warn(`updates.stop: ${String(err)}`));
    } catch {
      // транспорт уже остановлен / не стартовал — shutdown не должен висеть
    }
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
    let data: any;
    try {
      data = await this.apiCall('messages.markAsRead', { peer_id: String(peerId) });
    } catch (err) {
      const vkErr = this.asVkApiError(err);
      if (vkErr !== undefined) throw this.mapError(vkErr);
      throw err;
    }
    if (data && typeof data === 'object' && !Array.isArray(data) && data.error_code !== undefined) {
      throw this.mapError(data);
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
        // R26#3: mediaAnchor пишется ВСЕГДА при успешном медиа, но msgId результата берёт
        // textAnchor ?? mediaAnchor — т.е. якорь «срабатывает» только когда текстового не было.
        mediaAnchor = attResult.lastSent;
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

  /**
   * Task-41: drain внутреннего буфера Inbound. Поллинг ведёт vk-io (updates.polling): подписки
   * message_new/message_event нормализуют mapUpdate и кладут в буфер — здесь только выгребание.
   * `since` игнорируется (VK не имеет offset-семантики) — задокументировано.
   * Grace-окно DEFAULT_UPDATES_GRACE_MS после старта поллинга: первый a_check-цикл (getLongPollServer
   * + fetch lp-сервера через мок/сеть) мог ещё не вернуться — ждём первые апдейты до капа окна,
   * чтобы ранний drain не вернул [] при уже инъецированных апдейтах.
   */
  async updates(_since?: string | number): Promise<Inbound[]> {
    if (this.stopped) return [];
    await this.ensurePolling();
    while (
      this.updateBuffer.length === 0 &&
      !this.stopped &&
      Date.now() - this.pollingStartedAt < DEFAULT_UPDATES_GRACE_MS
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return this.updateBuffer.splice(0, this.updateBuffer.length);
  }

  /**
   * Task-41: ленивый старт поллинга vk-io (первый updates()). Ошибка старта (невалидный токен и т.п.)
   * — warn + ретрай не чаще раза в 5с (следующий updates()-цикл демона попробует снова).
   */
  private ensurePolling(): Promise<void> {
    if (this.stopped || this.pollingStartedOk) return Promise.resolve();
    const failedRecently = this.pollingFailedAt !== undefined && Date.now() - this.pollingFailedAt < 5000;
    if (this.startPromise !== undefined && !failedRecently) return this.startPromise;
    this.pollingStartedAt = Date.now();
    this.pollingFailedAt = undefined;
    this.startPromise = this.vk.updates
      .startPolling()
      .then(() => {
        this.pollingStartedOk = true;
      })
      .catch((err: unknown) => {
        this.pollingFailedAt = Date.now();
        this.warn(`updates polling не стартовала: ${err instanceof Error ? err.message : String(err)}`);
      });
    return this.startPromise;
  }

  /**
   * Task-41: сырой longpoll/webhook-апдейт → mapUpdate (маппинг 1-в-1 со старым поллером)
   * → allowlist-фильтр → буфер. Вызывается из подписок vk.updates; публичный шов pushRawUpdate()
   * — для тестов (детерминированная инъекция без lp-цикла).
   */
  private enqueueRawUpdate(update: any): void {
    const inbound = this.mapUpdate(update);
    if (inbound === null) return;
    if (!this.isAllowedPeer(inbound)) return;
    if (this.updateBuffer.length >= UPDATE_BUFFER_MAX) {
      const dropped = this.updateBuffer.splice(0, this.updateBuffer.length - UPDATE_BUFFER_MAX + 1);
      this.warn(`буфер updates переполнен (${UPDATE_BUFFER_MAX}) — отброшено ${dropped.length} старых апдейтов`);
    }
    this.updateBuffer.push(inbound);
  }

  /**
   * @internal (task-41) Шов для тестов/отладки: сырой апдейт ({type, object, …}) в тот же буфер,
   * что и poll-подписки (тот же mapUpdate + allowlist). Демон его НЕ вызывает.
   */
  pushRawUpdate(update: Record<string, any>): void {
    this.enqueueRawUpdate(update);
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
    try {
      await this.apiCall('messages.sendMessageEventAnswer', params);
    } catch (err) {
      const vkErr = this.asVkApiError(err);
      if (vkErr !== undefined) throw this.mapError(vkErr);
      throw err;
    }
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
    let data: any;
    try {
      data = await this.apiCall('docs.getById', { docs: `${ownerId}_${docId}` });
    } catch {
      return undefined;
    }
    if (!data || data.error_code !== undefined) return undefined;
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
   * Task-41: единая точка вызова VK API через vk-io (access_token/v=5.199/apiBaseUrl внутри SDK;
   * тело — form-urlencoded URLSearchParams — мок-сервер тестов его парсит, см. results-41 §3).
   * Возвращает развёрнутый response: vk-io сам снимает обёртку {response} реального VK и реджектит
   * обораченные ошибки {error:{error_code}} как APIError{code}; мок-сервер отвечает ПЛОСКИМИ
   * объектами без обёртки — они приходят resolved-value (error_code проверяется на месте вызывающим).
   */
  private async apiCall(method: string, params: Record<string, unknown>): Promise<any> {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) clean[key] = value;
    }
    return this.vk.api.call(method, clean);
  }

  /**
   * Task-41: VK API-ошибка из reject vk-io (APIError с числовым .code) → форма mapError;
   * сетевой сбой (без числового code) → undefined (отдельная ветка network-retry).
   */
  private asVkApiError(err: unknown): { error_code: number; error_msg: string } | undefined {
    if (err instanceof Error && typeof (err as unknown as { code?: unknown }).code === 'number') {
      return { error_code: (err as unknown as { code: number }).code, error_msg: err.message };
    }
    return undefined;
  }

  private async sendMessageWithRetry(params: Record<string, unknown>): Promise<any> {
    // R6#2: два РАЗДЕЛЬНЫХ счётчика ретраев с независимыми бюджетами/backoff-цепочками:
    //   - floodRetries — VK FloodControl (error_code 9), ожидание по retry_after (кап floodCapMs);
    //   - networkRetries — сетевые ошибки транспорта, экспоненциальный backoff (backoffDelay).
    // Счётчики не общие: сетевые ретраи не съедают flood-бюджет и наоборот.
    // Task-41: транспорт — vk.api через apiCall; формы ответа нормализуются ниже (live response / мок).
    let floodRetries = 0;
    let networkRetries = 0;
    for (;;) {
      let data: any; // успешный резолв apiCall
      let vkFailure: { error_code?: number; error_msg?: string; retry_after?: unknown } | undefined;
      let netErr: unknown;
      try {
        data = await this.apiCall('messages.send', params);
        // Нормализация форм: real-VK {response}/мок-плоские объекты. Мок может отдать ошибку БЕЗ
        // обёртки {error} (vk-io тогда резолвит плоский объект) — ловим error_code на resolved-value.
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          if (data.error_code !== undefined) {
            vkFailure = data as { error_code?: number; error_msg?: string; retry_after?: unknown };
            data = undefined;
          } else if ('response' in data) {
            data = data.response; // разворот плёночной/live-обёртки (мок-формы)
          }
        }
      } catch (err) {
        // VK API-ошибка (APIError vk-io: числовой code) — отдельная ветка от сетевых сбоев.
        const vkErr = this.asVkApiError(err);
        if (vkErr !== undefined) vkFailure = vkErr;
        else netErr = err;
      }
      if (vkFailure !== undefined) {
        if (vkFailure.error_code === 9) {
          // FloodControl → retry с бэкоффом; уважаем retry_after полностью (кап floodCapMs).
          // Примечание task-41: retry_after доходит ТОЛЬКО в плоской мок-форме — APIError vk-io
          // его теряет (real-VK оборачивает ошибку в {error}, vk-io реджектит без payload) → fallback
          // на backoff-базу. См. ограничения в results-41 §6.
          floodRetries += 1;
          if (floodRetries > this.maxFloodRetries) {
            throw new TgNotifierError('VALIDATION', `VK FloodControl после ${this.maxFloodRetries} retry: ${vkFailure.error_msg ?? ''}`);
          }
          const retryAfter = Number(vkFailure.retry_after ?? 0);
          const waitMs = Math.min(Math.max(this.backoffBaseMs, retryAfter * 1000), this.floodCapMs);
          this.log(`messages.send flood(9): sleep ${waitMs}ms (floodRetry ${floodRetries}/${this.maxFloodRetries})`);
          await this.sleepFn(waitMs);
          continue;
        }
        throw this.mapError(vkFailure);
      }
      if (netErr !== undefined) {
        // сетевая ошибка → свой backoff-счётчик + retry
        networkRetries += 1;
        if (networkRetries > this.maxNetworkRetries) {
          throw new TgNotifierError('VALIDATION', `VK messages.send network error after ${this.maxNetworkRetries} retries: ${String(netErr)}`);
        }
        const waitMs = this.backoffDelay(networkRetries);
        this.warn(`messages.send сетевая ошибка (${String(netErr)}): retry через ${waitMs}ms (networkRetry ${networkRetries}/${this.maxNetworkRetries})`);
        await this.sleepFn(waitMs);
        continue;
      }
      // R14 #4: 2xx с пустым телом / {"response": null} — явная валидация,
      // а не mapError «unknown VK error».
      if (data === null || data === undefined) {
        throw new TgNotifierError('VALIDATION', 'VK messages.send: пустой ответ VK.');
      }
      // Реальный VK возвращает id сообщения в `response` (число — vk-io уже развернул); мок — {message:{id}}.
      const id = typeof data === 'number'
        ? data
        : (data as any)?.message?.id ?? (data && typeof data === 'object' ? (data as any).response : undefined);
      if (id !== undefined && id !== null && String(id).trim() !== '') {
        return { message: { id } };
      }
      // 2xx-ответ без id (аномалия/сценарий мока no_msg_id) — валидационная ошибка, не mapError.
      throw new TgNotifierError('VALIDATION', 'VK messages.send: ответ без id сообщения.');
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
    let info: any;
    try {
      info = await this.apiCall('docs.getMessagesUploadServer', {
        group_id: this.groupId,
        ...(peerId !== undefined ? { peer_id: String(peerId) } : {}),
      });
    } catch (err) {
      const vkErr = this.asVkApiError(err);
      if (vkErr !== undefined) throw this.mapError(vkErr);
      throw err;
    }
    if (!info || (typeof info === 'object' && info.error_code !== undefined)) {
      throw this.mapError(info ?? {});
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
    let saved: any;
    try {
      saved = await this.apiCall('docs.save', {
        group_id: this.groupId,
        file,
        title: filename,
      });
    } catch (err) {
      const vkErr = this.asVkApiError(err);
      if (vkErr !== undefined) throw this.mapError(vkErr);
      throw err;
    }
    if (!saved || (typeof saved === 'object' && saved.error_code !== undefined)) {
      throw this.mapError(saved ?? {});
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
