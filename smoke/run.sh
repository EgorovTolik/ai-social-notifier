#!/usr/bin/env bash
# smoke/run.sh — end-to-end прогон моста pi ↔ mock TG/VK (task-14).
# Поднимает моки + демона, гоняет pi -p дважды, проверяет ассерты, всё гасит по trap.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BASE_STATE_DIR=/tmp/tg-notifier-smoke-state
STATE_DIR="$BASE_STATE_DIR"
LOG_DIR=/tmp/tg-notifier-smoke-logs
TG_MOCK_PORT=19001
VK_MOCK_PORT=19002
DAEMON_PORT=18787
mkdir -p "$LOG_DIR"

# R10#1: pid-трединг собственных детей. Каждый фон-процесс стартует через setsid
# (свой session/pgroup), в cleanup убиваем ТОЛЬКО наши группы/пида — без fuser по портам.
CHILD_PIDS=()
USED_SETSID=1
command -v setsid >/dev/null 2>&1 || USED_SETSID=0
STATE_OWNED=0
PASS=0
FAIL=0
FAILED_ASSERTS=()

pass() { PASS=$((PASS+1)); echo "PASS: $1"; }
fail() { FAIL=$((FAIL+1)); FAILED_ASSERTS+=("$1"); echo "FAIL: $1"; }
assert_true() { # <name> <condition...>
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}

# R10#1: проверка занятости фиксированных портов — падаем с внятной ошибкой, NICHEGO не убиваем.
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for _p in "$TG_MOCK_PORT" "$VK_MOCK_PORT" "$DAEMON_PORT"; do
  if port_busy "$_p"; then
    echo "ERROR: порт $_p уже занят посторонним процессом — освободите его и повторите smoke." >&2
    exit 1
  fi
done
unset _p

kill_child() { # <TERM|KILL> <pid> — убивает только свой процесс (группу, если запускали через setsid)
  local sig="$1" pid="$2"
  [ -n "$pid" ] || return 0
  kill -0 "$pid" 2>/dev/null || return 0
  if [ "$USED_SETSID" = 1 ]; then
    kill -"$sig" -- "-$pid" 2>/dev/null || kill -"$sig" "$pid" 2>/dev/null
  else
    kill -"$sig" "$pid" 2>/dev/null
  fi
}

cleanup() {
  # TERM → пауза → KILL, только по pid-ам собственных детей (R10#1)
  local pid
  for pid in ${CHILD_PIDS[@]+"${CHILD_PIDS[@]}"}; do kill_child TERM "$pid"; done
  sleep 2
  for pid in ${CHILD_PIDS[@]+"${CHILD_PIDS[@]}"}; do kill_child KILL "$pid"; done
  CHILD_PIDS=()
  wait 2>/dev/null || true
  # STATE_DIR удаляем только если создавали сами (маркер .smoke-owned); иначе warn+skip
  if [ "$STATE_OWNED" = 1 ] && [ -f "$STATE_DIR/.smoke-owned" ]; then
    rm -rf "$STATE_DIR"
  elif [ -d "$STATE_DIR" ]; then
    echo "WARN: $STATE_DIR без маркера .smoke-owned — оставляю как есть (skip cleanup)"
  fi
}
trap cleanup EXIT INT TERM

echo "=== smoke: очистка состояния ==="
if [ -e "$STATE_DIR" ]; then
  if [ -f "$STATE_DIR/.smoke-owned" ]; then
    # каталог создан этим скриптом ранее (маркер на месте) — чистим и пересоздаём
    rm -rf "$STATE_DIR"
    mkdir -p "$STATE_DIR"
    touch "$STATE_DIR/.smoke-owned"
    STATE_OWNED=1
  else
    # R11#1 (critical): чужой/legacy-каталог без маркера НИКОГДА не adopt'им —
    # не трогаем его вообще и берём свежий каталог прогона (bootstrap-коллизии исчезают сами собой).
    ORIG_STATE_DIR="$STATE_DIR"
    STATE_DIR="${BASE_STATE_DIR}-$(date +%s)-$$"
    echo "WARN: существующий каталог $ORIG_STATE_DIR без маркера — используем свежий $STATE_DIR, $ORIG_STATE_DIR не трогаем"
    mkdir -p "$STATE_DIR"
    touch "$STATE_DIR/.smoke-owned"
    STATE_OWNED=1
  fi
else
  mkdir -p "$STATE_DIR"
  touch "$STATE_DIR/.smoke-owned"
  STATE_OWNED=1
fi

# R11#1: конфиг демона берём из smoke/config.json, но stateDir указываем на $STATE_DIR этого
# прогона (в случае чужого каталога выбран свежий — демон и ассерты должны смотреть туда же).
RUN_CONFIG="$LOG_DIR/config.json"
sed "s|\"stateDir\": \"[^\"]*\"|\"stateDir\": \"$STATE_DIR\"|" smoke/config.json > "$RUN_CONFIG"

echo "=== smoke: старт моки (tg:$TG_MOCK_PORT vk:$VK_MOCK_PORT) ==="
if [ "$USED_SETSID" = 1 ]; then
  setsid env TG_MOCK_PORT="$TG_MOCK_PORT" VK_MOCK_PORT="$VK_MOCK_PORT" \
    node smoke/mocks-entry.mjs > "$LOG_DIR/mocks.log" 2>&1 &
else
  TG_MOCK_PORT="$TG_MOCK_PORT" VK_MOCK_PORT="$VK_MOCK_PORT" \
    node smoke/mocks-entry.mjs > "$LOG_DIR/mocks.log" 2>&1 &
fi
# R11#5 (edge, вне scope): при запуске через setsid $! может указывать на pid самого setsid,
# а не node; kill по группе (-$pid) покрывает основной случай.
MOCKS_PID=$!
CHILD_PIDS+=("$MOCKS_PID")

echo "=== smoke: старт демон (port $DAEMON_PORT) ==="
if [ "$USED_SETSID" = 1 ]; then
  setsid env TG_NOTIFIER_CONFIG="$RUN_CONFIG" \
    TG_NOTIFIER_BOT_TOKEN=test-token \
    VK_GROUP_TOKEN=test-vk-token \
    TELEGRAM_API_BASE="http://127.0.0.1:$TG_MOCK_PORT" \
    npx tsx src/index.ts run > "$LOG_DIR/daemon.log" 2>&1 &
else
  env TG_NOTIFIER_CONFIG="$RUN_CONFIG" \
    TG_NOTIFIER_BOT_TOKEN=test-token \
    VK_GROUP_TOKEN=test-vk-token \
    TELEGRAM_API_BASE="http://127.0.0.1:$TG_MOCK_PORT" \
    npx tsx src/index.ts run > "$LOG_DIR/daemon.log" 2>&1 &
fi
DAEMON_PID=$!
CHILD_PIDS+=("$DAEMON_PID")

echo "=== smoke: ожидание MCP endpoint ==="
READY=0
for i in $(seq 1 90); do
  if curl -s -m 2 -X POST http://127.0.0.1:$DAEMON_PORT/mcp \
      -H 'content-type: application/json' \
      -H 'accept: application/json, text/event-stream' \
      -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"0.1"}}}' \
      | grep -q 'tg-notifier'; then READY=1; break; fi
  sleep 1
done
if [ "$READY" = 1 ]; then pass "MCP endpoint отвечает (initialize)"; else fail "MCP endpoint не ответил за 90с"; fi

echo "=== smoke: tools/list ==="
TOOLS_BODY=$(curl -s -m 5 -X POST http://127.0.0.1:$DAEMON_PORT/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')
TOOL_NAMES=$(echo "$TOOLS_BODY" | grep -o '"name":"tg_[a-z]*"' | sort -u)
echo "$TOOL_NAMES"
EXPECTED=$(printf '"name":"tg_ask"\n"name":"tg_check"\n"name":"tg_history"\n"name":"tg_send"\n"name":"tg_status"')
if [ "$TOOL_NAMES" = "$EXPECTED" ]; then pass "tools/list — 5 инструментов (tg_send, tg_ask, tg_check, tg_history, tg_status)"; else fail "tools/list не содержит ровно 5 tg-инструментов"; fi

echo "=== smoke: pi прогон #1 (agent → report + ask) ==="
PI_LOG="$LOG_DIR/pi-1.log"
cd smoke/pi-home
timeout 300 pi -p "$(cat ../prompt.md)" --model eac-basalt/Inkling-2-Mini --no-session > "$PI_LOG" 2>&1
PI_RC=$?
cd "$ROOT"
echo "--- pi-1 tail ---"; tail -20 "$PI_LOG"
if [ "$PI_RC" = 0 ]; then pass "pi прогон #1 завершился (exit 0)"; else fail "pi прогон #1 exit $PI_RC"; fi

TG_LOG_JSON=$(curl -s -m 5 http://127.0.0.1:$TG_MOCK_PORT/_log)
SEND_COUNT=$(echo "$TG_LOG_JSON" | python3 -c 'import json,sys; print(sum(1 for e in json.load(sys.stdin) if e.get("type")=="message"))' 2>/dev/null || echo 0)
ASK_MSG_ID=$(echo "$TG_LOG_JSON" | python3 -c '
import json,sys
msgs=[e for e in json.load(sys.stdin) if e.get("type")=="message" and e.get("inline_keyboard")]
print(msgs[-1]["message_id"] if msgs else "")' 2>/dev/null)
echo "tg send count: $SEND_COUNT, ask msg id: ${ASK_MSG_ID:-<none>}"
if [ "$SEND_COUNT" -ge 2 ] && [ -n "$ASK_MSG_ID" ]; then pass "TG log: отчёт + ask с inline_keyboard"; else fail "TG log: нет отчёта или ask с кнопками (send=$SEND_COUNT askId=${ASK_MSG_ID:-?})"; fi

if [ -z "$ASK_MSG_ID" ]; then
  echo "FAIL: нечего инжектить — прерываем (cleanup сделает trap)"
  exit 1
fi

echo "=== smoke: инжект ответа пользователя в TG ==="
curl -s -m 5 -X POST http://127.0.0.1:$TG_MOCK_PORT/_inject \
  -H 'content-type: application/json' \
  -d "{\"update\":{\"update_id\":999001,\"message\":{\"message_id\":777001,\"chat\":{\"id\":-1001234567890},\"reply_to_message\":{\"message_id\":$ASK_MSG_ID},\"text\":\"yes, деплоить\"}}}" > /dev/null

echo "=== smoke: ожидание mirror в VK ==="
MIRROR=0
for i in $(seq 1 40); do
  if curl -s -m 5 http://127.0.0.1:$VK_MOCK_PORT/_log | grep -q "yes, деплоить"; then MIRROR=1; break; fi
  sleep 0.5
done
if [ "$MIRROR" = 1 ]; then pass "VK зеркало ответа пользователя присутствует"; else fail "VK зеркало ответа пользователя отсутствует"; fi

HISTORY_FILE=$(find "$STATE_DIR/history" -name 'ask_*.jsonl' 2>/dev/null | head -1)
if [ -n "$HISTORY_FILE" ] && grep -q '"from":"agent"' "$HISTORY_FILE" && grep -q '"from":"user"' "$HISTORY_FILE"; then
  pass "история ask: agent + user записи"
else
  fail "история ask: нет agent+user записей (file=${HISTORY_FILE:-none})"
fi

ASK_STATE=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(next(iter(d.values()))["state"])' "$STATE_DIR/asks.json" 2>/dev/null || echo "")
if [ "$ASK_STATE" = "answered" ]; then pass "ask помечен answered"; else fail "ask state != answered (got '$ASK_STATE')"; fi

echo "=== smoke: pi прогон #2 (tg_check после инжекта) ==="
PI_LOG2="$LOG_DIR/pi-2.log"
cd smoke/pi-home
timeout 300 pi -p "$(cat ../prompt-check.md)" --model eac-basalt/Inkling-2-Mini --no-session > "$PI_LOG2" 2>&1
PI_RC2=$?
cd "$ROOT"
echo "--- pi-2 tail ---"; tail -20 "$PI_LOG2"
if [ "$PI_RC2" = 0 ] && grep -q "yes, деплоить" "$PI_LOG2"; then pass "pi прогон #2 видит ответ «yes, деплоить»"; else fail "pi прогон #2 не показал ответ (rc=$PI_RC2)"; fi

echo
echo "=== smoke summary ==="
echo "PASS: $PASS   FAIL: $FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf 'failed asserts:\n'
  for a in "${FAILED_ASSERTS[@]}"; do echo "  - $a"; done
fi
exit $((FAIL > 0 ? 1 : 0))
