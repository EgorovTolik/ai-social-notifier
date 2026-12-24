// src/daemon.ts — оркестрация демона: конфиг → адаптеры → registries → poll-лупы → MCP server.
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { effectiveAllowedIds, loadConfig, resolveConfigPath, type ChannelConfig, type TgNotifierConfig } from './config.js';
import type { ChannelAdapter, Inbound } from './channels/types.js';
import type { AskRecord } from './core/ask.js';
import { decodeCallbackData } from './channels/types.js';
import { TelegramAdapter } from './channels/telegram.js';
import { VkAdapter } from './channels/vk.js';
import { AskRegistry } from './core/ask.js';
import { CandidateStore } from './core/candidates.js';
import { ChainRegistry, parseChainKeyForKey } from './core/chain.js';
import { SessionRegistry } from './core/session.js';
import { HistoryStore, taskSlug, type HistoryEntry, type MediaRef } from './core/history.js';
import { MediaStore, defaultFetchBuffer, type MediaFetchOps } from './core/media.js';
import { randomBytes } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from './mcp/server.js';
import {
  createIntercomWakeSender,
  createWakeProbe,
  publishFanOut,
  writeHistoryEntries,
  type ToolsDeps,
  type Wake,
} from './mcp/tools.js';

export interface DaemonOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Таймаут длинного опроса TG (секунды) — для тестов. */
  pollTimeoutSec?: number;
  /** Задержка между итерациями poll-лупа (мс) — для тестов. */
  pollIntervalMs?: number;
  /** Переопределяет config.port (для тестов на эфемерном порту). */
  port?: number;
  /** Логгер/warn (для тестов). */
  log?: (line: string) => void;
  warn?: (line: string) => void;
  /** Инъекция wake-доставки (task-21 #6; тестируемо моком). Default: pi-intercom CLI sender. */
  wake?: Wake;
  /** Task-36: интервал heartbeat poll-лупов (мс). Default 300000 (5 минут); укорачивается в тестах. */
  heartbeatMs?: number;
  /** Task-36: порог «долгой тишины» между циклами poll-лупа (мс), после которого warn
   *  «poll resumed после Xs простоя». Default 60000. */
  resumeGapMs?: number;
}

/** Task-36: дефолтный интервал heartbeat poll-лупов (мс) — 5 минут. */
export const POLL_HEARTBEAT_MS = 300_000;
/** Task-36: дефолтный порог тишины между циклами (мс), после которого warn «resumed». */
export const POLL_RESUME_GAP_MS = 60_000;

/** Состояние heartbeat/stall-детекции одного poll-лупа (на канал). */
interface PollBeatState {
  cycles: number;
  updates: number;
  lastEnd: number | undefined;
  nextBeatAt: number;
}

/**
 * Task-36 (наблюдаемость, live-инцидент 23-12): heartbeat + stall-детекция poll-лупов.
 * Раз в heartbeatMs луп логирует `poll: <channel> ok (N апдейтов, M циклов)` — «тишина
 * 3 минуты» больше не непроверяема. При паузе между циклами больше resumeGapMs — warn
 * «poll resumed после Xs простоя» (первый цикл после зависания). Счётчикиheartbeat'а
 * сбрасываются после каждой строки (окно = интервал).
 */
export function createPollHeartbeat(opts: {
  log: (line: string) => void;
  warn: (line: string) => void;
  heartbeatMs?: number;
  resumeGapMs?: number;
  now?: () => number;
}) {
  const heartbeatMs = opts.heartbeatMs ?? POLL_HEARTBEAT_MS;
  const resumeGapMs = opts.resumeGapMs ?? POLL_RESUME_GAP_MS;
  const now = opts.now ?? Date.now;
  const states = new Map<string, PollBeatState>();
  return {
    /** Вызывается ПЕРЕД adapter.updates(): stall-детекция по паузе с конца предыдущего цикла. */
    onCycleStart(name: string): void {
      let st = states.get(name);
      if (st === undefined) {
        st = { cycles: 0, updates: 0, lastEnd: undefined, nextBeatAt: now() + heartbeatMs };
        states.set(name, st);
      }
      const t = now();
      if (st.lastEnd !== undefined && t - st.lastEnd > resumeGapMs) {
        opts.warn(`poll resumed (${name}) после ${Math.round((t - st.lastEnd) / 1000)}s простоя`);
      }
    },
    /** Вызывается сразу ПОСЛЕ успешного updates() (до обработки апдейтов). */
    onCycleEnd(name: string, updateCount: number): void {
      const st = states.get(name);
      if (st === undefined) return;
      st.cycles += 1;
      st.updates += updateCount;
      st.lastEnd = now();
      if (st.lastEnd >= st.nextBeatAt) {
        opts.log(`poll: ${name} ok (${st.updates} апдейтов, ${st.cycles} циклов)`);
        st.cycles = 0;
        st.updates = 0;
        st.nextBeatAt = st.lastEnd + heartbeatMs;
      }
    },
  };
}

export interface DaemonHandle {
  port: number;
  stateDir: string;
  close(): Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// R9#2/R11#2: warn-once по сессии об отсутствии shortId. Cap 1000 → при переполнении
// полная очистка (НЕ LRU-эвикция: warn для старых сессий может повториться, но память ограничена).
// Экспортировано для юнит-теста поведения warn-once/clear.
export const WARNED_NO_SHORTID_CAP = 1000;
export function noteNoShortIdWarn(
  warned: Set<string | undefined>,
  sessionKey: string | undefined,
  cap: number = WARNED_NO_SHORTID_CAP,
): boolean {
  if (sessionKey === undefined || warned.has(sessionKey)) return false;
  if (warned.size >= cap) warned.clear();
  warned.add(sessionKey);
  return true;
}

// ---------------------------------------------- inbound processing (task-21)

/** Контекст processInbound — всё замыкаемое состояние вынесено для юнит-тестов. */
export interface InboundContext {
  deps: ToolsDeps;
  /** R9#2: warn-once по сессии без shortId. */
  warnedNoShortId: Set<string | undefined>;
  log: (line: string) => void;
  warn: (line: string) => void;
  now?: () => number;
  /** Task-33: хранилище входящих медиа (downloads/meta/seen/TTL). Отсутствует в юнитах —
   *  media-скачивание тогда пропускается (warn-only контракт не нарушается). */
  media?: MediaStore;
}

/**
 * Task-33 §B: скачать входящие медиа ДО записи inbox/history (warn-only, не блокирует).
 * Операции канала берутся у адаптера (getFileRef/downloadFile/resolveDocUrl); ошибки каждого
 * элемента гасятся в meta-only ref внутри MediaStore.store.
 */
/** R25#4: общий бюджет скачивания входящих медиа на один апдейт (мс): N элементов ×
 *  per-item fetch-timeout раньше блокировали wake/history на десятки секунд.
 *  Не уложившийся элемент и остаток пачки → meta-only (warn), inbox/wake не ждут. */
export const MEDIA_DOWNLOAD_BUDGET_MS = 25_000;

const BUDGET_TIMEOUT = Symbol('media-download-budget');

export async function downloadInboundMedia(
  ctx: InboundContext,
  inbound: Inbound,
  sessionKey: string,
  budgetMs: number = MEDIA_DOWNLOAD_BUDGET_MS,
): Promise<MediaRef[] | undefined> {
  if (!inbound.media?.length) return undefined;
  if (ctx.media === undefined) {
    ctx.warn(`media (${inbound.channel}): хранилище downloads недоступно — пропуск скачивания (${inbound.media.length} шт.)`);
    return undefined;
  }
  const adapter = ctx.deps.adapters.get(inbound.channel);
  const ops: MediaFetchOps = {
    ...(adapter?.getFileRef !== undefined ? { tgGetFile: (id: string) => adapter.getFileRef!(id) } : {}),
    ...(adapter?.downloadFile !== undefined ? { tgDownload: (p: string) => adapter.downloadFile!(p) } : {}),
    ...(adapter?.resolveDocUrl !== undefined ? { vkDocUrl: (o: number, d: number) => adapter.resolveDocUrl!(o, d) } : {}),
    fetchBuffer: defaultFetchBuffer,
  };
  const refs: MediaRef[] = [];
  const deadline = Date.now() + Math.max(0, budgetMs);
  for (let i = 0; i < inbound.media.length; i++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      ctx.warn(`media (${inbound.channel}): бюджет ${budgetMs}мс исчерпан на ${i}/${inbound.media.length} элементов — остаток meta-only`);
      break;
    }
    // R25#5: idx — позиция элемента для fallback dedupe-ключа.
    const item = inbound.media[i];
    if (item === undefined) break;
    const storePromise = ctx.media.store(
      { sessionKey, channel: inbound.channel, msgId: inbound.msgId, item, idx: i },
      ops,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ref = await Promise.race([
        storePromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(BUDGET_TIMEOUT), remainingMs);
          timer.unref?.();
        }),
      ]);
      refs.push(ref);
    } catch (err) {
      if (err === BUDGET_TIMEOUT) {
        // store продолжает дописываться в фоне (meta/seen) — результат гонки не важен;
        // unhandled-rejection глушим, чтобы фоновое завершение не роняло процесс.
        storePromise.catch(() => {});
        ctx.warn(`media (${inbound.channel}/${item.kind}): элемент ${i + 1}/${inbound.media.length} не уложился в бюджет ${remainingMs}мс — meta-only, остаток пропущен`);
        break;
      }
      ctx.warn(`media (${inbound.channel}/${item.kind}): ${err instanceof Error ? err.message : String(err)} — meta-only`);
    } finally {
      clearTimeout(timer);
    }
  }
  return refs.length > 0 ? refs : undefined;
}

/** Task-33: текстовое представление media для wake/inbox (kind + localPath + caption). */
export function renderMediaLines(refs: MediaRef[]): string {
  return refs
    .map((m) => `📎 ${m.kind}${m.localPath !== undefined ? ` → ${m.localPath}` : ''}${m.caption !== undefined ? ` — ${m.caption}` : ''}`)
    .join('\n');
}

/**
 * Task-21 #6: fire-and-forget wake агенту после ответа пользователя. Не блокирует
 * handleInbound: синхронный throw и rejection гасятся warn'ом (деградация на tg_check).
 * Target: запись сессии sessionWakeName → config.wake.sessionName → sessionKey (#5).
 *
 * Task-26: onDelivered — колбэк успешной доставки агенту (resolve(true)/void от sender):
 * именно он триггерит read-receipt ack на канале источника. resolve(false) (wake
 * недоступен/ошибся — warn уже сделан sender'ом) и reject/throw → ack НЕ шлём.
 */
/** Task-38: ack-first инструкция в конце wake-текста — агент сначала отвечает пользователю. */
const WAKE_ACK_FIRST_INSTRUCTION =
  '\n⚡ Инструктаж: первым делом ответь пользователю через mcp tg_send (1–2 строки: что получил и за что взялся; долгая работа — скажи, когда будет результат), затем приступай.';

function fireUserWake(
  ctx: InboundContext,
  opts: { target: string; sessionKey: string; channel: string; text: string; askId?: string; onDelivered?: () => void },
): void {
  const sender = ctx.deps.wake.send;
  if (!sender) return;
  const truncated = (opts.text ?? '').slice(0, 200);
  // Task-38: в конец каждого wake — ack-first инструкция (wake по одному ask создаётся один раз — дедуп не нужен).
  const message = `tg-notifier: ответ пользователя (${opts.channel}) «${truncated}»${
    opts.askId ? ` [ask ${opts.askId}]` : ''
  } — вызови mcp tg_check/tg_history(session_to=${opts.sessionKey})${WAKE_ACK_FIRST_INSTRUCTION}`;
  try {
    void Promise.resolve(sender(opts.target, message))
      .then((res) => {
        if (res !== false && opts.onDelivered) opts.onDelivered();
      })
      .catch((err) =>
        ctx.warn(`wake send failed (${opts.target}): ${err instanceof Error ? err.message : String(err)}`),
      );
  } catch (err) {
    ctx.warn(`wake send threw (${opts.target}): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Task-26: read-receipt ack «прочитано» на КАНАЛЕ источника входящего ПОСЛЕ успешной
 * доставки агенту (wake ok). Гейт per-channel: config.channels.<name>.readReceipt
 * (default true). Приоритет: инъекция deps.markRead (тесты) → адаптер канала markRead().
 * Ошибка самого ack-вызова → warn 1 строка, маршрутизацию не ломает, retry нет
 * (fire-and-forget). Late-inbox без цепочки до сюда не доходит (wake не звался).
 */
function deliverReadReceipt(ctx: InboundContext, channel: string, inbound: Inbound): void {
  const chConfig = ctx.deps.config.channels[channel];
  if (chConfig?.readReceipt === false) return; // per-channel конфиг выключил ack
  const injected = ctx.deps.markRead;
  try {
    if (injected) {
      void Promise.resolve(injected(channel, inbound)).catch((err) =>
        ctx.warn(`read-receipt ${channel}: ${err instanceof Error ? err.message : String(err)}`),
      );
      return;
    }
    const adapter = ctx.deps.adapters.get(channel);
    if (!adapter?.markRead) return; // канал без read-receipt-возможности — тихий NO-OP
    void Promise.resolve(adapter.markRead(inbound.chatId)).catch((err) =>
      ctx.warn(`read-receipt ${channel}: ${err instanceof Error ? err.message : String(err)}`),
    );
  } catch (err) {
    ctx.warn(`read-receipt ${channel}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Task-27: recipient для движения head цепочки при ответе на ask.
 *
 * Task-28 #3: берём recipient из ask.publishedMsgIds — ТОЧНАЯ публикация по replyToMsgId,
 * иначе первая публикация канала — а НЕ ib.chatId входящего. Раньше reply от peer вне
 * recipients[] создавал «осиротевший» троичный ключ sk|ch|чужойPeer, который никогда не
 * читается отправками (они идут только по configured recipients) и мог выбраться при
 * tie-break lastActiveAt plain-атрибуции. Нет публикаций канала (legacy-ask / канал без
 * recipients) → undefined → legacy 2-сегментный ключ, поведение как до v5.
 */
function askHeadRecipient(ask: AskRecord, channel: string, inbound: Inbound): string | number | undefined {
  const pubs = ask.publishedMsgIds ?? [];
  if (inbound.replyToMsgId !== undefined) {
    const exact = pubs.find(
      (p) => p.channel === channel && (p.msgId === inbound.replyToMsgId || String(p.msgId) === String(inbound.replyToMsgId)),
    );
    if (exact !== undefined) return exact.recipient;
  }
  return pubs.find((p) => p.channel === channel)?.recipient;
}

/**
 * Task-30: тех. ack на inline-callback — СРАЗУ после успешного decode callbackData гасим
 * клиентский спиннер «в обработке» (answerCallbackQuery). Семантика ≠ read-receipt: это
 * протокольный ack, не «прочитано». Инъекция deps.tgAck (тесты) → иначе адаптер telegram.
 * Fire-and-forget: sync throw и reject гасятся warn'ом, маршрутизацию НЕ блокируют.
 */
const CALLBACK_ACK_TEXT = '✅';

function fireTgAck(ctx: InboundContext, inbound: Inbound): void {
  if (inbound.callbackQueryId === undefined) return; // не callback-апдейт (или другой канал) — нечего гасить
  const injected = ctx.deps.tgAck;
  try {
    if (injected) {
      void Promise.resolve(injected(inbound)).catch((err) =>
        ctx.warn(`tg-ack: ${err instanceof Error ? err.message : String(err)}`),
      );
      return;
    }
    const adapter = ctx.deps.adapters.get('telegram');
    if (!adapter?.answerCallbackQuery) return; // адаптер без возможности ack — тихий NO-OP
    void Promise.resolve(adapter.answerCallbackQuery(inbound.callbackQueryId!, CALLBACK_ACK_TEXT)).catch((err) =>
      ctx.warn(`tg-ack: ${err instanceof Error ? err.message : String(err)}`),
    );
  } catch (err) {
    ctx.warn(`tg-ack: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Task-30: скрыть inline-кнопки ask'а во ВСЕХ опубликованных TG-сообщениях после закрытия
 * ask'а (known-published): msgIds из ask.publishedMsgIds (channel=telegram) + legacy
 * ask.channelMsgIds.telegram (дедуп по String(msgId)). VK не трогаем — one_time скрывает
 * клавиатуру сам. Ошибка edit каждого сообщения → warn, continue (message deleted и т.п.).
 */
async function hideTgAskButtons(ctx: InboundContext, ask: AskRecord): Promise<void> {
  const adapter = ctx.deps.adapters.get('telegram');
  if (!adapter?.editMessageReplyMarkup) return; // канал не настроен / адаптер без edit — NO-OP
  // Default-chat TG-канала: нормализованные recipients[0].id → legacy chatId конфига.
  const chCfg = ctx.deps.config.channels['telegram'] as ChannelConfig | undefined;
  const defChat: string | number | undefined =
    Array.isArray(chCfg?.recipients) && chCfg.recipients.length > 0
      ? chCfg.recipients[0]?.id
      : typeof chCfg?.chatId === 'string' || typeof chCfg?.chatId === 'number'
        ? (chCfg.chatId as string | number)
        : undefined;
  const seen = new Set<string>();
  const targets: Array<{ chatId: string | number; msgId: string | number }> = [];
  const push = (chatId: string | number | undefined, msgId: string | number): void => {
    // recipient публикации → default-chat конфига → warn+пропуск (адрес unknown — не угадываем).
    const resolved = chatId ?? defChat;
    if (resolved === undefined) {
      ctx.warn(`hide-buttons: ask ${ask.askId} msg ${msgId} без recipient/chatId — пропуск`);
      return;
    }
    // R25/«дедуп по chatId»: ключ = chatId:msgId — TG message_id уникальны ВНУТРИ чата,
    // а dual/multi-recipient публикация может дать одинаковые числовые id в разных чатах.
    const key = `${resolved}:${msgId}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ chatId: resolved, msgId });
  };
  for (const pub of ask.publishedMsgIds ?? []) {
    if (pub.channel === 'telegram') push(pub.recipient, pub.msgId);
  }
  // Legacy-asks (до publishedMsgIds): channelMsgIds.telegram. Когда publishedMsgIds ЕСТЬ —
  // legacy-ветку пропускаем: recordPublication дублирует channelMsgIds[last]=msgId, и
  // повторный push с defChat дал бы лишний edit того же msgId в чужой чат.
  if ((ask.publishedMsgIds?.length ?? 0) === 0) {
    const legacy = ask.channelMsgIds['telegram'];
    if (legacy !== undefined) push(defChat, legacy);
  }
  for (const t of targets) {
    try {
      await adapter.editMessageReplyMarkup(t.chatId, t.msgId);
    } catch (err) {
      ctx.warn(`hide-buttons: editMessageReplyMarkup (msg ${t.msgId}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Task-37: маркер «переслано» в history-записи (и, следом, в tg_check.inbox[]).
 * Прямые user-записи в processInbound (обе ветки: ответ на ask и plain-inbox).
 */
function forwardFields(inbound: Inbound): Pick<HistoryEntry, 'forwarded' | 'forwardFrom'> {
  return inbound.forwarded === true
    ? { forwarded: true, ...(inbound.forwardFrom !== undefined ? { forwardFrom: inbound.forwardFrom } : {}) }
    : {};
}

/**
 * Оркестрация входящего (экспортировано для юнит-тестов task-21): callbackData → replyTo →
 * VK button-label match → plain-inbox. После закрытия ask'а или записи plain-inbox — wake.
 *
 * Task-37: пересланное сообщение (Inbound.forwarded) НЕ считается ответом на ask —
 * label-match и reply-матчинг его пропускают; head reply-цепочки fwd тоже не двигает.
 * Callback-ветка (payload внутри форварда — редкий случай) обрабатывается как обычно.
 */
export async function processInbound(ctx: InboundContext, inbound: Inbound): Promise<void> {
  const { deps } = ctx;
  const { sessions, asks, chain, history, adapters } = deps;
  const now = ctx.now?.() ?? Date.now();
  const channel = inbound.channel;
  let answerAskId: string | undefined;
  let answerText = '';
  let labelMatched = false;

  if (inbound.callbackData !== undefined) {
    const decoded = decodeCallbackData(inbound.callbackData);
    if (decoded) {
      answerAskId = decoded.askId;
      answerText = decoded.data;
      // Task-30: спиннер гасим СРАЗУ после успешного decode — до зеркал/history/wake и
      // независимо от исхода маршрутизации (late-inbox тоже получает ack).
      fireTgAck(ctx, inbound);
    }
  }
  // Task-37: пересланное — не ответ на ask (reply-матчинг пропускаем).
  if (answerAskId === undefined && inbound.replyToMsgId !== undefined && inbound.forwarded !== true) {
    const ask = asks.findByMsgId(inbound.replyToMsgId);
    if (ask) {
      answerAskId = ask.askId;
      answerText = inbound.text ?? '';
    }
  }
  // Task-21 #2c: VK text-кнопка приходит как message_new с text=label → матчим по ПЕНДИНГОВОЙ
  // кнопке ask'а на этом канале (sessionOk: у сессии есть цепочка этого канала).
  // R16#5: label-матч сужён до канала vk — в TG реальный клик = callbackData (inline-кнопка),
  // а ручной ввод текста, случайно равного label, не должен закрывать ask.
  // Task-37: fwd-сообщение с ↪️-текстом (случайно равным label) тоже не закрывает ask.
  if (
    answerAskId === undefined &&
    channel === 'vk' &&
    inbound.forwarded !== true &&
    inbound.text !== undefined &&
    inbound.text.trim() !== ''
  ) {
    const match = asks.findByButtonLabel(channel, inbound.text, {
      // Task-27: цепочка может храниться тройным ключом (session|channel|recipient).
      sessionOk: (sk) => chain.has(sk, channel),
    });
    if (match) {
      answerAskId = match.askId;
      // user-visible текст = label кнопки (живая форма task-21); data — полезная нагрузка матча.
      answerText = match.label;
      labelMatched = true;
    }
  }

  if (answerAskId !== undefined) {
    let sessionKey: string | undefined;
    try {
      const ask = asks.get(answerAskId);
      sessionKey = ask.sessionTo;
      const record = sessions.get(sessionKey);
      // R9#2: у записи нет shortId (state-dir mismatch / registry reset) — не молча "#?", а warn раз на сессию
      if (!record?.shortId && noteNoShortIdWarn(ctx.warnedNoShortId, sessionKey)) {
        ctx.warn(`mirror: сессия "${sessionKey}" без shortId — подпись зеркала откатится на fallback адаптера`);
      }
      // Task-33: входящие медиа скачиваем ДО зеркал/history (warn-only).
      const mediaRefs = await downloadInboundMedia(ctx, inbound, sessionKey);
      const slug = taskSlug(record?.task ?? '');
      const otherChannels = [...adapters.keys()].filter((c) => c !== channel);
      const mirrored: string[] = [];

      // зеркало ответа пользователя в остальные каналы
      for (const other of otherChannels) {
        try {
          const res = await publishFanOut(deps, {
            sessionKey,
            // R8#2: прокидываем shortId сессии — подпись зеркала совпадает с веткой (#short, не #?)
            ...(record ? { shortId: record.shortId } : {}),
            text: `👤 ${inbound.author ?? 'user'}: ${answerText}`,
            header: false,
            channels: [other],
          });
          if (res.messageIds[other] !== undefined) mirrored.push(other);
        } catch (err) {
          ctx.warn(`mirror в ${other} не удался: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      history.write(slug, answerAskId, {
        ts: now,
        channel,
        from: 'user',
        text: answerText,
        // R16#2: message_event несёт event_id, а не числовой id сообщения — пишем eventIds.
        ...(inbound.eventId !== undefined ? { eventIds: [inbound.eventId] } : { msgIds: [inbound.msgId] }),
        ...(mirrored.length > 0 ? { mirrored } : {}),
        // Task-33: media user-записи (readers терпят отсутствие поля).
        ...(mediaRefs !== undefined ? { media: mediaRefs } : {}),
        // Task-37: маркер «переслано» (виден и в tg_check.inbox[] — те же поля).
        ...forwardFields(inbound),
      });

      // первый ответ закрывает ask (late-ответы — просто inbox)
      let closedAsk = false;
      try {
        asks.answer(ask.askId, now);
        closedAsk = true;
        if (labelMatched) {
          ctx.log(`ask ${ask.askId} answered via VK button-label match (${channel})`);
        } else {
          ctx.log(`ask ${ask.askId} answered inbound (${channel})`);
        }
      } catch {
        ctx.log(`ask ${ask.askId} уже закрыт/таймаут — late-ответ записан в историю`);
      }

      // R16#2: message_event (VK button-click) имеет event_id, НЕ являющийся id сообщения в
      // цепочке — двигать head reply-цепочки таким id нельзя (испортит порядок reply_to).
      // Task-27: head следующего сообщения берётся из тройного ключа получателя входящего
      // (когда у сессии есть троичные ключи канала; иначе — legacy 2-сегментный).
      if (inbound.eventId === undefined) {
        // Task-28 #3: head — по recipient'у публикации ask'а (см. askHeadRecipient), не ib.chatId.
        chain.nextHead(sessionKey, channel, inbound.msgId, askHeadRecipient(ask, channel, inbound));
      }

      // Task-21 #6: wake после закрытия ask'а (fire-and-forget, не блокирует).
      // Task-26: после успешной доставки агенту — ack «прочитано» на канале источника.
      if (closedAsk) {
        // Task-30: known-published — кнопки TG-сообщений ask'а прячем (late-inbox: asks.answer
        // уже бросил → closedAsk=false → edit НЕ зовём; кнопок там давно нет).
        await hideTgAskButtons(ctx, ask);
        fireUserWake(ctx, {
          target: record?.sessionWakeName || deps.config.wake.sessionName || sessionKey,
          sessionKey,
          channel,
          text: answerText,
          askId: ask.askId,
          onDelivered: () => deliverReadReceipt(ctx, channel, inbound),
        });
      }
    } catch (err) {
      ctx.warn(`inbound для ask ${answerAskId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }

  // plain inbound без привязки к ask → последняя активная цепочка этого канала.
  // Task-27: кандидаты по ключу «sessionKey|channel*» (2-сегментный legacy ИЛИ троичный
  // sessionKey|channel|recipient); most-recent wins по lastActiveAt сессии; head следующего
  // сообщения берётся из triple ключа найденного кандидата.
  let best: { sessionKey: string; recipient?: string; lastActiveAt: number } | undefined;
  for (const [key] of Object.entries(chain.all())) {
    const parsed = parseChainKeyForKey(key, channel);
    if (!parsed) continue;
    const rec = sessions.get(parsed.sessionKey);
    if (!rec) continue;
    if (!best || rec.lastActiveAt > best.lastActiveAt) {
      best = { sessionKey: parsed.sessionKey, ...(parsed.recipient !== undefined ? { recipient: parsed.recipient } : {}), lastActiveAt: rec.lastActiveAt };
    }
  }
  if (!best) {
    ctx.log(`plain inbound (${channel}) не привязан ни к одной цепочке — пропущен`);
    return;
  }
  const record = sessions.get(best.sessionKey);
  const slug = taskSlug(record?.task ?? '');
  const conversationId = `inbound_${now.toString(36)}_${randomBytes(3).toString('hex')}`;
  // Task-33: входящие медиа скачиваем ДО записи inbox/history (warn-only).
  const mediaRefs = await downloadInboundMedia(ctx, inbound, best.sessionKey);
  history.write(slug, conversationId, {
    ts: now,
    channel,
    from: 'user',
    text: inbound.text ?? '',
    // R16#2: event_id вместо msgIds — см. комментарий в ветке ответа на ask.
    ...(inbound.eventId !== undefined ? { eventIds: [inbound.eventId] } : { msgIds: [inbound.msgId] }),
    // Task-33: media user-записи (readers терпят отсутствие поля).
    ...(mediaRefs !== undefined ? { media: mediaRefs } : {}),
    // Task-37: маркер «переслано» (виден и в tg_check.inbox[] — те же поля).
    ...forwardFields(inbound),
  });
  // R16#2: message_event не двигает head цепочки (event_id ≠ id сообщения; см. выше).
  // Task-27: head берётся из тройного ключа-кандидата (best.recipient); legacy-ключ — 2-сегментный.
  // Task-28 #3: fallback на ib.chatId УБРАН — reply/plain от peer вне recipients[] больше не
  // создаёт осиротевший троичный ключ; best.recipient уже взят из ключа самой цепочки.
  // Task-37: пересланное сообщение head цепочки тоже не двигает (fwd — не ответ на ask).
  if (inbound.eventId === undefined && inbound.forwarded !== true) {
    chain.nextHead(best.sessionKey, channel, inbound.msgId, best.recipient);
  }

  // Task-21 #6: wake после записи plain-inbox (fire-and-forget).
  // Task-26: после успешной доставки агенту — ack «прочитано» на канале источника.
  // Task-33: медиа-only входящее — в wake-текст добавляем media-строки (kind → localPath).
  const wakeText =
    inbound.text !== undefined && inbound.text.trim() !== ''
      ? inbound.text
      : mediaRefs !== undefined
        ? renderMediaLines(mediaRefs)
        : (inbound.text ?? '');
  fireUserWake(ctx, {
    target: record?.sessionWakeName || deps.config.wake.sessionName || best.sessionKey,
    sessionKey: best.sessionKey,
    channel,
    text: wakeText,
    onDelivered: () => deliverReadReceipt(ctx, channel, inbound),
  });
}

function buildAdapters(
  config: TgNotifierConfig,
  chain: ChainRegistry,
  candidates: CandidateStore,
  stateDir: string,
  opts: DaemonOptions,
): Map<string, ChannelAdapter> {
  const adapters = new Map<string, ChannelAdapter>();
  const env = opts.env ?? process.env;
  const filesDir = join(stateDir, 'files');
  const thresholdChars = config.largeMessageAsFile.thresholdChars;
  const fileModeEnabled = config.largeMessageAsFile.enabled;
  const log = opts.log ?? ((l: string) => console.log(`[daemon] ${l}`));
  const warn = opts.warn ?? ((l: string) => console.warn(`[daemon] ${l}`));
  // Task-27 (captureIds): хук кандидата — запись в candidates.json + warn при первом появлении.
  const candidateHook = (channel: string) =>
    (peerId: string | number, text?: string): void => {
      if (candidates.record(channel, peerId, text)) {
        warn(`кандидат ID: ${peerId} (${channel}) — первое входящее вне allowlist; добавь в allowedIds после проверки${text ? `: «${text.slice(0, 120)}»` : ''}`);
      }
    };

  for (const [name, ch] of Object.entries(config.channels)) {
    if (!ch?.enabled) continue;
    // Task-27: unify allowlist — union allowedChats/allowedPeerIds/allowedIds; пусто → принимаются все.
    const allowed = effectiveAllowedIds(ch as ChannelConfig);
    const allowedArg = allowed.length > 0 ? allowed : undefined;
    // Task-27: captureIds — bootstrap-запись не-allowlisted входящих вместо молчаливого drop.
    const onUnknownPeer = (ch as ChannelConfig).captureIds === true ? candidateHook(name) : undefined;
    try {
      if (name === 'telegram') {
        const token = typeof ch.token === 'string' && ch.token.trim() !== '' ? ch.token : env.TG_NOTIFIER_BOT_TOKEN?.trim();
        const chatId = ch.chatId as string | number | undefined;
        const hasRecipients = Array.isArray(ch.recipients) && ch.recipients.length > 0;
        if (!token) {
          warn(`telegram: токен не задан (конфиг канала telegram.token или env TG_NOTIFIER_BOT_TOKEN) — канал пропущен`);
          continue;
        }
        if (chatId === undefined && !hasRecipients) {
          warn(`telegram: chatId/recipients не заданы в конфиге канала telegram — канал пропущен`);
          continue;
        }
        adapters.set(
          name,
          new TelegramAdapter({
            ...(token ? { token } : {}),
            baseUrl: typeof ch.baseUrl === 'string' && ch.baseUrl.trim() !== '' ? ch.baseUrl : undefined,
            chatId,
            allowedChats: allowedArg,
            ...(onUnknownPeer ? { onUnknownPeer } : {}),
            textLimit: ch.textLimit ?? 4096,
            proxyEnv: typeof ch.proxyEnv === 'string' ? ch.proxyEnv : undefined,
            stateDir,
            filesDir,
            thresholdChars,
            fileModeEnabled,
            pollTimeoutSec: opts.pollTimeoutSec,
            // Task-27: тройной ключ цепочки — recipient прокидывается из envelope.
            chainHead: (sk, recipient) => chain.current(sk, 'telegram', recipient),
            setChainHead: (sk, msgId, recipient) => chain.nextHead(sk, 'telegram', msgId, recipient),
            log: (l) => log(`telegram: ${l}`),
            warn: (l) => warn(`telegram: ${l}`),
            env,
          }),
        );
      } else if (name === 'vk') {
        let token = typeof ch.token === 'string' && ch.token.trim() !== '' ? ch.token : undefined;
        // Незаданная env-ссылка остаётся литералом "env:NAME" (ленивое разворачивание конфига):
        // пропускаем канал с внятным warn, демон продолжает работать без этого канала.
        if (token?.startsWith('env:')) {
          warn(`vk: env-переменная ${token.slice(4)} не задана — канал пропущен`);
          continue;
        }
        const groupId = ch.groupId as string | number | undefined;
        if (!token || groupId === undefined || String(groupId).trim() === '') {
          warn(`vk: token/groupId не заданы в конфиге канала vk — канал пропущен`);
          continue;
        }
        adapters.set(
          name,
          new VkAdapter({
            groupId,
            ...(typeof ch.peerId === 'string' || typeof ch.peerId === 'number' ? { peerId: ch.peerId } : {}),
            token,
            allowedPeerIds: allowedArg,
            ...(onUnknownPeer ? { onUnknownPeer } : {}),
            textLimit: ch.textLimit ?? 4000,
            // Task-25: режим клавиатуры VK (default чат+one_time с автоскрытием; true — legacy inline).
            inlineKeyboard: typeof ch.inlineKeyboard === 'boolean' ? ch.inlineKeyboard : false,
            baseUrl: typeof ch.baseUrl === 'string' && ch.baseUrl.trim() !== '' ? ch.baseUrl : undefined,
            chain,
            filesDir,
            thresholdChars,
            fileModeEnabled,
            log: (l) => log(`vk: ${l}`),
            warn: (l) => warn(`vk: ${l}`),
          }),
        );
      } else {
        warn(`канал "${name}": неизвестный тип канала — пропущен`);
      }
    } catch (err) {
      warn(`канал "${name}": не удалось создать адаптер (${err instanceof Error ? err.message : String(err)}) — пропущен`);
    }
  }
  return adapters;
}

export async function startDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
  const env = opts.env ?? process.env;
  const configPath = opts.configPath ?? resolveConfigPath(env);
  const config = loadConfig(configPath, env);
  const stateDir = config.stateDir;
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(stateDir, 'files'), { recursive: true });

  const log = opts.log ?? ((l: string) => console.log(`[daemon] ${l}`));
  const warn = opts.warn ?? ((l: string) => console.warn(`[daemon] ${l}`));

  const sessions = new SessionRegistry(stateDir);
  const asks = new AskRegistry(stateDir);
  // Task-27: default-recipient канала (первый normalized recipient) — миграция legacy
  // 2-сегментных ключей chains.json на троичный формат v2.
  const defaultRecipients: Record<string, string> = {};
  for (const [name, ch] of Object.entries(config.channels)) {
    const first = Array.isArray(ch?.recipients) && ch.recipients.length > 0 ? ch.recipients[0] : undefined;
    if (first) defaultRecipients[name] = String(first.id);
  }
  const chain = new ChainRegistry(stateDir, { defaultRecipients, warn: (l) => warn(`chain: ${l}`) });
  // Task-27 (captureIds): хранилище кандидатов registration-allowlist (state candidates.json).
  // Task-28 #6: warn о ротации капа идёт через логгер демона.
  const candidates = new CandidateStore(stateDir, { warn: (l) => warn(l) });
  const history = new HistoryStore(stateDir, config.historyDir);
  // Task-33: хранилище входящих медиа + TTL-sweep при старте (удаляет файлы старше
  // mediaTtlDays + их meta/seen-записи; warn со счётчиком — внутри store'а).
  const mediaStore = new MediaStore(stateDir, { warn: (l) => warn(`media: ${l}`) });
  try {
    mediaStore.sweepTtl(config.mediaTtlDays);
  } catch (err) {
    warn(`media: TTL-sweep не удался (${err instanceof Error ? err.message : String(err)}) — продолжаем`);
  }
  // Task-21 #5/#6: wake = probe + sender. Дефолтный sender спавнит pi-intercom CLI (5с таймаут,
  // warn-only); opts.wake — инъекция для тестов.
  const wakeProbe = createWakeProbe(config, env);
  const defaultWakeSender = createIntercomWakeSender({
    probe: wakeProbe,
    ...(config.wake.intercomCli ? { cli: config.wake.intercomCli } : {}),
    env,
    warn,
  });
  const wake: Wake = { ...wakeProbe, ...(opts.wake ?? { send: defaultWakeSender.send }) };
  const adapters = buildAdapters(config, chain, candidates, stateDir, opts);

  const deps: ToolsDeps = {
    config,
    sessions,
    asks,
    chain,
    history,
    adapters,
    wake,
    stateDir,
    candidates,
  };

  const pollIntervalMs = opts.pollIntervalMs ?? 1000;
  const pollState = { stopped: false };
  // Task-36: heartbeat poll-лупов + warn после долгой тишины (>resumeGapMs между циклами).
  const pollBeat = createPollHeartbeat({
    log,
    warn,
    ...(opts.heartbeatMs !== undefined ? { heartbeatMs: opts.heartbeatMs } : {}),
    ...(opts.resumeGapMs !== undefined ? { resumeGapMs: opts.resumeGapMs } : {}),
  });
  // R9#2/R11#2: warn-once по сессии без shortId — см. noteNoShortIdWarn (cap 1000 → clear, не LRU).
  const warnedNoShortId = new Set<string | undefined>();

  // -------------------------------- inbound handling
  const inboundCtx: InboundContext = { deps, warnedNoShortId, log, warn, media: mediaStore };
  async function handleInbound(inbound: Inbound): Promise<void> {
    await processInbound(inboundCtx, inbound);
  }

  async function pollLoop(): Promise<void> {
    while (!pollState.stopped) {
      for (const [name, adapter] of adapters) {
        if (pollState.stopped) break;
        pollBeat.onCycleStart(name);
        try {
          const inbounds = await adapter.updates();
          pollBeat.onCycleEnd(name, inbounds.length);
          for (const ib of inbounds) await handleInbound(ib);
        } catch (err) {
          warn(`${name}: updates error — ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (pollState.stopped) break;
      await defaultSleep(pollIntervalMs);
    }
  }

  const pollPromise = pollLoop().catch((err) => warn(`poll-loop died: ${String(err)}`));

  // -------------------------------- HTTP + MCP endpoint
  // R8#7: URL-base использует тот же port, что и listen.
  const effectivePort = opts.port ?? config.port;
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${effectivePort}`);
      if (url.pathname !== '/mcp') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      const method = req.method ?? 'GET';
      let parsedBody: unknown;
      if (method === 'POST' || method === 'DELETE') {
        // R8#5: быстрый отказ по content-length до чтения тела
        const declaredLength = Number(req.headers['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
          respondBodyTooLarge(res, req);
          return;
        }
        let raw: Buffer;
        try {
          raw = await readBody(req, MAX_BODY_BYTES);
        } catch (err) {
          if (err instanceof BodyTooLargeError) {
            respondBodyTooLarge(res, req);
            return;
          }
          throw err;
        }
        if (raw.length > 0) {
          try {
            parsedBody = JSON.parse(raw.toString('utf8'));
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid JSON body' }));
            return;
          }
        }
      }
      // stateless per-request: новый McpServer + transport на каждый запрос
      const server = createMcpServer(deps);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      warn(`MCP request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error' }));
      }
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(effectivePort, '127.0.0.1', () => resolve());
    });
  } catch (err) {
    // Порт занят: гасим уже запущенные poll-адаптеры, иначе второй экземпляр
    // briefly поллит getUpdates/long-poll и конфликтует с первым (TG 409).
    pollState.stopped = true;
    for (const adapter of adapters.values()) adapter.stop?.();
    await Promise.race([
      pollPromise.catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, CLOSE_POLL_GRACE_MS).unref?.()),
    ]);
    throw err;
  }
  const address = httpServer.address();
  const port = typeof address === 'object' && address !== null ? address.port : effectivePort;

  log(`MCP endpoint на http://127.0.0.1:${port}/mcp (stateless)`);

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    pollState.stopped = true;
    // R8#6: прерываем in-flight long-poll адаптеров — close не должен ждать ~30-40с.
    for (const adapter of adapters.values()) adapter.stop?.();
    // ждём poll-луп максимум CLOSE_POLL_GRACE_MS (abort должен разблокировать updates() сразу)
    await Promise.race([
      pollPromise.catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, CLOSE_POLL_GRACE_MS).unref?.()),
    ]);
    // SSE/keep-alive соединения могут держать сервер открытым — закрываем их явно
    (httpServer as { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    sessions.save();
    asks.save();
    chain.save();
  }

  return { port, stateDir, close };
}

/** Максимальный размер тела HTTP-запроса к /mcp (1 MiB). */
const MAX_BODY_BYTES = 1024 * 1024;
/** Grace на завершение poll-лупа после abort in-flight long-poll (мс). */
const CLOSE_POLL_GRACE_MS = 2000;

/**
 * R9#1: сначала честный 413 клиенту (writeHead + end с телом), затем destroy запроса.
 * Обратный порядок для chunked-тела без content-length давал бы клиенту ECONNRESET вместо статуса.
 */
function respondBodyTooLarge(res: ServerResponse, req: IncomingMessage): void {
  const payload = Buffer.from(JSON.stringify({ error: `body too large (max ${MAX_BODY_BYTES} bytes)` }));
  res.writeHead(413, { 'content-type': 'application/json', 'content-length': String(payload.length) });
  res.end(payload);
  // destroy соединения после flush ответа — клиент гарантированно получает статус
  res.on('finish', () => req.destroy());
}

class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`body too large (max ${maxBytes} bytes)`);
    this.name = 'BodyTooLargeError';
  }
}

function readBody(req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflowed = false;
    req.on('data', (c: Buffer) => {
      // R9#1: при превышении не destroy здесь — ответ 413 шлётся вызывающей стороной до destroy
      if (overflowed) return;
      size += c.length;
      if (size > maxBytes) {
        overflowed = true;
        reject(new BodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
