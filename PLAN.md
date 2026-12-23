# tg-notifier — план работ

Статус: на ревью (без кода до одобрения). Основан на DESIGN.md v4 + уточнениях 23-12-2026.
Допущение по атрибуции plain-сообщений: пользовательское сообщение без reply_to в чате
относится к агентской сессии, **отправившей последнее сообщение в этот канал**; если
ветка закрыта ask'ом — это late/новый диалог (см. F5).

---

## Фаза 0. Каркас проекта

Результат: запускаемый скелет без бизнес-логики.

- [ ] Структура репозитория `~/PiProjects/tg-notifier`:
  ```
  src/
    index.ts            # entry: load config → start daemon
    config.ts           # конфиг + env-токены (env:`NAME` разворачивание)
    mcp/server.ts       # MCP endpoint (заготовка)
    channels/types.ts   # ChannelAdapter + нормализованные модели
    channels/telegram.ts
    core/{registry,history,chain,outbox,wake}.ts
  skills/tg-notifier/SKILL.md
  test/
  docs/
  package.json, tsconfig.json
  ```
- [ ] Конфиг-загрузчик `~/.config/tg-notifier/config.json` (каналы, wake, stateDir, port)
      + дефолты + валидация с внятными ошибками.
- [ ] State dir: `~/.local/state/tg-notifier/` (registry.json, history/, outbox/).
- [ ] CLI: `tg-notifier [check|run]` — `check` валидирует конфиг и доступность каналов.

**Критерий:** `npm run build && node dist/index.js check` проходит на пустом конфиге.

## Фаза 1. Ядро (domain, чистые модули)

Результат: логика без сети, покрыта юнит-тестами.

- [ ] **Session Registry**: `session_id → {task, shortId, lastActiveAt}`; правило
      «первая отправка без task → ошибка-инструкция»; shortId-генератор с коллж-суффиксом.
- [ ] **Ask Registry**: `ask_id`, `session_to`, `state (pending|answered|timeout)`,
      `channelMsgIds: Record<channel,msgId>`; персист + атомарная запись (tmp+rename).
- [ ] **Thread Chain Registry**: `(sessionKey, channel) → lastMsgId`; двигается
      исходящими и инбаунд-сообщениями цепочки.
- [ ] **History Store**: `<slug>/<ask_id>.jsonl` (+ `.md` рендер), `from: agent|user|system`,
      `mirrored:[…]`, метки времени каждой записи; чтение по ask/session.
- [ ] **Outbox pipeline**: per-channel очередь; chunker по `textLimit` (запас 5%,
      границы абзацев, подпись `#short (n/N)`); file-mode (порог 8000 / `as_file`).
- [ ] Юнит-тесты: chunker, registry-персист, атрибуция plain-сообщений (F5-матрица).

**Критерий:** `npm test` зелёный; сетевых вызовов нет.

## Фаза 2. Channel layer: интерфейс + Telegram-адаптер

- [ ] `ChannelAdapter`: `send(envelope)→msgId`, `updates(since)→Inbound[]`,
      `capabilities() {buttons, nativeReply, edit, reactions, textLimit, fileUpload}`.
- [ ] **TelegramAdapter**: Bot API (fetch/undici), long-poll getUpdates (offset
      персистится), `TELEGRAM_PROXY`/`HTTPS_PROXY` через ProxyAgent, backoff-reconnect,
      allowlist chat'ов; send/reply-to-message/document-upload/inline-keyboard+callbacks.
- [ ] Контрактные тесты адаптера на мок-HTTP Bot API (getUpdates-пауки, 429, чанки,
      обрыв VPN → восстановление без дублей).

**Критерий:** адаптер проходит контрактные тесты; на живом боте — smoke (ручной чек-лист F7).

## Фаза 3. MCP-сервер

- [ ] Streamable HTTP endpoint (`@modelcontextprotocol/sdk`), bind 127.0.0.1, `/mcp`.
- [ ] Tools: `tg_send`, `tg_ask`, `tg_check`, `tg_history`, `tg_status`.
- [ ] Протокол `task`: isError-инструкция с примером при первой отправке без task;
      повторная передача = обновление.
- [ ] Server instructions + tool descriptions = выжимка протокола (для агентов без skill'а).
- [ ] Тесты: вызов tools против in-memory ядра (F1) + mock-канал.

**Критерий:** `pi mcp add tg --url …` подключается, инструменты видны в pi.

## Фаза 4. Wake Dispatcher + зеркаление

- [x] Каналы доставки: `intercom` (shell-out `pi-intercom send --to <session> --text`,
      авто-детект CLI), `webhook` (POST json), `poll` (inbox сессии → `tg_check`).
      **Wake intercom реализован (task-21):** fire-and-forget `deps.wake.send` после
      закрытия ask'а / записи plain-inbox; fallback-цепочка target `sessionWakeName →
      wake.sessionName → sessionKey`; таймаут 5с, warn-only ошибки, ≤1 warn/час при
      недоступном CLI (деградация на tg_check). Webhook — backlog.
- [ ] **Зависимость pi-intercom**: при старте демона и в `tg_status` проверять наличие
      `pi-intercom`; при отсутствии — сообщение «требуется установка pi-intercom,
      wake-канал intercom недоступен, деградация на poll» + печатать команду установки.
      Дальше (бэклог F8): one-click `tg-notifier install-wake` — сама ставит пакет и
      проверяет результат.
      R16#7: `SessionRecord.sessionWakeName` — dead-звено fallback-цепочки (поле есть, но никто
      не пишет): живёт как заглушка до tooling'а, который проставляет имя wake-сессии агенту.
- [ ] Зеркалирование ответа пользователя в остальные каналы ask'а
      (`from:user, mirrored`, свой reply-chain в каждом канале).
- [ ] Таймауты ask → «будим» агента сообщением о неответе.
- [ ] Restarts/reinject: поздний ответ при мёртвом/moved mailbox → inbox + `tg_check`.
- [ ] Тесты: intercom через мок-CLI; webhook через локальный сервер; гонки
      «два агента отвечают одновременно».

## Фаза 5. Inbound-роутинг и цепочки (склейка F2+F4)

Матрица атрибуции входящих:

| Ситуация | Действие |
|---|---|
| Reply на msg активного ask'а | закрыть ask → wake + mirror в др. каналы |
| Reply на msg ask'а в статусе answered/timeout | late: inbox сессии, `tg_check` |
| Reply на открывающее сообщение закрытого ask'а | то же (late) |
| **Plain-сообщение без reply** | найти цепочку `(session, channel)` с максимальным lastActiveAt в этом канале → считать ответом её ask'а / сессии; если ask закрыт — привязать к сессии как новый запрос в её ветке |
| Plain, когда все ветки канала «холоднее» T (напр. 30 мин) | общий inbox «неатрибуцировано», видно в `tg_status` |
| Callback кнопки (`a:<askId>:<data>`) | как reply, data = текст ответа |
| Сообщение из чужого чата (не allowlist) | игнор + лог |

- [ ] Реализация + тесты матрицы (юнит, время мок-able).

## Фаза 6. Skill и документация

- [ ] `skills/tg-notifier/SKILL.md`: отчёт vs вопрос; узнать сессию; **протокол первой
      отправки/генерации task**; «отправил → остановился»; пробуждение и `tg_history`;
      poll-фоллбэк для не-pi харнессов.
- [ ] README: установка (BotFather-шаг, конфиг-пример TG+VK, systemd unit,
      `pi mcp add tg --url …`, symlink skill'а).
- [ ] Сниппет AGENTS.md/CLAUDE.md для не-pi агентов.

## Фаза 7. E2E на живых каналах (manual acceptance)

Чек-лист:
1. Два pi-агента одновременно шлют отчёты → в чат porядок=порядку отправки, ветки
   не перемешались, истории раздельные со своими таймстемпами.
2. Ask → агент останавливается → Reply в TG → агент проснулся + зеркало в VK.
3. Ask → свободное сообщение в чат (без reply) → ушло последней отправившей сессии.
4. Inline-кнопки: клик = ответ; free-text поверх кнопок работает.
5. Длинный отчёт (>8k) → chunked reply-цепочка + file-mode по порогу.
6. Рестарт демона между ask и ответом → ответ доставлен/reinject.
7. Обрыв VPN (proxy down) → backoff, восстановление без потерь/дублей; `tg_status` честно.
8. systemd unit: старт после ребута, лог в journald.

## Фаза 8. Позже (backlog, не блокирует v1)

- ~~**Зависание poll-лупов без таймаутов + непроверяемая тишина журнала**~~ —
  **ИСПРАВЛЕНО (task-36, 23-12-2026, live-инцидент GL-production)**: per-request fetch
  таймауты во всех адаптерах и media download (long-poll a_check/getUpdates: wait+10s,
  композиция с shutdown-сигналом через `AbortSignal.any`; короткие API-вызовы: 30s —
  зависший send не держит fan-out; медиа/upload: 60s). Timeout-abort — НЕ особый путь:
  штатный сетевой retry (attempt++/backoff, бюджеты сохранены) + warn с пометкой «timeout».
  Наблюдаемость: heartbeat poll-лупа раз в 5 мин (`poll: <ch> ok (N апдейтов, M циклов)`,
  счётчики окна сбрасываются) + warn «poll resumed после Xs простоя» при паузе между
  циклами >60s. Тесты: test/poll-timeout.test.ts. См. DESIGN.md «Per-request timeouts
  + heartbeat poll-лупов». Residual risks (приняты): (1) heartbeat молчит, пока один
  вызов updates() внутри цикла — теперь максимум wait+10s на цикл, вечного висения нет;
  (2) warn «resumed» может появиться при медленном handleInbound/wake между циклами
  (>60s суммарно) — ложноположительный, безвредный warn (порог через `resumeGapMs`).

- ~~**TG: обработчик inline-кнопок + снятие «в обработке» + скрытие кнопок после ответа**~~
  — **РЕАЛИЗОВАНО (task-30, 23-12-2026)**: (a) СРАЗУ после decode callbackData daemon зовёт
  `answerCallbackQuery(callback_query_id, '✅')` (text ≤200 симв., без parse_mode, инъекция
  `deps.tgAck` для тестов; ошибки → warn, маршрутизацию не блокируют) — спиннер гаснет;
  (b) при закрытии ask'а (closedAsk, known-published) — `editMessageReplyMarkup(inline_keyboard:
  [])` на ВСЕХ TG-публикациях ask'а (`publishedMsgIds` channel=telegram + legacy
  `channelMsgIds.telegram`, дедуп); late-inbox → edit НЕ зовётся; ошибка edit → warn+continue;
  VK не тронут (one_time сам скрывает). Inbound несёт `callbackQueryId`. Мок: endpoints
  answerCallbackQuery/editMessageReplyMarkup в `_log` (`callback_answer`/`markup_edit`).
  Тесты: telegram.test.ts (адаптер: URL/параметры/кап-200/callbackQueryId) + tg-buttons.test.ts
  (daemon: ack до маршрутизации; edit по всем tg-msgIds; NO edit при late-inbox; error→warn).
  См. DESIGN «TG buttons» и flow-ai/results-30.md.
- ~~**Автоскрытие кнопок после нажатия**~~ — **РЕАЛИЗОВАНО (task-25, 23-12-2026)**:
  live-проверка owner'а на GL-production подтвердила вариант (a): `{inline:true,
  one_time:true}` → error 911; `{inline:false, one_time:true}` + message текст → OK
  (msg 16944), клавиатура исчезает после клика (визуально подтверждено). VkAdapter
  по умолчанию строит чат-клавиатуру `{inline:false, one_time:true, buttons}`;
  legacy inline — конфиг `channels.vk.inlineKeyboard: true`. Лимиты ≤40 кнопок / ≤10 рядов
  с обрезкой и warn. Тесты: vk-adapter.test.ts (default/inline/обрезка) + config.test.ts.
  См. DESIGN.md «VK buttons» и flow-ai/results-25.md.
- ~~**Read-receipt / ack «прочитано»**~~ — **РЕАЛИЗОВАНО (task-26)**: ack шлётся **по факту
  успешной доставки агенту** (wake resolve(true)/void), НЕ по приёму апдейта; wake
  false/reject/throw → NO ack + warn; late-inbox без цепочки → ack не нужен. Ошибка
  ack-вызова — warn, fire-and-forget без retry. Реализация: `ChannelAdapter.markRead?`
  + daemon `deliverReadReceipt` после wake-ok; per-channel конфиг `readReceipt?: boolean`
  (default true). TG: `sendChatAction(typing)`. VK live-факты (GL-production):
  `messages.setActivity` → error 5 (нужен user-токен, ботам сообщества недоступен);
  `messages.markAsRead(peer_id)` → response=1 community-токеном — выбран как ack
  (видимость маркера подтверждает owner визуально). Тесты: test/read-receipt.test.ts +
  адаптерные юниты. См. DESIGN.md «Read-receipt» и flow-ai/results-26.md.
- ~~**Recipients + registration-allowlist**~~ — **РЕАЛИЗОВАНО (task-27)** (решение owner'а
  23-12-2026, см. DESIGN v5): `recipients[]` на канал (backward-compat: legacy chatId/
  groupId+peerId оборачиваются в единственный recipient label=default, `recipients`
  приоритетнее + warn); daemon fan-out по recipients — подписи/chain-head на каждого
  получателя (chains.json v2, троичный ключ (session, channel, recipient), миграция
  старых ключей на default-recipient); `to?` в tg_send/tg_ask — сужение по id/label
  (неизвестный → isError со списком); ask закрывается ответом в любом получателе
  (publishedMsgIds), зеркало — во все recipients чужих каналов; `allowedIds` — union
  входящего allowlist с allowedChats/allowedPeerIds; captureIds-bootstrap — кандидаты
  пишутся в candidates.json и видны в tg_status.candidates[]. Команда /reg в чате —
  НЕ реализована (backlog, owner-verified). Тесты: test/recipients.test.ts +
  test/recipients-e2e.test.ts + юниты config/chain/адаптеров. См. flow-ai/results-27.md.
- **one-click установка pi-intercom**: `tg-notifier install-wake` — установка пакета и
  верификация брокера одной командой (сообщение о необходимости установки — в F4).
- **VK-адаптер** (`VkAdapter`): тот же конфиг-файл, groupId/token из env; кнопки/лимиты —
  по capabilities адаптера. Запускать после приёмки TG-пути.
- **Медиа: входящие и исходящие файлы/изображения через каналы соцсетей**
  (решение owner'а 23-12-2026, два пункта): 
  (1) ~~ИССЛЕДОВАНИЕ входящих~~ — **РЕАЛИЗОВАНО (task-33)**: входящие фото/доки/голосовое
  TG+VK → авто-скачивание демоном в `<stateDir>/downloads/<sessionKey>/<ts>_<name>`
  (+meta.jsonl, dedupe seen.json, TTL mediaTtlDays default 7д), HistoryEntry.media?
  MediaRef[], tg_check рендерит media-строки (агент читает файл с ФС сам); лимиты
  getFile ≤20MB / VK docs.getById live-зонд; warn-only пайплайн. Тесты:
  test/media-inbound.test.ts + e2e в daemon.smoke; см. DESIGN.md «Media inbound» и
  flow-ai/results-33.md;
  (2) ~~ИССЛЕДОВАНИЕ исходящих~~ — **РЕАЛИЗОВАНО (task-32)**: `attachments[]`
  `{path, caption?, asImage?}` в `tg_send`/`tg_ask` → доставка в каналы (TG sendPhoto/
  sendDocument multipart, лимит 50MB, caption ≤1024 truncate+warn; VK — doc-пайплайн
  docs.getMessagesUploadServer→upload→**docs.save**→messages.send attachment="doc…",
  по одному附件 на сообщение, ≤100MB, изображения тоже doc-пайплайн v1). Валидация путей
  ДО публикации, per-attachment отказы → failures[], deliveredTo kind:'media'. Тесты:
  test/media-outbound.test.ts. См. DESIGN.md «Media» и flow-ai/results-32.md.
  **VK-out LIVE подтверждён (task-35, 23-12-2026)**: saveMessagesUpload умерла (error 3),
  рабочий пайплайн — docs.save {group_id, file, title}; owner_id ответа = peer диалога;
  доставка владельцу живьём — flow-ai/results-35.md;
  (3) по результатам — планирование и реализация (вердикт feasible/нет по каждому
  направлению в flow-ai/results-31-media.md).
- ~~**Пересланные сообщения (fwd)**~~ — **РЕАЛИЗОВАНО (task-37, live-инцидент id 16975)**:
  VK `fwd_messages` → ↪️-текст на каждый форвард + вложения форвардов в `media[]`
  (dedupe по attachment id, гибрид «переслал с подписью», payload внутри форварда
  декодируется); TG `forward_origin`/`forward_from`/`forward_sender_name` → маркер
  `forwarded`/`forwardFrom` отдельными полями Inbound/history (текст не меняется).
  Daemon: fwd не закрывает ask (label-match/reply пропущены) и не двигает head цепочки;
  поля видны в `tg_check.inbox[]`. Тесты: vk-adapter.test.ts / telegram.test.ts /
  inbound.test.ts. См. DESIGN «Пересланные сообщения» и flow-ai/results-37.md.
- ~~**Ack-first инструкция для агентов («сначала ответь пользователю»)**~~ —
  **РЕАЛИЗОВАНО (task-38)**: wake-текст хвостает инструктаж «⚡ Инструктаж: первым делом
  ответь пользователю через mcp tg_send…»; `tg_check` при непустом inbox — инструкция
  «⚡ Перед обработкой…» отдельным text-блоком после payload (JSON content[0] парсибель);
  SKILL.md раздел «Поведение агента при входящих» (ack → работа → итоговый отчёт,
  mirror автоматом; ack — короткое сообщение, не отчёт); zod-описания tg_check/tg_ask —
  полстроки про ack-first. Дедуп wake не нужен (wake по одному ask — один раз).
  Тесты: test/inbound.test.ts + test/mcp-tools.test.ts. См. DESIGN «Взаимодействие с
  агентом: ack-first» и flow-ai/results-38.md.
- Архивация историй: >90 дней неактивности → `.tar.gz` в `history/archive/<YYYY-MM>/` +
  manifest; `tg_history` читает архив по требованию.
- `tg_react`, `tg_reply_to`, редактирование сообщений, inline-threads API.
- Bearer-TLS для мультихоста (когда понадобится).

---

## Порядок исполнения и зависимости

```
F0 → F1 → F2 ─┐
       F1 → F3 (mock-канал) → F4 → F5 → F6 → F7 → [приёмка] → F8
```

F2 и F3 распараллеливаемы после F1 (разные люди/агенты). Оценочно: F0–F1 — каркас+ядро,
F2–F5 — основное, F6–F7 — до приёмки.

## Решения, зафиксированные ранее (не пересматривать без спроса)

- localhost only (v1); History вечно (+TODO архивации); fan-out с зеркалением ответа;
  первый ответ закрывает ask; inline-кнопки + free-text всегда; task — мягкая
  обязательность протоколом; подписи `[agent|task]` один раз, дальше `#short`;
  лимиты сетей — забота демона (chunker + file-mode).
