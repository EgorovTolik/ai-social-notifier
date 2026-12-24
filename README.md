# tg-notifier

Универсальный MCP-мост «агенты ↔ мессенджеры». Внешние агенты (pi или другой харнесс)
через MCP-инструменты отправляют в Telegram/VK отчёты и вопросы; пользователь отвечает
штатным Reply или кнопкой; ответ доставляется агенту wake-каналом и зеркалится
в остальные каналы. Сам чат — тоже журнал переписки.
В VK кнопки-вопросы рисуются чат-клавиатурой **под полем ввода** и **скрываются после
нажатия** (label ≤40 символов); legacy-режим inline-кнопок внутри сообщения —
конфиг `channels.vk.inlineKeyboard: true`. В TG inline-кнопки тоже **скрываются после
ответа** (`editMessageReplyMarkup`), а спиннер «в обработке» гасится `answerCallbackQuery`.

Схема: `агент → MCP (tg-notifier daemon) → каналы (TG/VK) → ответ пользователя → wake агента → mirror в остальные каналы`.
Демон работает как systemd user-unit на localhost, bind 127.0.0.1; токены живут только
в env демона и клиентам не видны.

## Установка

### Prerequisites

- Node 20+
- [pi](https://github.com/badlogic/pi-mono) (для pi-харнесса; для других — см. секцию ниже)

### Создание TG-бота (BotFather)

1. Открой [@BotFather](https://t.me/BotFather) в Telegram.
2. Отправь `/newbot` и следуй инструкциям (имя и username бота).
3. BotFather выдаст токен вида `123456:ABC...` — это `TG_NOTIFIER_BOT_TOKEN`.
4. Добавь бота в чат/группу (или используй личный чат) и узнай chat id
   (например через `getUpdates` или `@userinfobot`); добавь его в `allowedChats`.

### VK

1. Создай сообщество (VK Group) на vk.com.
2. В настройках сообщества → «Работа с API» создай ключ long-poll API. Обязательные права
   community-ключа: **«Управление сообществом»** (bots long-poll + отправка/кнопки) и
   **«Документы»** (docs-upload вложений/file-mode). Это `VK_GROUP_TOKEN`.
3. Укажи `groupId` и токен в конфиге (см. пример ниже).

Движок канала — [vk-io](https://www.npmjs.com/package/vk-io) (updates.polling + api-слой): ключ/сервер
long-poll и ре-коннект ведёт SDK, внешний фасад `VkAdapter` (send/updates/capabilities) не изменился.
Референс паттернов — `@openclaw-vk/vk` (зависимостью не является).

### Конфигурация

Файл: `~/.config/tg-notifier/config.json` (ведущий `~` в path-полях разворачивается через `os.homedir()`; `port` — целое 1..65535, default 8787):

```json
{
  "channels": {
    "telegram": {
      "enabled": true,
      "chatId": -1001234567890,
      "allowedChats": [-1001234567890],
      "proxyEnv": "TELEGRAM_PROXY",
      "textLimit": 4096
    },
    "vk": {
      "enabled": false,
      "groupId": 0,
      "token": "env:VK_GROUP_TOKEN",
      "textLimit": 4000
    }
  },
  "defaultChannels": ["telegram"],
  "largeMessageAsFile": { "enabled": true, "thresholdChars": 8000 },
  "wake": { "default": "intercom", "webhookUrl": "", "intercomCli": "pi-intercom" },
  "stateDir": "~/.local/state/tg-notifier",
  "port": 8787
}
```

### Получатели рассылки (v5: `recipients[]`)

Кому шлёт демон сообщения агентов — явный массив на канал (TG: chat_id/группа;
VK: peer_id пользователя или -group_id сообщества):

```json
{
  "channels": {
    "telegram": { "enabled": true, "recipients": [
      { "id": -1001234567890, "label": "main" },
      { "id": "-100999", "label": "second" }
    ] },
    "vk": { "enabled": true, "groupId": 12345, "token": "env:VK_GROUP_TOKEN", "recipients": [
      { "id": -12345, "label": "group" },
      { "id": 60638058, "label": "owner" }
    ] }
  }
}
```

- Legacy `chatId` (TG) / `groupId`+`peerId` (VK) оборачиваются автоматически в единственный
  recipient с `label: "default"` — старый конфиг продолжает работать; явные `recipients`
  приоритетнее legacy-полей (конфликт → warn).
- Reply-цепочки — на каждого получателя отдельно (троичный ключ цепочек; chains.json v2,
  старые ключи мигрируются на default-recipient канала).
- `tg_send`/`tg_ask` принимают опциональный `to: ["owner", 60638058]` — сужение набора
  получателей по id или label во всех каналах (по умолчанию — все recipients).
- `tg_status` показывает recipients по каналам.

### Кто может писать агенту (`allowedIds` + bootstrap `captureIds`)

Входящий allowlist канала — `allowedIds` (union со старыми `allowedChats`/`allowedPeerIds`;
если ни один не задан — принимаются все). Если ID пользователя неизвестен — включи
`"captureIds": true` на канале: демон вместо молчаливого drop запишет неизвестный peer
в `candidates.json` (peer/channel, первый текст ≤120 симв, ts, счётчик), warn при первом
появлении, и покажет кандидатов в `tg_status` (поле `candidates[]`). Цикл регистрации:
сообщение от кандидата → скопировать peer_id из `tg_status`/candidates.json → добавить
в `allowedIds` канала → перезапустить демон (captureIds выключить).

Как узнать свой TG chat_id: напиши боту любое сообщение и посмотри id входящего update
в логах демона, либо отправь `/start` боту @userinfobot — для личного чата chat_id = твой user id.

Переменные окружения (токены — только в env демона):

| Переменная | Назначение |
|---|---|
| `TG_NOTIFIER_BOT_TOKEN` | токен Telegram-бота от BotFather |
| `VK_GROUP_TOKEN` | long-poll API key VK сообщества (права «Управление сообществом» + «Документы») |
| `TELEGRAM_PROXY` / `HTTPS_PROXY` | прокси для Bot API (опционально) |

### systemd user-unit (разворачивание демона как сервиса)

Полная пошаговая инструкция — [`packaging/INSTALL.md`](packaging/INSTALL.md). Кратко:

**Зачем сервис, а не процесс рядом с pi-сессией.** Демон обязан жить отдельно от pi-сессий:
(1) один процесс — единственный потребитель long-poll каналов и общий реестр маршрутизации
reply→агент (два поллера на один bot-token дали бы 409 Conflict); (2) ответ пользователя приходит
в VK **между** сессиями — демон ловит апдейт и будит агента intercom'ом, даже когдаpi-сессий нет.
systemd добавляет присмотр: автоперезапуск при падении, старт при входе/ребуте, journald-логи,
гарантия единственного инстанса (порт 8787).

**Наблюдаемость poll-лупов (task-36).** Все сетевые вызовы адаптеров несут per-request
таймауты (long-poll: wait+10s; короткие API: 30s; медиа/upload: 60s) — зависшее соединение
больше не блокирует приём намертво; timeout-abort уходит в обычный retry-путь с warn «timeout».
Плюс heartbeat: раз в 5 минут журнал (journald) получает строку `poll: <channel> ok (N апдейтов,
M циклов)`, а после простоя >60s между циклами — warn «poll resumed». Тишина в журнале дольше
5 минут = повод смотреть сервис, раньше — проверяемый признак живости.

1. **Секреты — вне репозитория**, env-файл с правами 600:

```bash
mkdir -p ~/.config/tg-notifier
printf 'VK_GROUP_TOKEN=<токен>\n' > ~/.config/tg-notifier/tg-notifier.env   # + TG_NOTIFIER_BOT_TOKEN для Telegram
chmod 600 ~/.config/tg-notifier/tg-notifier.env
```

2. **Юнит** (готовый шаблон — [`packaging/tg-notifier.service`](packaging/tg-notifier.service)):

```ini
[Unit]
Description=tg-notifier — MCP-мост агентских pi-сессий до мессенджеров (VK/TG)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/PiProjects/tg-notifier
EnvironmentFile=%h/.config/tg-notifier/tg-notifier.env
# PATH нужен wake-каналу: без него pi-intercom не находится (tg_status: piIntercomAvailable=false)
Environment="PATH=%h/.local/share/pi-node/current/bin:/usr/local/bin:/usr/bin:/bin"
ExecStart=%h/.local/share/pi-node/current/bin/node %h/PiProjects/tg-notifier/dist/index.js run
Restart=on-failure
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=8

[Install]
WantedBy=default.target
```

3. **Установка и автозапуск** (после `npx tsc`):

```bash
cp packaging/tg-notifier.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now tg-notifier      # старт + автозапуск при входе
loginctl enable-linger $USER                   # (опц.) запуск даже без активного входа
```

4. **Проверка:**

```bash
systemctl --user status tg-notifier
journalctl --user -u tg-notifier -f            # лог демона (вместо nohup-файла)
# MCP из pi-сессии: url-регистрация http://127.0.0.1:8787/mcp (см. раздел «Подключение к pi»)
```

Правки под друга машины: пути к node/репозиторию в юните. После правок конфига:
`systemctl --user restart tg-notifier` (+ `/reload` в pi-сессиях).

### Подключение к pi

```bash
pi mcp add tg --url http://127.0.0.1:8787/mcp
ln -s ~/PiProjects/tg-notifier/skills/tg-notifier ~/.pi/agent/skills/tg-notifier
```

> **Статус:** MCP endpoint (`http://127.0.0.1:8787/mcp`) — фаза F3; в v1 каркасе
> доступна только проверка конфига через `tg-notifier check`.

## Для не-pi агентов

Skill-инструкция находится в `skills/tg-notifier/SKILL.md` — скопируй её (или её содержимое)
в инструкции харнесса (AGENTS.md / CLAUDE.md / аналогичные). Сниппет для AGENTS.md:

```markdown
## tg-notifier

Используй MCP-инструменты tg-notifier: `tg_send` (отчёт), `tg_ask` (вопрос + ответ),
`tg_check` (inbox), `tg_history` (переписка). При первой отправке передавай `task`
(2–3 строки, суть задачи); при ошибке об отсутствии task — сгенерируй и повтори вызов.
После `tg_ask` заверши ход; не поллить без poll-фоллбэка. Ответ придёт wake-сообщением
или через `tg_check`. Не дублируй подписи сам — демон проставляет их.
```

### Вложения (attachments[] в tg_send/tg_ask)

`tg_send` и `tg_ask` принимают optional `attachments` — локальные файлы, которые демон
доставит в каналы **отдельными сообщениями** той же reply-цепочки (после текста):

```jsonc
{
  "text": "скрин и отчёт",
  "session_to": "agent-1",
  "task": "сборка артефактов",
  "attachments": [
    { "path": "/tmp/report.pdf", "caption": "отчёт" },
    { "path": "./chart.png", "asImage": true }   // TG: sendPhoto; относительный путь — от cwd демона
  ]
}
```

- **Telegram**: `asImage → sendPhoto`, иначе `sendDocument`. Лимиты Bot API: файл ≤ **50MB**,
  caption ≤ **1024** символов (длиннее — обрежется с warn; без caption → подпись `#short`).
- **VK**: все вложения (изображения включительно, v1) идут через doc-пайплайн
  (`docs.getMessagesUploadServer → upload (ответ только {file}) → docs.save → messages.send
  attachment="doc<owner>_<id>"`), по одному附件 на сообщение. Live-подтверждено 23-12-2026
  (saveMessagesUpload умерла — error 3; результаты — flow-ai/results-35.md). Лимит: ≤ **100MB**.
  Native-caption у VK-вложений нет — `caption` уходит в текст сообщения-подписи.
- Битый путь (не найден/не читается) → `failures[]` в ответе инструмента; текст и
  валидные附件 при этом отправляются. Превышение лимита → тоже `failures[]` (без частичной
  отправки этого附件). `deliveredTo[]` содержит и медиа-записи (`kind: "media"`).
- Валидация путей — до первой публикации; symlink/traversal не блокируются (агент сам себе
  доверяет), но имя файла санитизируется для multipart.

### Входящие медиа (файлы/изображения от пользователя → агенту)

Пользователь шлёт фото/документ/голосовое в TG или VK — демон **автоматически скачивает**
медиа **до** записи inbox/history и кладёт файл на диск:

```
<stateDir>/downloads/
  <sessionKey>/            # каталог сессии (sanitized sessionKey)
    <ts>_<имя-файла>       # скачанные файлы
  meta.jsonl               # строка на каждый входящий медиа-элемент
  seen.json                # dedupe (TG file_id / VK ownerId_docId / photo-url-hash)
```

- **Telegram**: `getFile(file_id) → file_path → GET /file/bot<token>/<path>`. Лимит Bot API
  для getFile — **≤20MB**: больше/getFile-ошибка → meta-only запись + warn (входящее не теряется).
  Типы: photo/document/voice/video/animation/sticker/audio (photo берётся в макс. размере).
- **VK**: photo — прямые CDN-ссылки `sizes[].url` (макс. ширина); doc — `docs.getById`
  (live-зонд community-токена: метод доступен; если URL не получен — meta-only + warn).
  Прочие типы (audio/video/link…) — пока не поддерживаются (warn, пропуск).
- **Пересланные сообщения поддерживаются (↪️, task-37)**: VK `fwd_messages` — текст
  собирается как `↪️ <text>` на каждый форвард (+ вложения форвардов идут в `media[]`,
  dedupe по attachment id, гибрид «переслал с подписью» поддержан); TG
  (`forward_origin`/`forward_from`/`forward_sender_name`) — маркер отдельным полем
  `forwarded`/`forwardFrom` в Inbound и history-записи (текст не меняется). Пересланное
  сообщение не закрывает ask и не двигает head reply-цепочки.
- **History/tg_check**: user-запись получает поле `media[]` (`kind, localPath?, mime?,
  sizeBytes?, caption?, sourceFileId`); `tg_check` рендерит media-строки
  (`📎 <kind> → <localPath> — <caption>`) — агент читает файл с ФС сам.
- **Dedupe**: повторный апдейт с тем же fileId/doc-id не перекачивает файл — meta-строка
  ссылается на существующий.
- **TTL**: top-level конфиг `mediaTtlDays` (default **7**) — sweep при старте демона удаляет
  файлы старше TTL + их meta/seen-записи (warn со счётчиком).
- Скачивание warn-only: любая ошибка пайплайна не блокирует маршрутизацию входящего
  (запись в inbox/history всё равно сделана, media — meta-only).

## Ограничения v1

- **localhost only**: bind 127.0.0.1, нет Bearer/TLS — не поднимать на публичный интерфейс.
- VK — следующая итерация: конфиг и адаптер запроектированы, но в v1 только Telegram.
- History хранится вечно (архивация — TODO).
- One poller updates per channel; fan-out и зеркалирование ответа — в рамках одного демона.
