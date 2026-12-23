# Установка tg-notifier как systemd user-сервиса

Демон — один процесс на ПК: MCP-эндпоинт `http://127.0.0.1:8787/mcp` для всех pi-сессий
(url-регистрация в `~/.pi/agent/mcp.json`, spawn'а процесса на сессию нет).

## 1. Секреты вне репозитория (никогда не коммитить!)

```bash
mkdir -p ~/.config/tg-notifier
cat > ~/.config/tg-notifier/tg-notifier.env <<'EOF'
VK_GROUP_TOKEN=<токен сообщества GL-production>
EOF
chmod 600 ~/.config/tg-notifier/tg-notifier.env
```

(Для Telegram дополнительно: `TG_NOTIFIER_BOT_TOKEN=...`, при необходимости `TELEGRAM_PROXY=...`.)

## 2. Сборка и юнит

```bash
cd ~/PiProjects/tg-notifier
npx tsc                                    # dist/
cp packaging/tg-notifier.service ~/.config/systemd/user/
systemctl --user daemon-reload
```

Правки под друга машины: путь к node в `ExecStart` (`command -v node`) и WorkingDirectory.

## 3. Автозапуск

```bash
systemctl --user enable --now tg-notifier   # старт + автозапуск при входе
loginctl enable-linger $USER                # (опц.) запуск без активного входа
```

Проверка:
```bash
systemctl --user status tg-notifier
journalctl --user -u tg-notifier -f         # лог демона
curl -s -X POST http://127.0.0.1:8787/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}'
```

## 4. Конфигурация демона

`~/.config/tg-notifier/config.json` (порт, каналы, recipients, allowlist, wake) — см. README.
После правок: `systemctl --user restart tg-notifier` и `/reload` в pi-сессиях.

## 5. Остановка ручного запуска

Если демон раньше был запущен вручную (nohup): `pkill -f 'dist/index.js run'`, затем step 3.
