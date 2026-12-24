// test/mock-vk-api.mjs — мок VK Bots API (node:http, без внешних зависимостей).
// Эмулирует: groups.getLongPollServer, act=a_check (long-poll), messages.send,
// docs.getMessagesUploadServer + /upload (multipart), служебные /_inject /_log /_reset /_scenario.
// Принимает И JSON, И form-urlencoded тела (readJson парсит оба; реальное VK API —
// только form-urlencoded/query-параметры, см. flow-ai/task-17-vk-live.md).
import { createServer } from 'node:http';

export class MockVkApi {
  constructor() {
    this.server = null;
    this.port = 0;
    this.baseUrl = '';
    this.queue = []; // updates pending in long-poll queue
    this.log = []; // send log entries
    this.nextMsgId = 1000;
    this.nextTs = 1;
    this.nextCmid = 100;
    this.scenarios = { failed1: 0, failed2: 0, failed3: 0, flood: 0, drop: 0, no_msg_id: 0, response_null: 0, upload_no_server: 0, net_err: 0 };
    /** R14 #7: true → messages.send отвечает реальной live-формой {"response": <msg_id>} (число). */
    this.numericResponse = false;
    this.floodRetryAfter = 0;
    this.ownerId = 12345;
    /** Task-35: owner_id в ответе docs.save — по умолчанию this.ownerId; тесты задают
     * peer-кейс (напр. 60638058) и group-кейс (напр. -184236323). */
    this.docSaveOwnerId = null;
    this.docSeq = 1;
    this.fileSeq = 1;
    /** Task-33: сценарий docs.getById — 'url' | 'no_url' | 'error'. */
    this.docGetByIdMode = 'url';
    /** Task-41: true → messages.markAsRead отвечает обёрнутой ошибкой {error:{error_code:15}}. */
    this.markReadError = false;
    /** Task-33: имя раздаваемого файла /download/<name>. */
    this.downloadBytes = Buffer.from('mockvkmedia', 'utf8');
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.handle(req, res).catch((err) => {
          try {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error_code: 500, error_msg: String(err) }));
          } catch { /* socket already gone */ }
        });
      });
      this.server.on('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address();
        this.port = addr.port;
        this.baseUrl = `http://127.0.0.1:${this.port}`;
        resolve(this);
      });
    });
  }

  async close() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  // ---- test-facing helpers -------------------------------------------------

  injectUpdate(update) {
    this.queue.push(update);
  }

  /**
   * Task-21 «click_as_message»: клик по VK text-кнопке приходит как ОБЫЧНЫЙ message_new с
   * text=label. Task-23: кнопка теперь МОЖЕТ нести payload (JSON {"a","d"}) — если передан,
   * кладём его в message.message.payload (живая форма VK, results-22 §2/§5).
   */
  clickAsMessage({ label, payload = null, peerId = 60638058, fromId = 60638058, groupId = 184236323 } = {}) {
    const id = this.nextMsgId++;
    const cmid = this.nextCmid++;
    this.injectUpdate({
      group_id: groupId,
      type: 'message_new',
      object: {
        client_info: { button_actions: ['text'], keyboard: true, inline_keyboard: true },
        message: {
          date: Math.floor(Date.now() / 1000),
          from_id: fromId,
          id,
          out: 0,
          fwd_messages: [],
          conversation_message_id: cmid,
          text: label,
          ...(payload !== null && payload !== undefined ? { payload } : {}),
          peer_id: peerId,
          random_id: 0,
        },
      },
    });
    return id;
  }

  /**
   * Task-23 «event»: апдейт типа message_event (object.{user_id, peer_id, event_id, payload}) —
   * форма клика по кнопке из results-22 §3.
   */
  eventUpdate({ payload, userId = 60638058, peerId = 60638058, eventId = null, groupId = 184236323 } = {}) {
    const eid = eventId ?? `evt_${this.nextMsgId++}`;
    this.injectUpdate({
      group_id: groupId,
      type: 'message_event',
      object: {
        user_id: userId,
        peer_id: peerId,
        event_id: eid,
        payload,
        conversation_message_id: this.nextCmid++,
      },
    });
    return eid;
  }

  scenario(name, n = 1, opts = {}) {
    if (!(name in this.scenarios)) throw new Error(`unknown scenario: ${name}`);
    this.scenarios[name] += n;
    if (name === 'flood' && opts.retry_after !== undefined) {
      this.floodRetryAfter = Number(opts.retry_after);
    }
  }

  /**
   * Task-33: message_new с attachments (photo/doc/прочее). photoSizes — массив {w,h,url}
   * (по умолчанию — три размера, макс. url = /download/photo.jpg).
   */
  mediaMessage({ text = '', attachments = [], peerId = 60638058, fromId = 60638058, groupId = 184236323 } = {}) {
    const id = this.nextMsgId++;
    const sizes = [
      { type: 'm', w: 75, h: 56, url: `${this.baseUrl}/download/photo_s.jpg` },
      { type: 'o', w: 130, h: 97, url: `${this.baseUrl}/download/photo_m.jpg` },
      { type: 'x', w: 604, h: 452, url: `${this.baseUrl}/download/photo_x.jpg` },
    ];
    this.injectUpdate({
      group_id: groupId,
      type: 'message_new',
      object: {
        message: {
          date: Math.floor(Date.now() / 1000),
          from_id: fromId,
          id,
          out: 0,
          conversation_message_id: this.nextCmid++,
          text,
          ...(text !== '' ? {} : {}),
          peer_id: peerId,
          random_id: 0,
          attachments,
        },
      },
    });
    return { id, defaultPhotoSizes: sizes };
  }

  /** Task-33: готовый photo-attachment с дефолтными sizes (макс. w = последний). */
  photoAttachment(overrides = {}) {
    return {
      type: 'photo',
      photo: {
        id: this.docSeq++,
        owner_id: this.ownerId,
        sizes: [
          { type: 'm', w: 75, h: 56, url: `${this.baseUrl}/download/photo_s.jpg` },
          { type: 'x', w: 604, h: 452, url: `${this.baseUrl}/download/photo_x.jpg` },
        ],
        ...overrides,
      },
    };
  }

  /** Task-33: готовый doc-attachment ({owner_id, doc_id/id, title, ext, size}). */
  docAttachment({ docId = null, title = 'report.pdf', ext = 'pdf', size = 12345, ownerId = this.ownerId } = {}) {
    const id = docId ?? this.docSeq++;
    return { type: 'doc', doc: { id, owner_id: ownerId, title, ext, size, date: Math.floor(Date.now() / 1000), type: 2 } };
  }

  logEntries() {
    return [...this.log];
  }

  reset() {
    this.queue = [];
    this.log = [];
    this.scenarios = { failed1: 0, failed2: 0, failed3: 0, flood: 0, drop: 0, no_msg_id: 0, response_null: 0, upload_no_server: 0, net_err: 0 };
    this.numericResponse = false;
    this.floodRetryAfter = 0;
    this.docSaveOwnerId = null;
    this.markReadError = false;
  }

  // ---- internals -----------------------------------------------------------

  async handle(req, res) {
    const url = new URL(req.url, this.baseUrl || 'http://127.0.0.1');
    const path = url.pathname;

    if (path === '/_inject' && req.method === 'POST') {
      const body = await readJson(req);
      this.injectUpdate(body.update ?? body);
      return sendJson(res, 200, { ok: true });
    }

    if (path === '/_scenario' && req.method === 'POST') {
      const body = await readJson(req);
      this.scenario(body.name, body.n ?? 1, { retry_after: body.retry_after });
      return sendJson(res, 200, { ok: true });
    }

    if (path === '/_log' && req.method === 'GET') {
      return sendJson(res, 200, this.logEntries());
    }

    if (path === '/_reset' && req.method === 'POST') {
      this.reset();
      return sendJson(res, 200, { ok: true });
    }

    if (path === '/upload' && req.method === 'POST') {
      // упрощённый docs-upload: принимаем любой multipart. Task-35 live-факт (results-35):
      // актуальный API отвечает ТОЛЬКО {file} — сценарий upload_no_server эмулирует его.
      const raw = await readRaw(req);
      const fileId = this.fileSeq++;
      this.log.push({ type: 'upload', bytes: raw.length, file: `mock-file-${fileId}`, no_server: this.scenarios.upload_no_server > 0 });
      if (this.scenarios.upload_no_server > 0) {
        this.scenarios.upload_no_server -= 1;
        return sendJson(res, 200, { file: `mock-file-${fileId}` });
      }
      return sendJson(res, 200, { file: `mock-file-${fileId}`, server: 'mock-server', hash: 'mock-hash' });
    }

    // Task-35: docs.save {group_id, file, title} → {doc:{id, owner_id}} — живой метод
    // сохранения (docs.saveMessagesUpload умерла, error 3 «Unknown method»; results-35).
    // owner_id в ответе = docSaveOwnerId (peer-кейс или group-кейс — см. тесты).
    if (path === '/method/docs.save' && req.method === 'POST') {
      const body = await readJson(req);
      const docId = this.docSeq++;
      const ownerId = this.docSaveOwnerId ?? this.ownerId;
      const attachment = `doc${ownerId}_${docId}`;
      this.log.push({
        type: 'document',
        method: 'docs.save',
        content_type: String(req.headers['content-type'] ?? ''),
        api_version: body.v ?? null,
        file: body.file ?? null,
        title: body.title ?? null,
        group_id: body.group_id ?? null,
        doc_id: docId,
        owner_id: ownerId,
        attachment,
      });
      return sendJson(res, 200, { doc: { id: docId, owner_id: ownerId } });
    }

    // Task-35: мёртвый метод — эмулируем live-ответ error 3 «Unknown method» (results-35).
    if (path === '/method/docs.saveMessagesUpload' && req.method === 'POST') {
      return sendJson(res, 200, { error_code: 3, error_msg: 'Unknown method passed' });
    }

    // Task-33: раздача входящего медиа (прямые url фото/дока в апдейтах).
    if (path.startsWith('/download/') && req.method === 'GET') {
      const name = decodeURIComponent(path.slice('/download/'.length));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': this.downloadBytes.length });
      return res.end(this.downloadBytes);
    }

    // Task-33: docs.getById(owner_id, doc_id) → items[0].url. Режимы: url | no_url | error.
    if (path === '/method/docs.getById' && req.method === 'POST') {
      const body = await readJson(req);
      this.log.push({ type: 'docs_get_by_id', docs: body.docs ?? null });
      if (this.docGetByIdMode === 'error') {
        return sendJson(res, 200, { error_code: 15, error_msg: 'Access denied: community key' });
      }
      if (this.docGetByIdMode === 'no_url') {
        return sendJson(res, 200, { items: [{ id: 1, owner_id: this.ownerId, title: 'doc', ext: 'pdf' }] });
      }
      return sendJson(res, 200, {
        items: [{ id: 1, owner_id: this.ownerId, title: 'doc', ext: 'pdf', url: `${this.baseUrl}/download/report.pdf` }],
      });
    }

    if (path === '/lp' && req.method === 'GET') {
      return this.handleLongPoll(url, res);
    }

    if (path === '/method/groups.getLongPollServer' && req.method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 200, {
        server: `${this.baseUrl}/lp`,
        key: 'mockkey',
        ts: this.nextTs++,
        group_id: body.group_id ?? null,
      });
    }

    if (path === '/method/docs.getMessagesUploadServer' && req.method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 200, {
        upload_url: `${this.baseUrl}/upload`,
        group_id: body.group_id ?? null,
      });
    }

    if (path === '/method/messages.send' && req.method === 'POST') {
      return this.handleSendMessage(req, res);
    }

    // Task-26: messages.markAsRead (read-receipt ack после доставки агенту) — живая форма
    // community-токена: {response: 1}; setActivity ботам сообщества недоступен (error 5, live).
    if (path === '/method/messages.markAsRead' && req.method === 'POST') {
      const body = await readJson(req);
      this.log.push({
        type: 'mark_read',
        peer_id: body.peer_id ?? null,
        start_message_id: body.start_message_id ?? null,
        api_version: body.v ?? null,
        // Task-41: токен приходит в form-body от vk-io — логируем наличие/значение для тестов DI.
        access_token: body.access_token ?? null,
      });
      if (this.markReadError) {
        return sendJson(res, 200, { error: { error_code: 15, error_msg: 'Access denied' } });
      }
      return sendJson(res, 200, { response: 1 });
    }

    // Task-23: sendMessageEventAnswer (ответ на message_event) — логируем вызов адаптера.
    if (path === '/method/messages.sendMessageEventAnswer' && req.method === 'POST') {
      const body = await readJson(req);
      this.log.push({
        type: 'event_answer',
        event_id: body.event_id ?? null,
        user_id: body.user_id ?? null,
        peer_id: body.peer_id ?? null,
        event_data: body.event_data ?? null,
      });
      return sendJson(res, 200, { success: 1 });
    }

    return sendJson(res, 404, { error_code: 6, error_msg: `unknown endpoint ${path}` });
  }

  handleLongPoll(url, res) {
    // drop-сценарий: обрываем соединение без ответа
    if (this.scenarios.drop > 0) {
      this.scenarios.drop -= 1;
      res.socket?.destroy();
      return;
    }
    if (this.scenarios.failed2 > 0) {
      this.scenarios.failed2 -= 1;
      return sendJson(res, 200, { failed: 2 });
    }
    if (this.scenarios.failed1 > 0) {
      this.scenarios.failed1 -= 1;
      return sendJson(res, 200, { failed: 1, ts: this.nextTs++ });
    }
    if (this.scenarios.failed3 > 0) {
      // task-19: «слишком много апдейтов» — ответ с обновлённым ts, updates придут на повторе
      this.scenarios.failed3 -= 1;
      return sendJson(res, 200, { failed: 3, ts: this.nextTs++ });
    }
    const updates = this.queue.splice(0, this.queue.length);
    return sendJson(res, 200, {
      ts: this.nextTs++,
      updates: updates.map((u) => u),
    });
  }

  async handleSendMessage(req, res) {
    const body = await readJson(req);
    // Task-41: сетевой сбой транспорта — обрываем сокет до ответа (node-fetch vk-io реджектит;
    // APIWorker apiRetryLimit=0 → ошибка доходит до retry-цикла адаптера без внутренних повторов).
    if (this.scenarios.net_err > 0) {
      this.scenarios.net_err -= 1;
      req.socket?.destroy();
      return;
    }
    if (this.scenarios.flood > 0) {
      this.scenarios.flood -= 1;
      return sendJson(res, 200, { error_code: 9, error_msg: 'FloodControl', retry_after: this.floodRetryAfter });
    }
    if (this.scenarios.no_msg_id > 0) {
      this.scenarios.no_msg_id -= 1;
      return sendJson(res, 200, { message: { peer_id: body.peer_id, text: body.text } });
    }
    if (this.scenarios.response_null > 0) {
      // R14 #4: реальная аномалия — 2xx с {"response": null} (пустой ответ VK).
      this.scenarios.response_null -= 1;
      return sendJson(res, 200, { response: null });
    }
    // Реальный VK messages.send принимает поле `message` (live task-17); мок принимает оба имени.
    const textField = body.message ?? body.text ?? null;
    // task-19: проверяем парсинг keyboard JSON; логируем ok/parse_error (+ форму структуры).
    let keyboard = null;
    let keyboard_parse = null;
    let keyboard_shape = null;
    if (body.keyboard !== undefined && body.keyboard !== null) {
      try {
        keyboard = typeof body.keyboard === 'string' ? JSON.parse(body.keyboard) : body.keyboard;
        keyboard_parse = 'ok';
        keyboard_shape =
          keyboard && typeof keyboard.one_time === 'boolean' && Array.isArray(keyboard.buttons)
            ? 'valid'
            : 'invalid_structure';
      } catch {
        keyboard = body.keyboard;
        keyboard_parse = 'parse_error';
      }
    }
    const id = this.nextMsgId++;
    this.log.push({
      type: 'message',
      content_type: String(req.headers['content-type'] ?? ''),
      api_version: body.v ?? null,
      message_field: body.message !== undefined ? 'message' : body.text !== undefined ? 'text' : null,
      id,
      peer_id: body.peer_id,
      text: textField,
      reply_to: body.reply_to ?? null,
      keyboard,
      keyboard_parse,
      keyboard_shape,
      attachment: body.attachment ?? null,
      random_id: body.random_id ?? null,
    });
    // R14 #7: live-форма реального VK messages.send — {"response": <msg_id>} (число).
    if (this.numericResponse) {
      return sendJson(res, 200, { response: id });
    }
    return sendJson(res, 200, { message: { id, peer_id: body.peer_id, text: body.text } });
  }
}

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readRaw(req);
  if (raw.length === 0) return {};
  const ct = String(req.headers['content-type'] ?? '');
  if (ct.includes('application/json')) {
    try {
      return JSON.parse(raw.toString('utf8'));
    } catch {
      return {};
    }
  }
  // form-urlencoded fallback (URLSearchParams декодирует и '+' как пробел — как в реальном VK)
  const out = {};
  for (const [k, v] of new URLSearchParams(raw.toString('utf8'))) out[k] = v;
  return out;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body);
}
