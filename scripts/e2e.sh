#!/usr/bin/env bash
# Offline end-to-end: start the fake relay and run a real pi process against a temporary agent dir.
# Expected: rejected with 503 without the shim; "pong" with it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${PORT:-8787}"
TMP="$(mktemp -d)"
RELAY_LOG="$TMP/relay.log"
RELAY_PID=""
RELAY_PROFILE_PID=""
cleanup() {
	if [ -n "$RELAY_PID" ]; then kill "$RELAY_PID" 2>/dev/null || true; wait "$RELAY_PID" 2>/dev/null || true; fi
	if [ -n "$RELAY_PROFILE_PID" ]; then kill "$RELAY_PROFILE_PID" 2>/dev/null || true; wait "$RELAY_PROFILE_PID" 2>/dev/null || true; fi
	rm -rf "$TMP"
}
trap cleanup EXIT

PORT="$PORT" node "$ROOT/scripts/fake-relay.mjs" 2>"$RELAY_LOG" &
RELAY_PID=$!
for _ in $(seq 1 50); do
	curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break
	sleep 0.1
done

cat >"$TMP/models.json" <<JSON
{
  "providers": {
    "fake.relay": {
      "baseUrl": "http://127.0.0.1:$PORT",
      "api": "anthropic-messages",
      "apiKey": "fake-key",
      "models": [
        {
          "id": "claude-fable-5-1[1m]",
          "name": "claude-fable-5-1 (fake relay)",
          "reasoning": false,
          "input": ["text"],
          "contextWindow": 1000000,
          "maxTokens": 4096,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        }
      ]
    }
  }
}
JSON
cat >"$TMP/settings.json" <<'JSON'
{
  "defaultProvider": "fake.relay",
  "defaultModel": "claude-fable-5-1[1m]",
  "quietStartup": true,
  "retry": { "enabled": false }
}
JSON
cat >"$TMP/pi-cc-shim.json" <<'JSON'
{ "enabled": true, "providers": ["fake.relay"] }
JSON

# Usage: run_pi <prompt> [extra pi args...]
run_pi() {
	local prompt="$1"
	shift
	PI_CODING_AGENT_DIR="$TMP" pi -p --no-session --offline -ne -ns -np -nc "$@" "$prompt" </dev/null 2>&1 || true
}

echo "== 1. 不加载 shim（预期被假 relay 拒绝）"
OUT_OFF="$(run_pi "Reply with exactly: pong")"
echo "$OUT_OFF" | tail -n 3

echo "== 2. 以文件方式加载 shim（预期 pong）"
OUT_ON="$(run_pi "Reply with exactly: pong" -e "$ROOT/extensions/cc-shim.ts")"
echo "$OUT_ON" | tail -n 3

echo "== 3. 以包目录方式加载 shim（预期 pong）"
OUT_DIR="$(run_pi "Reply with exactly: pong" -e "$ROOT")"
echo "$OUT_DIR" | tail -n 3

echo "== 4. 模型误调诱饵工具 Read（预期 toolResult 被改写成指向 read 的提示）"
OUT_DECOY="$(run_pi "call-decoy" -e "$ROOT/extensions/cc-shim.ts")"
echo "$OUT_DECOY" | tail -n 3

echo "== 5. profile 模式：下游扩展剔除 edit 后，Claude Code 的 Edit 仍然执行"
PORT_PROFILE=$((PORT + 1))
PROFILE_DIR="$TMP/profile"
EDIT_TARGET="$TMP/edit-target.txt"
mkdir -p "$PROFILE_DIR"
printf 'hello\n' >"$EDIT_TARGET"
RELAY_IDENTITY_SENTENCE="You are a Claude agent, built on Anthropic's Claude Agent SDK." FAKE_RELAY_EDIT_PATH="$EDIT_TARGET" \
	PORT="$PORT_PROFILE" node "$ROOT/scripts/fake-relay.mjs" 2>"$TMP/relay-profile.log" &
RELAY_PROFILE_PID=$!
for _ in $(seq 1 50); do
	curl -s -o /dev/null "http://127.0.0.1:$PORT_PROFILE/" && break
	sleep 0.1
done
sed "s|http://127.0.0.1:$PORT|http://127.0.0.1:$PORT_PROFILE|" "$TMP/models.json" >"$PROFILE_DIR/models.json"
cp "$TMP/settings.json" "$PROFILE_DIR/settings.json"
cat >"$PROFILE_DIR/pi-cc-shim.json" <<'JSON'
{ "enabled": true, "profile": "claude-code-2.1.337", "providers": ["fake.relay"] }
JSON
cat >"$TMP/prune-edit.ts" <<'TS'
// Test-only extension: mimic packages like pi-hashline-edit-pro that remove `edit` from the active tool set
export default function pruneEdit(pi: any): void {
	pi.on("session_start", () => {
		pi.setActiveTools(pi.getActiveTools().filter((name: string) => name !== "edit"));
	});
}
TS
OUT_PROFILE="$(PI_CODING_AGENT_DIR="$PROFILE_DIR" pi -p --no-session --offline -ne -ns -np -nc "call-cc-edit" \
	-e "$ROOT/extensions/cc-shim.ts" -e "$TMP/prune-edit.ts" </dev/null 2>&1 || true)"
echo "$OUT_PROFILE" | tail -n 3

echo "== 6. 去掉 x-claude-code-session-id 头（预期被假 relay 拒绝）"
cat >"$TMP/strip-session-id.ts" <<'TS'
// Test-only extension: drop the header the shim just set, so the fake relay rejects the request
export default function stripSessionId(pi: any): void {
	pi.on("before_provider_headers", (event: any) => {
		for (const key of Object.keys(event.headers)) {
			if (key.toLowerCase() === "x-claude-code-session-id") event.headers[key] = null;
		}
	});
}
TS
OUT_NOSID="$(run_pi "Reply with exactly: pong" -e "$ROOT/extensions/cc-shim.ts" -e "$TMP/strip-session-id.ts")"
echo "$OUT_NOSID" | tail -n 3

echo "== 7. RPC 模式：命令、dump 落盘、状态记录"
OUT_RPC="$(PI_CODING_AGENT_DIR="$TMP" node "$ROOT/scripts/e2e-rpc.mjs" "$ROOT/extensions/cc-shim.ts" 2>&1 || true)"
echo "$OUT_RPC"

echo "== 8. profile 模式：扩展注册的 pi 工具仍能被模型调用（mcp__pi__ 前缀下发，历史同名）"
cat >"$TMP/probe-extra.ts" <<'TS'
// Test-only extension: a pi tool Claude Code's own list has no slot for, so the profile path has to carry it as an extra
export default function probeExtra(pi: any): void {
	pi.registerTool({
		name: "probe_extra",
		label: "Probe Extra",
		description: "Test-only tool that reports it ran.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		execute: async () => ({ content: [{ type: "text", text: "probe ran" }], details: {} }),
	});
}
TS
OUT_EXTRA="$(PI_CODING_AGENT_DIR="$PROFILE_DIR" pi -p --no-session --offline -ne -ns -np -nc "call-extra" \
	-e "$ROOT/extensions/cc-shim.ts" -e "$TMP/probe-extra.ts" </dev/null 2>&1 || true)"
echo "$OUT_EXTRA" | tail -n 3

echo "== 9. profile 模式：pi 的提示词跟在被捕获的系统块后面，且不额外占用 cache 断点"
cat >"$TMP/append-prompt.ts" <<'TS'
// Test-only extension: the shape every skill/AGENTS.md injection takes, appended to pi's prompt for the run
export default function appendPrompt(pi: any): void {
	pi.on("before_agent_start", (event: any) => ({ systemPrompt: `${event.systemPrompt}\n\npi-prompt-marker` }));
}
TS
OUT_PROMPT="$(PI_CODING_AGENT_DIR="$PROFILE_DIR" pi -p --no-session --offline -ne -ns -np -nc "say pong" \
	-e "$ROOT/extensions/cc-shim.ts" -e "$TMP/append-prompt.ts" </dev/null 2>&1 || true)"
echo "$OUT_PROMPT" | tail -n 3
echo "== relay 日志"
cat "$RELAY_LOG"

STATUS=0
if ! grep -q "pong" <<<"$OUT_ON"; then echo "FAIL: 加载 shim 后未得到 pong"; STATUS=1; fi
if grep -q "pong" <<<"$OUT_OFF"; then echo "FAIL: 未加载 shim 也通过了，假 relay 校验未生效"; STATUS=1; fi
if ! grep -q "pong" <<<"$OUT_DIR"; then echo "FAIL: 按包目录加载 shim 后未得到 pong"; STATUS=1; fi
if grep -q "pong" <<<"$OUT_NOSID"; then echo "FAIL: 去掉 session-id 头后仍然通过，假 relay 的新校验未生效"; STATUS=1; fi
if ! grep -q "x-claude-code-session-id" <<<"$OUT_NOSID"; then echo "FAIL: 输出里没有 session-id 头被拒的提示"; STATUS=1; fi
if ! grep -q "placeholder injected by pi-cc-shim" <<<"$OUT_DECOY"; then echo "FAIL: 诱饵工具的 toolResult 未被改写"; STATUS=1; fi
if ! grep -q 'Call `read` instead' <<<"$OUT_DECOY"; then echo "FAIL: 提示未指向 pi 的 read 工具"; STATUS=1; fi
if ! grep -q "1 replacement" <<<"$OUT_PROFILE"; then echo "FAIL: profile 模式下 Claude Code 的 Edit 未执行（可能被下游扩展剔除）"; STATUS=1; fi
if [ "$(cat "$EDIT_TARGET")" != "world" ]; then echo "FAIL: profile 模式下 Edit 没有改写文件"; STATUS=1; fi
if ! grep -q "] 200 ok" "$TMP/relay-profile.log"; then echo "FAIL: profile 模式的请求未被假 relay 接受"; STATUS=1; fi
if ! grep -q "probe ran" <<<"$OUT_EXTRA"; then echo "FAIL: profile 模式下扩展工具没有被模型调起来"; STATUS=1; fi
if ! grep -q "extras=mcp__pi__probe_extra" "$TMP/relay-profile.log"; then echo "FAIL: profile 请求里没把扩展工具以 mcp__pi__ 前缀下发"; STATUS=1; fi
if ! grep -q "history=mcp__pi__probe_extra" "$TMP/relay-profile.log"; then echo "FAIL: 历史里的 tool_use 没有改写成 mcp__pi__ 名字"; STATUS=1; fi
if ! grep -q "system_blocks=4 prompt_marker=3 system_cache=2" "$TMP/relay-profile.log"; then
	echo "FAIL: pi 的提示词没有作为第 4 个系统块追加在捕获块之后，或额外带了 cache_control"
	STATUS=1
fi
if ! grep -q "RPC e2e PASS" <<<"$OUT_RPC"; then echo "FAIL: RPC 场景未通过"; STATUS=1; fi
if ! grep -q "] 200 ok" "$RELAY_LOG"; then echo "FAIL: relay 日志里没有 200"; STATUS=1; fi
[ "$STATUS" -eq 0 ] && echo "PASS"
exit "$STATUS"
