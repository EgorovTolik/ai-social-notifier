# tg-notifier — универсальный MCP-мост «агенты ↔ мессенджер»

Статус: дизайн v4 (обсуждение, без кода). Дата: 23-12-2026.

## Идея

Внешний **универсальный и переносимый MCP-сервер** для отчётов и двусторонних вопросов
через мессенджер(ы). Внешние агенты пользуются им из своих консольных сессий по
указаниям **skill'а**:

1. Агент отправляет итоговый отчёт или вопрос пользователю через MCP-инструменты
   (fan-out во все настроенные каналы: Telegram сейчас, VK planned).
2. После отправки агент **останавливается**.
3. Пользователь отвечает штатным Reply / inline-кнопкой в **любом** из каналов.
4. Ответ доставляется агенту (пробуждение) **и зеркалится в остальные каналы**,
   чтобы цепочка диалога в каждом канале оставалась валидной историей.
5. Вся переписка каждого обращения хранится в **History Store**; сам чат — тоже журнал.

## Архитектура

```
 pi-сессия A ─┐
 pi-сессия B ─┼─ mcp.json url ─▶ ┌─────────────── tg-notifier daemon ──────────────┐
 любой агент ─┘   (MCP HTTP)     │  MCP endpoint /mcp (bind 127.0.0.1)             │
                                 │  tools: tg_send / tg_ask / tg_check / ...      │
                                 │  ┌──────────── Channel Layer ──────────────┐   │
                                 │  │ ChannelAdapter: send/updates/capabilities│   │
                                 │  │  TelegramAdapter (Bot API, proxy)   ✅v1 │   │
                                 │  │  VkAdapter (vk.com/bots)              🔜 │   │
                                 │  │  …расширяемо                           │   │
                                 │  │ Outbound Pipeline:                     │   │
                                 │  │  chunking по лимитам сети + reply-chain │   │
                                 │  │  (опц. отправка большим текстом файлом) │   │
                                 │  │ Thread Chain Registry:                 │   │
                                 │  │  (session|channel) → lastMsgId          │   │
                                 │  └─────────────────────────────────────────┘   │
                                 │  Session Registry: session_id → {task, shortId} │
                                 │  Ask Registry: msg_id(каналы) → ask/state       │
                                 │  History Store: history/<slug>/<ask_id>.jsonl   │
                                 │  Wake Dispatcher: intercom | webhook | poll     │
                                 └─────────────────────────────────────────────────┘
                                       ▲ TG / VK                         ▼ ответ там же
```

Демон + Streamable HTTP; v1 — localhost only; один поллер updates на канал.

## Абстракция каналов

Нормализованные модели:

```
Outbound:  { text, buttons?, askId, sessionKey, channels? }
Inbound:   { channel, chatId, msgId, replyToMsgId?, text?, callbackData?, author? }
```

`ChannelAdapter`: `send(envelope) → {msgId}`, `updates(since) → Inbound[]`,
`capabilities()` — buttons / native-reply / edit / **textLimit** / **fileUpload**.

Конфиг:

```json
{
  "channels": {
    "telegram": { "enabled": true, "chatId": -100…, "allowedChats": [-100…], "proxyEnv": "TELEGRAM_PROXY", "textLimit": 4096 },
    "vk":       { "enabled": false, "groupId": 0, "token": "env:VK_TOKEN", "textLimit": 4000 }
  },
  "defaultChannels": ["telegram"],
  "largeMessageAsFile": { "enabled": true, "thresholdChars": 8000 }
}
```

### Fan-out и зеркаление ответа (двусторонний)

- Агентский ask/send → публикация во все активные каналы.
- Ответ пользователя **в любом канале** → wake агенту + **mirror-пост в остальные каналы**
  того же ask'а (цепочка «ответ от пользователя» видна везде).
- Первый ответ закрывает ask; поздние/поздние ответы — как обычно (late).

## Reply-цепочки (threading) внутри единого чата

Цель: в одном чату по переходу Reply складывается **отдельная ветка диалога на каждую
агентскую сессию/ask**, а не сплошная лента.

Механизм:
- Thread Chain Registry: ключ `(sessionKey, channel) → lastMsgId`.
- Каждое исходящее сообщение агента публикуется **reply-на последнее сообщение цепочки**
  (от самого агента через mcp или от пользователя в этой ветке).
- Входящие сообщения пользователя, дотянувшиеся до цепочки по reply_to, двигают head.
- Чанки большого сообщения цепочатся друг за другом (chunk N — reply на chunk N−1).
- Inbound без reply_to и без активного ask → inbox/late (см. краевые случаи).

## Формат подписей сообщений

Чтобы не раздувать бабл:
- **Первое (открывающее) сообщение** ask'а — полная форма:
  `[agent-id | task]` + текст (task — суть задачи агента, 2–3 строки).
- **Дальнейшие сообщения** той же цепочки — короткий идентификатор:
  `#<short>` (3–4 символа, генерируется из session/ask при создании, напр. `#a3f`,
  коллизии — суффиксом). Визуально: `#a3f …текст…`.
- Короткий id живёт в Session Registry; агент его не запрашивает — проставляет демон.

## Атрибут `task` (протокол первой отправки)

`task` — короткое описание задачи агентской сессии (2–3 строки, только суть).

- В Tool schema **не required** (schema не блокирует вызов), но:
  **протокол (server instructions + skill) обязывает**: при первой отправке агент либо
  сам генерирует `task`, либо получает от mcp ошибку-инструкцию сгенерировать описание.
- Если первая отправка сессии пришла без `task` → isError с текстом вида:
  > Отсутствует описание задачи. Сгенерируй атрибут `task`: 2–3 строки, только суть —
  > чем занята эта агентская сессия и о чём запрос. Пользователь увидит его в первом
  > сообщении как заголовок ветки диалога. Пример:
  > `task="tg-notifier: проектируем MCP-мост pi↔Telegram, выбор wake-канала"`.
- После первой успешной отправки `task` хранится в Session Registry; повторная передача —
  обновление описания. При смене задачи агент передаёт новый `task` явно.

##生命周期 «вопрос ↔ ответ»

1. Агент вызывает `tg_ask(text, session_to, task?, buttons?, timeout_s?)` (первый раз —
   с task или после ошибки-инструкции).
2. Демон: валидация → публикация во все каналы (открывающее сообщение + reply-chain) →
   Ask/History/Registry записи → ответ `{message_ids, history, short_id}` — без блокировки.
3. Агент по skill'у останавливается.
4. Ответ (Reply-текст или кнопка) в любом канале → Inbound → Ask Registry → запись в
   историю → wake (`pi-intercom send --to`) + mirror в остальные каналы.
5. Агент читает ответ (`tg_history` при необходимости) и продолжает.

Краевые случаи: рестарт демона (реестры/история персистентны; поздний ответ — reinject);
таймаут ask (агента будят «нет ответа»); late-reply на закрытый ask — inbox с ask_id;
fan-out: первый ответ закрывает ask (зеркало уже отправлено).

## MCP API (tools)

| Tool | Параметры | Описание |
|---|---|---|
| `tg_send` | `text`, `session_to?`, `task?`, `channels?`, `to?`, `as_file?`, `attachments?` | Отчёт/уведомление (fan-out, chunking, вложения). Возвращает message_ids, deliveredTo, history |
| `tg_ask` | `text`, `session_to`, `task?`, `buttons?: [{label,data}]`, `timeout_s?`, `channels?`, `to?`, `attachments?` | Вопрос; ответ — wake-каналом |
| `tg_check` | `session_to?` | Inbox: накопленные ответы/команды |
| `tg_history` | `ask_id?` / `session_to?` | История переписки из History Store |
| `tg_status` | — | Каналы (connected/latency), asks, агенты, wake-каналы |
| `tg_react` / `tg_reply_to` | phase 2 | Реакции; явный ответ на сообщение |

Buttons (v1): inline-кнопки под сообщением ask'а, `{label, data}`, callbackData кодирует
`ask_id` (`a:<id>:<data>`). Free-text reply принимается **всегда** — кнопки лишь ускоряют
типовые ответы («A»/«B»/«Пропустить»). Кнопки опциональны у адаптера (VK иначе рисует).

### TG buttons (task-30, решение owner'а 23-12-2026)

Клиент TG крутит спиннер «в обработке», пока бот не ответит на callback; inline-кнопки
висят под сообщением навсегда. Два фикса:

1. **Гашение спиннера**: СРАЗУ после успешного decode `callbackData` (до зеркал/history/wake,
   независимо от исхода маршрутизации) daemon зовёт `answerCallbackQuery(callback_query_id,
   text='✅')` — тех. ack клиента (≠ read-receipt «прочитано» из task-26). Adapter режет text
   до 200 симв., без parse_mode; ошибки → warn, маршрутизацию не блокируют (fire-and-forget;
   инъекция `deps.tgAck` для тестов).
2. **Скрытие кнопок после ответа**: при закрытии ask'а по callback/label/replyTo daemon
   зовёт `editMessageReplyMarkup(chat_id, message_id, {inline_keyboard: []})` на ВСЕХ
   опубликованных TG-сообщениях ask'а (msgIds из `publishedMsgIds` channel=telegram +
   legacy `channelMsgIds.telegram`, дедуп) — known-published. Late-inbox (ask уже закрыт) →
   edit НЕ зовётся. Ошибка edit каждого сообщения → warn (message deleted и т.п.), continue.
   VK-сторона не тронута — `{inline:false, one_time:true}` скрывает клавиатуру сама (task-25).

Inbound с TG callback_query несёт `callbackQueryId` (pomимо `callbackData`/chatId/msgId/user).
Мок (mock-bot-api) логирует оба метода в `_log` (`callback_answer` / `markup_edit`) — счётчики
для assert'ов.

### VK buttons (payload-путь основной, label-match fallback; task-21/task-23/task-25)

Факты из живого ресёрча (flow-ai/results-22-vk-keyboard-callback.md): text-кнопки VK УЖЕ
поддерживают **payload** — JSON-строку ≤255 символов в фигурных скобках `{...}`. При клике
payload приходит в `message_new.message.payload`. VkAdapter кладёт в payload
`{"a":"<askId>","d":"<data>"}` (askId берётся из `envelope.askId`, который daemon/tools
прокидывает для tg_ask) и декодирует его обратно во внутренний формат `a:<askId>:<data>`
→ `Inbound.callbackData` — **основной путь** ответа. Legacy-строка `a:<id>:<data>` в payload
тоже принимается. Невалидный/чужой payload — молча ignore.

**Автоскрытие клавиатуры после клика (task-25)** — live-факты owner'а (GL-production,
23-12-2026): `{inline:true, one_time:true}` → **error 911** «one_time field is not
available for inline keyboard»; `{inline:false, one_time:true}` + message текст → OK
(msg id 16944), и **после клика по кнопке клавиатура исчезает автоматически** (подтверждено
owner'ом визуально). Клик приходит как обычно: `message_new` с text=label (+ payload в
`message_new.message.payload`, если задан — task-23). Поэтому VkAdapter по умолчанию
строит ask-клавиатуру как **чат-клавиатуру** `{inline:false, one_time:true, buttons}`
(кнопки под полем ввода, скрываются после нажатия). Legacy-режим «кнопки внутри сообщения»
включается конфигом **`channels.vk.inlineKeyboard: true`** → `{inline:true}` БЕЗ one_time
(preview-UX v1; default false). Лимиты чат-клавиатуры: ≤40 кнопок, ≤10 рядов ×5 —
свыше обрезка с warn.

Live-ограничения VK keyboard (results-22 §1/§2/§4):
- label кнопки ≤ **40** символов (свыше — обрезка с warn);
- payload ≤ **255** символов, JSON-строка, начинается/заканчивается `{}` (не влезает —
  warn + кнопка без payload → fallback на label-match);
- inline-клавиатура: ≤ **10 кнопок**, 6 рядов ×5; чат-клавиатура: ≤40 кнопок, 10 рядов ×5;
  одна клавиатура на сообщение; ошибка формата → messages.send error 911
  (911 также для {inline:true, one_time:true} — live-факт task-25);
- событие **`message_event`** (object.{user_id, peer_id, event_id, payload}) — форма клика
  по кнопке; mapUpdate декодирует его payload так же и сохраняет `eventId`/`peerId` в Inbound
  для будущего `VkAdapter.answerEvent()` (messages.sendMessageEventAnswer, event_data
  show_snackbar ≤90 симв, event_id живёт ~1 мин). Daemon v1 answerEvent НЕ зовёт (TODO).
- Passthrough `message_callback` оставлен (harmless).

Label-match (fallback) остался для апдейтов БЕЗ payload. Live-наблюдение 23-12-2026
(raw long-poll capture, task-21): клик по старой VK-кнопке приходит как **обычный
`message_new` с `text=label`** — отдельного payload у такой кнопки **нет**:

```json
{"group_id":184236323,"type":"message_new","object":{
  "client_info":{"button_actions":[...],"keyboard":true,"inline_keyboard":true,...},
  "message":{"date":1798019699,"from_id":60638058,"id":16934,"out":0,
    "fwd_messages":[],"conversation_message_id":13190,
    "text":"✅ Да, работает","peer_id":60638058,"random_id":0}}}
```

Порядок матчинга ответа в daemon (`processInbound`) — payload-путь идёт автоматически
через шаг 1 (адаптер декодирует VK payload в `a:<askId>:<data>` до демона):

1. `callbackData` (TG inline-кнопки: `a:<askId>:<data>`; VK payload-кнопки: тот же формат
   после декодирования адаптером → ответ = decoded.data);
2. replyTo → `asks.findByMsgId`;
3. **label-матч**: trim текста входящего совпадает с label **ПЕНДИНГОВОЙ** кнопки ask'а,
   опубликованного на этом канале (у сессии есть цепочка канала); при нескольких
   совпадениях — самый свежий `createdAt`; ответ = `{text: label, data}`
   (`AskRegistry.findByButtonLabel`; лог `ask <id> answered via VK button-label match`);
4. иначе — plain-inbox.

Кнопки аска'а персистятся в Ask Registry (`buttons?: [{label,data}]`, совместимо со старыми
файлами) — label-матч остаётся safety-net'ом при отсутствии/битости payload.

## Chunking больших сообщений и file-mode

Агентов по длине не ограничиваем — ограничения сети обрабатывает mcp:

1. **Chunking**: текст режется по лимиту канала (`textLimit`, с запасом ~5%: TG 4096 →
   режем ~3900)优先 по границам абзацев/строк; каждый следующий чанк публикуется
   **reply-на предыдущий** (связность цепочки сохраняется); нумерация в подписи
   `#a3f (2/5)` опционально.
2. **File-mode**: если текст > `thresholdChars` (default 8000) или агент передал
   `as_file=true` — полный текст уходит **текстовым файлом** (.txt/.md) приложенно к
   сообщению, а в чат — короткаяlead-фраза («полный отчёт во вложении», первые N строк).
   Файл дополнительно пишется в историю. Capabilities адаптера: `fileUpload`.

### Media: исходящие вложения attachments[] (task-32, финальная часть)

`tg_send`/`tg_ask` принимают optional `attachments?: Array<{path, caption?, asImage?}>`
(локальный файл; абс/относительный путь — resolve от cwd демона). Пустой текст допустим,
если attachments есть; текст и валидные附件 отправляются, невалидные → `failures[]`
(решение спеки task-32).

- **Валидация ДО публикации** (tools.ts): существование/читаемость пути проверяются до
  первого запроса в канал; битый путь → `failures[]` + isError-подсказка, если все
 附件 битые и текста нет. Symlink/path-traversal не запрещаем жёстко (агент сам себе
  доверяет), но filename в multipart санитизируется (basename + escaper кавычек/CR/LF).
  Дополнительно — бюджеты вызова (R24#6): ≤ **10 вложений** (`MEDIA_ATTACHMENTS_MAX_ITEMS`)
  и ≤ **200MB суммарно** (`MEDIA_ATTACHMENTS_MAX_BYTES`, стат-размеры файлов); превышение
  → `failures[]`, вложения пропускаются (текст уходит как обычно).
- **TG send()**: каждое вложение — отдельным сообщением chain'ом через
  `reply_to_message=lastMsgId` после основного text-пути: `asImage → sendPhoto`, иначе
  `sendDocument` (multipart). Лимиты Bot API: файл ≤ **50MB** (over → failures[]),
  caption ≤ **1024** символов (truncate+warn; без caption → `#short`). Успешные
  медиа-доставки возвращаются как `deliveredTo[]` с `kind:'media'`.
- **VK send()**: существующий uploadDocument-pipeline (docs.getMessagesUploadServer →
  multipart upload (**ответ только {file}** — server/hash у актуального API больше нет) →
  **docs.save** {group_id, file, title} → messages.send с
  `attachment="doc<owner_id>_<id>"`, где owner_id берётся из **ответа** docs.save — live-факт
  owner-probe 23-12-2026: `docs.saveMessagesUpload` умерла (error 3 «Unknown method»), а
  owner_id в ответе docs.save может быть **peer'ом диалога**, не группой; всё подтверждено
  live — flow-ai/results-35.md), **по одному附件 на сообщение** (VK single-attachment),
  цепочка reply_to. Изображения — ТОЖЕ doc-пайплайн (v1; native photo flow — v2 TODO,
  см. flow-ai/results-31-media.md §B). Native-caption у VK-вложений нет — caption уходит
  в текст сообщения-подписи. Лимит: ≤ **100MB** (over → failures без публикации).
  Ошибка пайплайна одного附件 → failures[], остальные продолжаются.
- **msgId результата** (контракт R24#1/#2, оба канала): id **ТЕКстового пути**, если текст
  был (якорь ask-матчинга — reply на текстовое сообщение закрывает ask). TG file-mode:
  якорь = lead-сообщение, attachments цепочкой на lead (не на документ). VK file-mode:
  якорь = сообщение lead-text с документом. При **attachments-only** (текста не было) —
  якорь = ПОСЛЕДНЕЕ успешно отправленное медиа-сообщение (recordPublication пишет его;
  reply на это медиа-сообщение закрывает ask).
- **Blank text + attachments** (R24#3): tools-уровень пропускает text-путь целиком
  (`header:false`, body='') — ни header-only «[sess | task]»-сообщения, ни text-записи
  в history; медиа-доставки видны в `deliveredTo[]` kind:'media'.
- Per-attachment отказы adapters → `SendResult.attachmentFailures` → `failures[]` с тегом
  канала/получателя в ответе инструмента (silently-drop запрещён). Attachments-only
  all-fail: дубль «неизвестная ошибка» не добавляется — per-attachment отказы уже в
  `failures[]` (R24#6a).
- **Риски (R24#6)**: бюджет attachments[] (10 шт./200MB на вызов) — мягкий кап tools-
  валидации; per-file лимиты каналов (TG 50MB / VK 100MB) проверяются адаптером ещё раз.
  Адаптерный уровень бюджет вызова НЕ проверяет (tools — единственная входная точка).

### Media: входящие медиа — файлы/изображения от пользователя (task-33, финальная часть)

Пользователь шлёт фото/док/голосовое → демон скачивает медиа **до** записи inbox/history
(warn-only, маршрутизацию не блокирует). Исследование — flow-ai/results-31-media.md §A;
реализация — task-33, live-вердикты — flow-ai/results-33.md.

- **Адаптеры**: TG `mapUpdate` маппит message.{photo (макс. размер = последний элемент),
  document, voice, video, animation, sticker, audio} → `Inbound.media[]`
  `{kind, fileId, sizeBytes?, mime?, caption?, fileName?}`; text+caption сосуществуют.
  VK `mapUpdate` маппит attachments[]: photo — прямые CDN-ссылки `sizes[].url` (макс. w),
  doc — ссылка `(ownerId, docId)` + title/ext/size; прочие типы (audio/video/link…) —
  пропуск с warn «media kind X: пока не поддерживается» (1 строка на тип).
- **Скачивание** (`src/core/media.ts`, MediaStore): TG — `getFile(file_id) → file_path →
  GET /file/bot<token>/<path>` (лимит Bot API getFile ≤ **20MB**: file_size больше/
  getFile-ошибка → meta-only + warn); VK photo — прямой GET url; VK doc — `docs.getById`
  (community-токен live: метод доступен; URL не получен → meta-only + warn).
- **Хранилище**: `<stateDir>/downloads/<sessionKey>/<ts>_<sanitizedName>` (basename,
  strip ../, кап 120 симв., дефолтное расширение по mime/kind; уникальность имени при
  коллизии в ту же мс) + строка в `downloads/meta.jsonl` `{ts, sessionKey, channel, msgId,
  kind, localPath?, mime?, sizeBytes?, caption?, sourceRef}`.
- **Dedupe** `downloads/seen.json` (TG file_id / VK `ownerId_docId` / photo-url-hash):
  повторный апдейт → без повторного скачивания, meta ссылается на существующий файл.
- **History**: user-запись получает optional `media?: MediaRef[]`
  (`{kind, localPath?, mime?, sizeBytes?, caption?, sourceFileId?}`); readers терпят
  отсутствие поля. **tg_check** рендерит media-строки (`📎 <kind> → <localPath> —
  <caption>`) — агент читает файл с ФС сам; медиа-only входящее добавляет media-строки
  в wake-текст.
- **TTL**: top-level конфиг `mediaTtlDays` (default 7) — sweep при старте демона: удаляет
  файлы старше TTL + их meta/seen-записи, warn со счётчиком.
- Операции канала — optional-методы адаптера (`getFileRef/downloadFile` у TG,
  `resolveDocUrl` у VK); демоновские юниты подсовывают стабы через deps.adapters.

### Пересланные сообщения (task-37)

Live-инцидент: owner переслал боту сообщества сообщение с фото — VK прислал `message_new`
с пустым верхним `text`/`attachments`, но контентом в `fwd_messages[]`; адаптер читал
только верхние поля → в inbox ушла пустая строка, медиа потеряно.

- **VK** (`fwd_messages`): если верхний text пуст/пробелен и есть fwd с текстом — текст
  собирается как `↪️ <text>` на каждый форвард (перевод строки между несколькими; ↪️ и есть
  маркер — общий префикс не нужен, human-имя от `from_id` требовало бы users.getById —
  лишний вызов). Вложения: гибрид «переслал с подписью» — свои верхнеуровневые
  attachments + `fwd_messages[].attachments` через тот же конвейер
  mapInboundAttachments/MediaStore, dedupe по attachment id (type+owner_id+id).
  Payload может приходить внутри форварда — декодируется тем же decodeButtonPayload.
- **TG** (`forward_origin.type` / `forward_from` / `forward_sender_name`): контент
  форварда уже в usual полях сообщения (text/photo/document) — не трогаем; маркер —
  отдельным полем `Inbound.forwarded?: true` (+ `forwardFrom?: id|имя`), БЕЗ ↪️-префикса
  в тексте (зеркало/цепочки не меняются; у TG текст есть всегда).
- **Daemon**: `forwarded`/`forwardFrom` пробрасываются в history-запись user-сообщений
  (и следом видны в `tg_check.inbox[]`). Ask label-match и head reply-цепочки fwd НЕ
  учитывают (пересланное — не ответ на ask); callbackData-ветка (payload в форварде)
  обрабатывается как обычно. MEDIA: скачивание форвард-вложений — обычный MediaStore
  (dedupe by url/id как раньше).

## Skill (в репозитории)

`skills/tg-notifier/SKILL.md`: когда отчёт vs вопрос; как узнать сессию; **протокол
первой отправки и генерации `task`** (или обработка ошибки-инструкции); короткий id и
reply-цепочки (что демон проставит сам); «отправил → остановился»; пробуждение
(intercom / `tg_check` / `tg_history`); poll-вариант для не-pi харнессов + сниппеты
AGENTS.md/CLAUDE.md. Server instructions MCP дублируют протокол.

## Wake channels

`intercom` (v1 дефолт, `pi-intercom send --to`, mailbox ~24ч) | `webhook` | `poll`.
Конфиг `{wake: {default, webhookUrl, intercomCli, sessionName?}}`; выбор: параметр вызова → правило.

**Доставка wake (реализовано, task-21):** после закрытия ask'а или записи plain-inbox
daemon делает fire-and-forget `pi-intercom send --to <target> --message "tg-notifier:
ответ пользователя (<channel>) «<text≤200>» [ask <id>] — вызови mcp tg_check/tg_history(...)"`
(спавн с таймаутом 5с; ошибки — warn, не блокируя handleInbound). Target: fallback-цепочка
запись сессии `sessionWakeName` → `wake.sessionName` → `sessionKey`. Если probe знает,
что `pi-intercom` недоступен — пропуск тихо (максимум 1 строка warn/час); деградация на
опрос `tg_check` заложена протоколом.

### Взаимодействие с агентом: ack-first (реализовано, task-38)

Решение owner'а: пользователь должен сразу видеть, что агент жив и занял — прежде чем
приступать к работе по входящему сообщению, агент **сначала отвечает пользователю** через
mcp `tg_send` (1–2 строки: принял, что делаю; долгая работа — обещание вернуться с
результатом), затем выполняет. Итоговый отчёт в канал ack НЕ заменяет.

Реализация (always-visible инструкции, дёшево):
- **wake-текст**: в конец каждого wake добавляется строка-инструктаж «⚡ Инструктаж: …»
  (`fireUserWake`). Дедуп не нужен — wake по одному ask создаётся один раз.
- **`tg_check`**: при непустом inbox — инструкция «⚡ Перед обработкой: …» отдельным
  text-блоком после JSON-payload. Только `tg_check` (inbox = живые входящие); `tg_history`
  — без хвоста.
- **SKILL.md**: раздел «Поведение агента при входящих» — порядок ack → работа → итоговый
  отчёт в тот же канал (mirror автоматом).
- **zod-описания** `tg_check`/`tg_ask`: полстроки про ack-first.

### Read-receipt «прочитано» ПОСЛЕ доставки агенту (реализовано, task-26)

Решение owner'а: ack «прочитано» отправляется **по факту успешной доставки сообщения
агенту** (wake доставлен сессии), а не просто по приёму апдейта — иначе ack врали бы
при недоступном агенте.

**Семантика (daemon.processInbound):**
- (a) ask закрыт И wake.send отработал без ошибки → ack;
- (b) plain-inbox записан И wake.send без ошибки → ack;
- (c) wake недоступен/ошибся (sender resolve(false)/reject/throw) → ack НЕ шлётся,
  warn 1 строка; late-inbox без цепочки → wake не звался → ack не нужен;
- ошибка самого ack-вызова (API) → warn, маршрутизацию не ломает, retry нет
  (fire-and-forget). Ack идёт на **канале источника** входящего (peer/chat из inbound).

**Реализация:** `ChannelAdapter.markRead?(targetId)` (опциональный метод); daemon после
wake-ok зовёт инъекцию `deps.markRead(channel, inbound)` (тесты) либо дефолтно
`adapter.markRead(inbound.chatId)` под try/catch+warn. Per-channel гейт конфига:
`channels.<name>.readReceipt?: boolean` (default true; false → ack выключен для канала,
отражается в `check` как «read-receipt: off»).

**Канальные методы:**
- **TG**: `sendChatAction(chat_id, action='typing')` — стандартный индикатор «печатает…»
  (личные чаты и группы). Один HTTP-вызов, без ретрай-бюджета send()/callApi.
- **VK** (live-исследование, GL-production community-токен, task-26):
  - `messages.setActivity` (peer_id, type_id=1/3 «печатает…») → **error 5 «User
    authorization failed»** — требует USER-токена; боту сообщества typing-индикатор
    недоступен (проверено с group_id и без, type_id 1 и 3);
  - `messages.markAsRead(peer_id)` → **{response: 1}** — принимает community-токен
    (`message_ids`-вариант deprecated с v5.80; актуальная сигнатура peer_id[/start_message_id]);
    выбран как реализация ack'а;
  - `messages.markAsAnsweredConversation` тоже принимает токен (response=1), но это
    «отвечено», а не «прочитано» — не использован;
  - `messages.sendMessageEventAnswer` не подходит (нужен event_id события).
  - **Резервный риск**: видимость маркера «прочитано» пользователю в клиенте VK подтверждается
    owner'ом визуально на следующем ask (API-ответ response=1 гарантирован live-вызовом).

Тесты: test/read-receipt.test.ts (daemon: ack после wake-ok на answer/plain; NO ack при
wake false/reject/throw; ошибка ack не ломает flow; config-off; default-путь адаптера),
адаптерные юниты в vk-adapter.test.ts / telegram.test.ts (URL/параметры метода, мок).

**Зависимость от pi-intercom (обязательно к реализации):**
- `pi-intercom` — обязательная зависимость для wake-канала `intercom` (дефолт v1).
- Демон при старте и в `tg_status` **проверяет наличие** механизма (CLI в PATH /
  пакет `pi-intercom` установлен, брокер доступен): если нет — внятное сообщение
  «wake-канал intercom недоступен, установите pi-intercom» + деградация на `poll`.
- **Установка «в один клик»**: `tg-notifier install-wake` (или кнопка/подсказка в
  `tg_status`): команда сама ставит пакет (`npm i -g pi-intercom` или официальный
  установщик pi-пакета), проверяет результат и сообщает об успехе. До реализации —
  печатать точную команду установки.

## Безопасность

Allowlist чатов по каналу; токены — env демона, клиентам не видны; bind 127.0.0.1.

## Сеть

TG через прокси (`TELEGRAM_PROXY`/`HTTPS_PROXY`), long-poll + persist offset, backoff;
VK — напрямую. `tg_status`: ping+latency по каналам. Per-channel outbox-троттлинг.

### Per-request timeouts + heartbeat poll-лупов (task-36, live-инцидент 23-12-2026)

Зависший fetch без таймаута ждёт вечность на stalled-соединении: `pollLoop` блокируется
на `await adapter.updates()` — процесс жив, сокеты ESTAB, журнал молчит (инцидент GL-production:
фото в VK не принято после TG «сеть-мигание»; лечилось только рестартом сервиса).

- **Per-request таймауты**: каждый fetch адаптеров несёт `AbortSignal.timeout`
  (композиция с shutdown-сигналом через `AbortSignal.any([stop, timeout])`):
  - long-poll cycles (VK `a_check`, TG `getUpdates`): wait + 10s запас
    (`opts.pollWaitSec/pollTimeoutSec` + `opts.pollFetchMarginMs`, дефолт margin 10 000мс);
  - короткие API-вызовы (send/docs/getFile/typing): консервативный кап 30s — зависший
    send не держит fan-out демона;
  - медиа: скачивание (TG file/download, VK photo/doc URL) — 60s; VK upload server — 60s.
  - Timeout-abort НЕ отличие от сетевого обрыва: тот же retry-путь (attempt++/backoff,
    существующие бюджеты сохранены), но warn помечен «timeout».
- **Heartbeat**: poll-луп раз в 5 минут логирует `poll: <channel> ok (N апдейтов, M циклов)`
  (окно счётчиков = интервал); плюс warn «poll resumed после Xs простоя» при паузе между
  циклами >60s. «Тишина 3 минуты» больше не непроверяема — heartbeat или error/warn видны
  в journald. Настройки: `daemon opts.heartbeatMs/resumeGapMs` (дефолты 300000/60000).
- Остаточный риск (принят): heartbeat молчит пока сам `updates()` висит внутри ОДНОГО
  цикла — с per-request таймаутами цикл больше не может висеть вечность, максимум wait+10s.

## История (History Store)

- На ask: `history/<task-slug>/<ask_id>.jsonl` — `{ts, channel, from: agent|user|system,
  text, buttons?, msgIds[], chunk?}` + рендер `.md` по требованию.
- Зеркальные post'ы пользователя помечаются `from:user, mirrored:[каналы]`.
- File-mode вложения хранятся рядом: `<ask_id>/files/`.

## Развёртывание

TypeScript, Node 20+, `@modelcontextprotocol/sdk` (streamable HTTP); конфиг
`~/.config/tg-notifier/config.json`; systemd user-unit; установка:
`pi mcp add tg --url http://127.0.0.1:8787/mcp` + skill.

## Получатели рассылки и авторизация пользователей (v5, 23-12-2026, решение owner'а)

Контекст: VK-токен — от сообщества (писит участникам диалогов), а не «личный бот»;
получатель сообщений агента должен быть явным. Применяется к обоим каналам (TG/VK).

### Recipients (кому пишет агент) — ЯВНЫЙ МАССИВ В НАСТРОЙКАХ

- У каждого канала появляется `recipients: [{id, label?}]` — целевые чаты/диалоги/peer'ы,
  куда демон публикует сообщения агентов (TG: chat_id/группа; VK: peer_id пользователя
  или -group_id сообщества). Существующий одиночный `chatId`/`groupId→peerId` — deprecated
  алиас (один recipient): при загрузке конфига оборачивается автоматически в
  `[{id: <legacy-id>, label: "default"}]`; явные `recipients` приоритетнее legacy-полей
  (конфликт → warn «recipients приоритетнее»). Валидация: непустой массив, id —
  непустая строка/число, labels уникальны если заданы.
- Fan-out адресации: `tg_send/tg_ask` без `to` → публикация ВСЕМ recipients всех
  enabled-каналов; опциональный параметр `to` (ids/label во всех каналах) — сужение
  набора; неизвестный элемент `to` → isError-подсказка со списком доступных
  recipients. Ответ инструментов содержит `deliveredTo[]` — msgId ↔ recipientId.
- Reply-цепочки (Thread Chain Registry) ключуются тройкой `(sessionKey, channel, recipientId)`
  — в каждом получателе своя ветка диалога со своим head. Хранилище chains.json —
  версия записи v2 `{version: 2, heads: {"session|channel|recipient": msgId}}`; старые
  2-сегментные ключи мигрируются при загрузке на default-recipient (первый recipient)
  канала; канал без recipients продолжает жить на legacy 2-сегментном ключе.
- Ask закрывается первым ответом в ЛЮБОМ получателе (reply на сообщение любого
  recipient'а матчится через publishedMsgIds ask'а); зеркало ответа «👤 user: …» —
  во все recipients всех каналов КРОМЕ канала-источника (fan-out mirror
  распространяется на recipients).
- Plain-inbound атрибуция: кандидаты цепочек ищутся по префиксу `sessionKey|channel*`
  (2-сегментный legacy ИЛИ троичный ключ), most-recent wins по lastActiveAt сессии;
  head следующего сообщения двинется троичным ключом найденного кандидата.

### Autorization входящих (кто может писать агенту) — registration-allowlist

- `allowedIds` на канал (эволюция текущих allowedChats/allowedPeerIds): явный список
  идентификаторов пользователей, чьи сообщения принимаются и атрибутируются агентским
  сессиям. Семантика — UNION со старыми полями канала (allowedChats TG / allowedPeerIds VK);
  если ни один список не задан — принимаются все (прежнее поведение). Все прочее —
  игнор + warn (уже есть).
- **Bootstrap-помощь** (когда список пуст или ID неизвестен): демон в режиме
  `captureIds: true` (default false) пишет входящие от неизвестных allowlist'ов peer'ов
  в state-файл `candidates.json` (channel, peerId, первый текст ≤120 симв, firstSeenAt/
  lastSeenAt, счётчик) вместо молчаливого drop; при первом появлении каждого кандидата —
  warn «кандидат ID: N». Кандидаты видны в `tg_status` (поле `candidates[]`, когда
  captureIds включён хотя бы на одном канале). Рабочий цикл owner'а: дождаться
  сообщения кандидата → скопировать peer_id из candidates.json/tg_status → добавить
  в `allowedIds` канала → перезапустить демон (или выключить captureIds).

- [ ] **Проверка/установка pi-intercom**: авто-детект наличия при старте и в tg_status,
      сообщение о необходимости установки, команда one-click установки
      (`tg-notifier install-wake`); до реализации — печатать готовую команду. (23-12-2026)
- [ ] **Архивация историй** (хранить вечно пока): текущая идея — после N дней (default 90)
  неактивности ask сворачивать jsonl+files в один `.tar.gz`/`.md`-архив в
  `history/archive/<YYYY-MM>/`, индексируемый manifest.json; `tg_history` умеет читать
  архив по требованию. Обсудить retention/триггер.
- [x] Кнопки VK (capabilities adapter'а) — клавиатура action=text с payload `{"a","d"}`;
      ответ = message_new с payload → callbackData (основной путь) либо text=label →
      label-матч по ПЕНДИНГОВЫМ кнопкам (fallback); message_event + answerEvent задел
      (реализовано task-21/task-23, см. раздел «VK buttons» выше).
- [ ] **Liveness каналов в tg_status** (R8#8): лёгкая проверка живости (adapter.ping()/
      getMe-like, таймаут 2с, кеш 60с как wake probe) — требует нового метода адаптера;
      отложено до F4, до тех пор tg_status показывает только конфигурационную доступность.
- [ ] Retention inbox при недоступном wake-канале > mailbox TTL.
- [ ] Итоговый выбор textLimit запасов по сетям (TG/VK) — уточнить спецификации при
  реализации адаптеров.
