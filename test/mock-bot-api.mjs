/**
 * Mock Telegram Bot API server (F2, flow-ai/mock-bot-api-spec.md).
 * Pure node:http — no external deps. Started by tests on an ephemeral port (0).
 *
 * Endpoints:
 *   GET  /bot<token>/getMe
 *   GET  /bot<token>/getUpdates?offset=&timeout=   (long-poll + offset semantics)
 *   POST /bot<token>/sendMessage                    (JSON or form-data)
 *   POST /bot<token>/sendDocument                   (multipart form-data)
 *   POST /bot<token>/sendPhoto                      (Task-32: multipart form-data; _log type=photo)
 *   POST /bot<token>/getFile              (Task-33: file_id → file_path; 'missing-*' → 404)
 *   GET  /file/bot<token>/<path>          (Task-33: выдача скачанного файла; content = `mockmedia:<path>`)
 *   POST /bot<token>/answerCallbackQuery  (Task-30: гашение спиннера; счётчик = _log type=callback_answer)
 *   POST /bot<token>/editMessageReplyMarkup (Task-30: скрытие кнопок; счётчик = _log type=markup_edit)
 *   POST /bot<token>/sendChatAction       (Task-26 read-receipt: логируется в _log)
 *   POST /_inject        { update }                 service (tests only)
 *   POST /_scenario      { name, n?, ms?, retry_after? }  429_once | drop_connections | slow | 502_once
 *   GET  /_log           JSON array of sent messages/documents/answers
 *   POST /_reset         clear queue + log + scenario + seq counters
 *
 * Any /bot<token>/... path is accepted (token not validated).
 */
import { createServer } from 'node:http';

const POLL_TICK_MS = 25;

/** Minimal multipart/form-data parser (boundary-based, binary-safe). */
function parseMultipart(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '');
  if (!m) return null;
  const boundary = `--${(m[1] ?? m[2]).trim()}`;
  const fields = {}; // name -> { value: string|Buffer, filename?: string }
  let pos = buf.indexOf(boundary);
  while (pos !== -1) {
    let start = pos + boundary.length;
    // terminator "--" or next boundary
    if (buf.slice(start, start + 2).toString() === '--') break;
    if (buf.slice(start, start + 2).toString() === '\r\n') start += 2;
    const end = buf.indexOf(boundary, start);
    if (end === -1) break;
    // part = headers \r\n\r\n body \r\n
    const part = buf.slice(start, end - 2); // strip trailing \r\n before boundary
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headText = part.slice(0, headerEnd).toString('utf8');
      const body = part.slice(headerEnd + 4);
      let name;
      let filename;
      for (const line of headText.split('\r\n')) {
        const cd = /content-disposition:[^;]*;\s*name="([^"]*)"/i.exec(line);
        if (cd) name = cd[1];
        const fn = /;\s*filename="([^"]*)"/i.exec(line);
        if (fn) filename = fn[1];
      }
      if (name !== undefined) fields[name] = filename !== undefined ? { value: body, filename } : { value: body.toString('utf8') };
    }
    pos = end;
  }
  return fields;
}

/** Collect request body into a Buffer. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function coerceFormValue(v) {
  // form-data/urlencoded values are strings: numeric-coerce TG-typed fields
  if (/^-?\d+$/.test(v)) return Number(v);
  if (v === 'true' || v === 'false') return v === 'true';
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/**
 * Start the mock server.
 * @returns {Promise<{baseUrl: string, port: number, close: () => Promise<void>}>}
 */
export async function startMockBot({ port = 0, registeredSizes } = {}) {
  /** @type {Array<Record<string, unknown>>} update queue (never auto-deleted) */
  const updates = [];
  /** @type {Array<Record<string, unknown>>} sendMessage/sendDocument/answer log */
  const log = [];
  let msgSeq = 0; // increments on every successful sendMessage/sendDocument
  let fileSeq = 0;
  let autoUpdateId = 1000;
  /** scenario state */
  let scenario = null; // { name: '429_once'|'drop_connections'|'slow'|'502_once', drops?: number, ms?: number, retryAfter?: number }
  let pending429 = false;
  let pending502 = false; // R5#4: транзиентный 502 для теста ретрая 5xx
  // Task-33: file_id → завышенный file_size для getFile (тесты лимита >20MB meta-only).
  const sizesMap = registeredSizes ?? new Map();

  const sendJson = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1`);
    const path = url.pathname;
    const method = req.method ?? 'GET';

    // ---- service endpoints (tests only) ----
    if (path === '/_inject' && method === 'POST') {
      const body = await readBody(req);
      const parsed = JSON.parse(body.toString('utf8'));
      const update = parsed.update;
      if (!update || typeof update !== 'object') return sendJson(res, 400, { ok: false, description: 'update required' });
      if (update.update_id === undefined) update.update_id = ++autoUpdateId;
      updates.push(update);
      return sendJson(res, 200, { ok: true, update_id: update.update_id });
    }
    if (path === '/_scenario' && method === 'POST') {
      const body = await readBody(req);
      const parsed = JSON.parse(body.toString('utf8'));
      const name = parsed.name;
      scenario = null;
      pending429 = false;
      pending502 = false;
      if (name === '429_once') {
        pending429 = true;
        scenario = { name, retryAfter: parsed.retry_after };
      } else if (name === '502_once') {
        pending502 = true;
        scenario = { name };
      } else if (name === 'drop_connections') {
        scenario = { name, drops: Number.isInteger(parsed.n) ? parsed.n : 1 };
      } else if (name === 'slow') {
        scenario = { name, ms: Number(parsed.ms) || 100 };
      }
      return sendJson(res, 200, { ok: true, scenario });
    }
    if (path === '/_log' && method === 'GET') {
      return sendJson(res, 200, log);
    }
    if (path === '/_reset' && method === 'POST') {
      updates.length = 0;
      log.length = 0;
      msgSeq = 0;
      fileSeq = 0;
      autoUpdateId = 1000;
      scenario = null;
      pending429 = false;
      pending502 = false;
      return sendJson(res, 200, { ok: true });
    }

    // Task-33: раздача скачиваемого файла — content детерминирован от пути (проверка байтов).
    const fileMatch = /^\/file\/bot[^/]+\/(.+)$/.exec(path);
    if (fileMatch && method === 'GET') {
      const relPath = decodeURIComponent(fileMatch[1]);
      const body = Buffer.from(`mockmedia:${relPath}`, 'utf8');
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
      return res.end(body);
    }

    // ---- bot API endpoints ----
    const botMatch = /^\/bot[^/]+\/(getMe|getUpdates|getFile|sendMessage|sendDocument|sendPhoto|answerCallbackQuery|editMessageReplyMarkup|sendChatAction)$/.exec(path);
    if (!botMatch) return sendJson(res, 404, { ok: false, description: `Not Found: ${path}` });
    const apiMethod = botMatch[1];

    // 'slow' scenario: delay before any response (bot methods only)
    if (scenario?.name === 'slow') await sleep(scenario.ms ?? 100);

    // 'drop_connections': drop first n getUpdates GETs (TCP close, no answer)
    if (apiMethod === 'getUpdates' && scenario?.name === 'drop_connections' && scenario.drops > 0) {
      scenario.drops -= 1;
      req.destroy();
      res.destroy();
      return;
    }

    // '502_once': первый bot-вызов отвечает транзиентным 502 (ретраится адаптером, R5#4)
    if (pending502 && (apiMethod === 'getUpdates' || apiMethod === 'sendMessage' || apiMethod === 'sendDocument' || apiMethod === 'sendPhoto')) {
      pending502 = false;
      return sendJson(res, 502, { ok: false, error_code: 502, description: 'Bad Gateway' });
    }

    // '429_once': first getUpdates/sendMessage returns 429 with retry_after
    if (pending429 && (apiMethod === 'getUpdates' || apiMethod === 'sendMessage')) {
      pending429 = false;
      const retryAfter = scenario?.retryAfter !== undefined ? Number(scenario.retryAfter) : 1;
      return sendJson(res, 429, {
        ok: false,
        error_code: 429,
        description: 'Too Many Requests',
        parameters: { retry_after: retryAfter },
      });
    }

    const body = method === 'GET' ? null : await readBody(req);
    const contentType = req.headers['content-type'] ?? '';

    if (apiMethod === 'getMe') {
      return sendJson(res, 200, { ok: true, result: { id: 123456789, is_bot: true, username: 'tg_notifier_mock_bot' } });
    }

    if (apiMethod === 'getUpdates' && method === 'GET') {
      const offset = Number(url.searchParams.get('offset') ?? '0') || 0;
      const timeoutSec = Number(url.searchParams.get('timeout') ?? '0') || 0;
      const deadline = Date.now() + timeoutSec * 1000;
      // long-poll: answer as soon as an update with update_id >= offset appears, else [] at timeout
      for (;;) {
        const ready = updates.filter((u) => (u.update_id ?? 0) >= offset);
        if (ready.length > 0) return sendJson(res, 200, { ok: true, result: ready });
        if (Date.now() >= deadline) return sendJson(res, 200, { ok: true, result: [] });
        await sleep(POLL_TICK_MS);
      }
    }

    // body parsing for POST bot methods
    let fields;
    if (body !== null && /multipart\/form-data/i.test(contentType)) {
      const parsed = parseMultipart(body, contentType);
      if (!parsed) return sendJson(res, 400, { ok: false, description: 'bad multipart' });
      fields = {};
      for (const [k, v] of Object.entries(parsed)) {
        fields[k] = v.filename !== undefined ? v : coerceFormValue(v.value);
      }
    } else if (body !== null && /application\/json/i.test(contentType)) {
      fields = JSON.parse(body.toString('utf8'));
    } else if (body !== null) {
      fields = Object.fromEntries(new URLSearchParams(body.toString('utf8')).entries());
      for (const k of Object.keys(fields)) fields[k] = coerceFormValue(fields[k]);
    } else {
      fields = Object.fromEntries(url.searchParams.entries());
      for (const k of Object.keys(fields)) fields[k] = coerceFormValue(fields[k]);
    }

    if (apiMethod === 'sendMessage') {
      const chatId = fields.chat_id;
      const text = fields.text;
      if (chatId === undefined || text === undefined) {
        return sendJson(res, 400, { ok: false, description: 'chat_id and text required' });
      }
      msgSeq += 1;
      const messageId = msgSeq;
      log.push({
        type: 'message',
        message_id: messageId,
        chat_id: chatId,
        text,
        reply_to_message: fields.reply_to_message ?? null,
        inline_keyboard: fields.reply_markup?.inline_keyboard ?? null,
        ts: Date.now(),
      });
      return sendJson(res, 200, {
        ok: true,
        result: { message_id: messageId, from: { id: 123456789, username: 'tg_notifier_mock_bot' }, chat: { id: chatId, type: 'supergroup' }, date: Math.floor(Date.now() / 1000), text },
      });
    }

    if (apiMethod === 'sendDocument') {
      const doc = fields.document;
      if (doc === undefined || !Buffer.isBuffer(doc.value)) {
        return sendJson(res, 400, { ok: false, description: 'document file required' });
      }
      msgSeq += 1;
      fileSeq += 1;
      const fileId = `mock-file-${fileSeq}`;
      const messageId = msgSeq;
      log.push({
        type: 'document',
        message_id: messageId,
        chat_id: fields.chat_id,
        file_id: fileId,
        filename: doc.filename ?? 'file.txt',
        size: doc.value.length,
        caption: fields.caption ?? null,
        reply_to_message: fields.reply_to_message ?? null,
        ts: Date.now(),
      });
      return sendJson(res, 200, {
        ok: true,
        result: { message_id: messageId, document: { file_id: fileId, file_name: doc.filename ?? 'file.txt' }, chat: { id: fields.chat_id } },
      });
    }

    // Task-32: sendPhoto — multipart photo + caption; счётчик тот же msgSeq + _log type='photo'.
    if (apiMethod === 'sendPhoto') {
      const photo = fields.photo;
      if (photo === undefined || !Buffer.isBuffer(photo.value)) {
        return sendJson(res, 400, { ok: false, description: 'photo file required' });
      }
      msgSeq += 1;
      fileSeq += 1;
      const fileId = `mock-file-${fileSeq}`;
      const messageId = msgSeq;
      log.push({
        type: 'photo',
        message_id: messageId,
        chat_id: fields.chat_id,
        file_id: fileId,
        filename: photo.filename ?? 'photo.jpg',
        size: photo.value.length,
        caption: fields.caption ?? null,
        reply_to_message: fields.reply_to_message ?? null,
        ts: Date.now(),
      });
      return sendJson(res, 200, {
        ok: true,
        result: { message_id: messageId, photo: [{ file_id: fileId, file_unique_id: fileId, width: 800, height: 600 }], chat: { id: fields.chat_id } },
      });
    }

    // Task-33: getFile — file_id → file_path. file_id 'missing-*' → 404 (getFile-ошибка сценарий).
    if (apiMethod === 'getFile') {
      const fileId = fields.file_id;
      if (typeof fileId !== 'string' || fileId === '') {
        return sendJson(res, 400, { ok: false, description: 'file_id required' });
      }
      if (fileId.startsWith('missing-')) {
        return sendJson(res, 404, { ok: false, error_code: 400, description: 'file id is invalid' });
      }
      log.push({ type: 'get_file', file_id: fileId, ts: Date.now() });
      const filePath = `photos/${fileId}.jpg`;
      const defaultSize = Buffer.byteLength(`mockmedia:${filePath}`);
      // тесты >20MB: registeredSizes[fileId] → getFile отдаёт завышенный file_size (лимит-сценарий)
      const fileSize = sizesMap.get(fileId) ?? defaultSize;
      return sendJson(res, 200, {
        ok: true,
        result: { file_id: fileId, file_unique_id: `${fileId}-uniq`, file_path: filePath, file_size: fileSize },
      });
    }

    if (apiMethod === 'answerCallbackQuery') {
      log.push({
        type: 'callback_answer',
        callback_query_id: fields.callback_query_id ?? null,
        text: fields.text ?? null,
        ts: Date.now(),
      });
      return sendJson(res, 200, { ok: true, result: true });
    }

    // Task-30: editMessageReplyMarkup — скрытие inline-кнопок после ответа. Счётчик вызовов:
    // фильтровать _log по type='markup_edit'.
    if (apiMethod === 'editMessageReplyMarkup') {
      const chatId = fields.chat_id;
      const messageId = fields.message_id;
      if (chatId === undefined || messageId === undefined) {
        return sendJson(res, 400, { ok: false, description: 'chat_id and message_id required' });
      }
      log.push({
        type: 'markup_edit',
        chat_id: chatId,
        message_id: messageId,
        inline_keyboard: fields.reply_markup?.inline_keyboard ?? null,
        ts: Date.now(),
      });
      return sendJson(res, 200, { ok: true, result: true });
    }

    // Task-26 read-receipt: sendChatAction('typing') — логируем вызов адаптера.
    if (apiMethod === 'sendChatAction') {
      log.push({
        type: 'chat_action',
        chat_id: fields.chat_id ?? null,
        action: fields.action ?? null,
        ts: Date.now(),
      });
      return sendJson(res, 200, { ok: true, result: true });
    }

    return sendJson(res, 404, { ok: false, description: 'unhandled' });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const address = server.address();
  const realPort = typeof address === 'object' && address !== null ? address.port : port;

  return {
    port: realPort,
    baseUrl: `http://127.0.0.1:${realPort}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}