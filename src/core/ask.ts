import { randomBytes } from 'node:crypto';
import { TgNotifierError } from './errors.js';
import { atomicWriteJson, loadJsonOrThrow, stateFile } from './persist.js';

export type AskState = 'pending' | 'answered' | 'timeout';

export interface AskButton {
  label: string;
  data: string;
}

export interface AskRecord {
  askId: string;
  sessionTo: string;
  state: AskState;
  /** channel → msgId of the ask's messages in that channel. */
  channelMsgIds: Record<string, string | number>;
  /**
   * Task-21: кнопки аска'а {label,data} — VK text-кнопки приходят как message_new с
   * text=label (payload'а нет), поэтому ответ матчится по label ПЕНДИНГОВОЙ кнопки.
   * Опционально: старые asks.json без этого поля остаются совместимыми.
   */
  buttons?: AskButton[];
  /** Task-27: все публикации ask'а по получателям (fan-out recipients[]): reply на ЛЮБОЕ
   *  из этих сообщений матчится через findByMsgId. channelMsgIds хранит последний msgId канала. */
  publishedMsgIds?: Array<{ channel: string; recipient?: string | number; msgId: string | number }>;
  createdAt: number;
  timeoutAt?: number;
  answeredAt?: number;
}

/** Результат label-матча кнопки (task-21 #2c): user-visible текст = label, data — полезная нагрузка. */
export interface ButtonLabelMatch {
  askId: string;
  label: string;
  data: string;
}

export type AskMap = Record<string, AskRecord>;

export function newAskId(): string {
  return `ask_${randomBytes(8).toString('hex')}`;
}

export class AskRegistry {
  private asks: AskMap = {};
  private readonly filePath: string;

  constructor(stateDir: string) {
    this.filePath = stateFile(stateDir, 'asks.json');
    this.load();
  }

  load(): void {
    const data = loadJsonOrThrow<AskMap>(this.filePath, 'Ask Registry');
    this.asks = data ?? {};
  }

  /** Atomic persist: tmp + rename. */
  save(): void {
    atomicWriteJson(this.filePath, this.asks);
  }

  get(askId: string): AskRecord {
    const record = this.asks[askId];
    if (!record) throw new TgNotifierError('ASK_NOT_FOUND', `Ask "${askId}" не найден.`);
    return record;
  }

  has(askId: string): boolean {
    return askId in this.asks;
  }

  all(): AskMap {
    return { ...this.asks };
  }

  listBySession(sessionTo: string): AskRecord[] {
    return Object.values(this.asks).filter((a) => a.sessionTo === sessionTo);
  }

  create(
    sessionTo: string,
    opts?: { timeoutAt?: number; now?: number; buttons?: AskButton[] },
  ): AskRecord {
    const now = opts?.now ?? Date.now();
    let askId = newAskId();
    while (askId in this.asks) askId = newAskId();
    const record: AskRecord = {
      askId,
      sessionTo,
      state: 'pending',
      channelMsgIds: {},
      createdAt: now,
      ...(opts?.buttons && opts.buttons.length > 0 ? { buttons: opts.buttons } : {}),
      ...(opts?.timeoutAt !== undefined ? { timeoutAt: opts.timeoutAt } : {}),
    };
    this.asks[askId] = record;
    this.save();
    return record;
  }

  /** Record where the ask was published in a channel. */
  setChannelMsgId(askId: string, channel: string, msgId: string | number): void {
    const record = this.get(askId);
    record.channelMsgIds[channel] = msgId;
    this.save();
  }

  /** Task-27: фиксация публикации ask'а у конкретного получателя (тройной ключ).
   *  Дублирует channelMsgIds[channel]=msgId (последний получатель) + полная история в publishedMsgIds. */
  recordPublication(askId: string, pub: { channel: string; recipient?: string | number; msgId: string | number }): void {
    const record = this.get(askId);
    record.channelMsgIds[pub.channel] = pub.msgId;
    (record.publishedMsgIds ??= []).push({ ...pub });
    this.save();
  }

  /**
   * Task-21 #2c: label-матч кнопки VK. Текст входящего (trim) сравнивается с label
   * ПЕНДИНГОВЫХ кнопок ask'ов, опубликованных в указанном канале (channelMsgIds включает
   * канал). candidates сужаются opts.sessionOk (например «есть цепочка этого канала»);
   * при нескольких совпадениях побеждает самый свежий createdAt.
   */
  findByButtonLabel(
    channel: string,
    text: string,
    opts?: { sessionOk?: (sessionTo: string) => boolean },
  ): ButtonLabelMatch | null {
    const trimmed = text.trim();
    if (trimmed === '') return null;
    const candidates = Object.values(this.asks)
      .filter((a) => a.state === 'pending')
      .filter((a) => a.buttons !== undefined && a.buttons.length > 0)
      .filter((a) => a.channelMsgIds[channel] !== undefined)
      .filter((a) => opts?.sessionOk === undefined || opts.sessionOk(a.sessionTo))
      .sort((x, y) => y.createdAt - x.createdAt);
    for (const ask of candidates) {
      for (const b of ask.buttons ?? []) {
        if (b.label.trim() === trimmed) return { askId: ask.askId, label: b.label, data: b.data };
      }
    }
    return null;
  }

  /** Resolve an inbound msgId → ask (any channel/recipient), else null. */
  findByMsgId(msgId: string | number): AskRecord | null {
    for (const ask of Object.values(this.asks)) {
      for (const id of Object.values(ask.channelMsgIds)) {
        if (id === msgId || String(id) === String(msgId)) return ask;
      }
      // Task-27: reply на сообщение ЛЮБОГО получателя fan-out'а (кроме последнего — он в channelMsgIds).
      for (const pub of ask.publishedMsgIds ?? []) {
        if (pub.msgId === msgId || String(pub.msgId) === String(msgId)) return ask;
      }
    }
    return null;
  }

  answer(askId: string, now: number = Date.now()): AskRecord {
    const record = this.get(askId);
    if (record.state !== 'pending') {
      throw new TgNotifierError('VALIDATION', `Ask "${askId}" уже в состоянии "${record.state}".`);
    }
    record.state = 'answered';
    record.answeredAt = now;
    this.save();
    return record;
  }

  timeout(askId: string, now: number = Date.now()): AskRecord {
    const record = this.get(askId);
    if (record.state !== 'pending') {
      throw new TgNotifierError('VALIDATION', `Ask "${askId}" уже в состоянии "${record.state}".`);
    }
    record.state = 'timeout';
    this.save();
    return record;
  }

  /** Overdue pending asks (for the daemon timer). */
  overduePending(now: number = Date.now()): AskRecord[] {
    return Object.values(this.asks).filter(
      (a) => a.state === 'pending' && a.timeoutAt !== undefined && a.timeoutAt <= now,
    );
  }
}