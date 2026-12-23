export interface Button {
  label: string;
  /** Callback data; encoded as `a:<askId>:<data>` at send time. */
  data: string;
}

/** Task-32: описание исходящего вложения (локальный файл → канал).
 *  path резолвится от cwd демона; существование/читаемость валидируются в tools.ts
 *  ДО публикации, размерные лимиты — на стороне адаптера (TG ≤50MB, VK ≤100MB). */
export interface OutboundAttachment {
  /** Локальный файл (абс/относительный путь — resolve от cwd демона). */
  path: string;
  /** Подпись: TG ≤1024 символов (truncate+warn); VK — уходит в текст сообщения-подписи. */
  caption?: string;
  /** true → sendPhoto (TG multipart); VK v1 — все вложения через doc-пайплайн. */
  asImage?: boolean;
}

/** Outbound envelope: normalized agent → messenger message. */
export interface Outbound {
  text: string;
  buttons?: Button[];
  askId?: string;
  sessionKey: string;
  /** Target channels; empty/undefined → defaultChannels. */
  channels?: string[];
  /** Force file-mode regardless of threshold. */
  asFile?: boolean;
  /** Opening message caption `[agent-id | task]`; follow-ups use `#short`. */
  task?: string;
  shortId?: string;
  /** Task-27: override адресата получателя (TG chat_id / VK peer_id). Не задан →
   *  legacy-поведение: дефолтный таргет канала (chatId/peerId адаптера). Цепочка head'а
   *  берётся/двигается по тройке (sessionKey, channel, recipient). */
  recipient?: string | number;
  /** Task-32: исходящие вложения (после основного text-пути, каждое — отдельным
   *  сообщением цепочки reply_to=lastMsgId). Пустой text допустим, если attachments есть. */
  attachments?: OutboundAttachment[];
}

export type InboundFrom = 'agent' | 'user' | 'system';

/** Task-33: kind входящего медиа-вложения (паритет типов Bot API + VK attachments). */
export type InboundMediaKind = 'photo' | 'document' | 'voice' | 'video' | 'animation' | 'audio' | 'sticker';

/** Task-33: медиа из входящего апдейта (пользователь → агент). Источники:
 *  TG — file_id (getFile → file_path → скачивание, лимит ≤20MB);
 *  VK photo — прямой CDN url; VK doc — ссылка (ownerId, docId) через docs.getById. */
export interface InboundMedia {
  kind: InboundMediaKind;
  /** TG file_id (стабильный идентификатор getFile). */
  fileId?: string;
  /** VK photo: прямой HTTPS URL (sizes[].url макс. ширины). */
  url?: string;
  /** VK doc: владелец документа (docs.getById owner_id). */
  ownerId?: number;
  /** VK doc: id документа (docs.getById doc_id). */
  docId?: number;
  fileName?: string;
  mime?: string;
  sizeBytes?: number;
  caption?: string;
}

/** Inbound envelope: normalized messenger → daemon message. */
export interface Inbound {
  channel: string;
  chatId: string | number;
  msgId: string | number;
  replyToMsgId?: string | number;
  text?: string;
  /** Task-33: медиа входящего сообщения (фото/док/голосое…) — daemon скачивает ДО записи history. */
  media?: InboundMedia[];
  callbackData?: string;
  author?: string;
  /** Task-23: event_id апдейта message_event (VK) — для будущего sendMessageEventAnswer. */
  eventId?: string;
  /** Task-23: peer_id апдейта message_event (VK) — для будущего sendMessageEventAnswer. */
  peerId?: string | number;
  /** Task-30: id callback_query (TG inline-кнопка) — для answerCallbackQuery (гашение спиннера). */
  callbackQueryId?: string;
  /** Task-37: сообщение переслано (VK fwd_messages / TG forward_origin|forward_from|
   *  forward_sender_name). Daemon не учитывает fwd в ask label-match/head-логике. */
  forwarded?: boolean;
  /** Task-37: от кого переслано (VK from_id / TG forward_from.id либо forward_sender_name). */
  forwardFrom?: string | number;
}

export interface ChannelCapabilities {
  buttons: boolean;
  nativeReply: boolean;
  edit: boolean;
  reactions?: boolean;
  /** Max text length accepted by the network (chunker target). */
  textLimit: number;
  fileUpload: boolean;
}

export interface SendResult {
  msgId: string | number;
  /** Task-32: msgIds успешно отправленных сообщений-вложений (deliveredTo kind:'media'). */
  mediaMsgIds?: Array<string | number>;
  /** Task-32: per-attachment отказы (не найден/слишком большой/ошибка API) — в failures[]. */
  attachmentFailures?: string[];
}

export interface ChannelAdapter {
  readonly name: string;
  capabilities(): ChannelCapabilities;
  send(envelope: Outbound): Promise<SendResult>;
  updates(since?: string | number): Promise<Inbound[]>;
  /** R8#6: graceful stop — прервать in-flight long-poll (вызывается при shutdown демона). */
  stop?(): void;
  /** Task-26: read-receipt ack на канал-источник после успешной доставки агенту.
   * targetId = peer_id (VK) / chat_id (TG) входящего. Ошибки propagate'ятся вызывающему
   * (daemon ловит try/catch + warn, fire-and-forget — маршрутизацию не ломает). */
  markRead?(targetId: string | number): Promise<void>;
  /** Task-30: тех. ack на inline-callback — гасит клиентский спиннер «в обработке».
   * text ≤200 симв., БЕЗ parse_mode. Fire-and-forget на вызывающей стороне (daemon → warn). */
  answerCallbackQuery?(callbackQueryId: string, text?: string): Promise<void>;
  /** Task-30: скрыть/заменить inline-кнопки сообщения. emptyKeyboard=true (default) →
   * reply_markup {inline_keyboard: []} — кнопки исчезают (= визуальное «обработано»). */
  editMessageReplyMarkup?(chatId: string | number, messageId: string | number, emptyKeyboard?: boolean): Promise<void>;
  /** Task-33 (TG): getFile(file_id) → file_path (+file_size best-effort) для скачивания входящего медиа. */
  getFileRef?(fileId: string): Promise<{ filePath: string; sizeBytes?: number }>;
  /** Task-33 (TG): скачать файл по file_path из getFile (https://api.telegram.org/file/bot<token>/<path>). */
  downloadFile?(filePath: string): Promise<Buffer>;
  /** Task-33 (VK): docs.getById(owner_id, doc_id) → url документа или undefined (метод/права не дали URL). */
  resolveDocUrl?(ownerId: number, docId: number): Promise<string | undefined>;
}

/** Encode button callback data: `a:<askId>:<data>`. */
export function encodeCallbackData(askId: string, data: string): string {
  return `a:${askId}:${data}`;
}

/** Decode `a:<askId>:<data>` → {askId, data} or null. */
export function decodeCallbackData(callbackData: string): { askId: string; data: string } | null {
  const match = /^a:([^:]+):([\s\S]*)$/.exec(callbackData);
  if (!match) return null;
  return { askId: match[1] as string, data: match[2] as string };
}

export type ChannelName = string;