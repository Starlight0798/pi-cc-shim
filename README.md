# pi-cc-shim

🛂 Use Claude models in [pi](https://pi.dev) through relays that only accept Claude Code traffic, such as anyrouter.

> [!IMPORTANT]
> **2026-10-14 — anyrouter added a new check, and this package now adapts to it.** Requests must carry the `x-claude-code-session-id` header (Claude Code sends the same UUID it puts in `metadata.user_id.session_id`); without it the relay answers `429` / `520`. The fix is in the source since 2026-10-14, so if your installed copy is older (npm `0.1.0`), update from git, or add the header yourself in `~/.pi/agent/pi-cc-shim.json`:
>
> ```json
> {
>   "headers": {
>     "User-Agent": "claude-cli/2.1.287 (external, sdk-cli)",
>     "x-app": "cli",
>     "x-claude-code-session-id": "00000000-0000-0000-0000-000000000000"
>   }
> }
> ```
>
> `headers` replaces the default object, so keep the two defaults above. A fixed UUID is enough: the relay only checks that the header is present. Background and the exact measurements are in the Troubleshooting section below.

Some relays fingerprint the Anthropic Messages payload and answer `503` / `520` to anything that does not look like Claude Code, regardless of load. pi-cc-shim reshapes each request in-process via pi's `before_provider_headers` / `before_provider_request` hooks. No proxy, no extra process, and it only fires for the providers you point it at.

> Third-party community package, not affiliated with Anthropic or anyrouter. It only changes the shape of requests and does not bypass authentication or billing. Use it with relay accounts you are entitled to.

## ✨ What it does

- 🪪 **Claude Code identity** — prepends the Claude Code opener to `system[]` and sets `metadata.user_id` in Claude Code's format (`device_id` stable per machine, `session_id` per session)
- 🧰 **Placeholder tools** — adds any missing `Agent` `Bash` `Edit` `Read` `Write` `Glob` `Grep` entries to `tools[]` as inert stubs whose descriptions point at pi's real tools
- 🏷️ **Model & betas** — strips the `[1m]` suffix from `model` and declares 1M context through the `context-1m-2025-08-07` beta instead; a profile carries it in the `anthropic-beta` header
- 📡 **Headers** — sends `User-Agent: claude-cli/…`, `x-app: cli` and `x-claude-code-session-id` (the session UUID Claude Code also puts in `metadata.user_id.session_id`); auth headers are never touched
- 🎯 **Scoped** — only `anthropic-messages` providers that match your config are rewritten; an `openai-responses` provider on the same host is left alone
- 🧠 **Self-healing tool calls** — if the model calls a stub tool, the "not found" error is rewritten into "use `read` instead" so it recovers on the next step (generic rules only: a profile sends real Claude Code tools, never stubs)
- 🧩 **Extensions stay usable in profile mode** — pi's prompt (AGENTS.md, skills, extension guidance) is appended after Claude Code's captured blocks, and every active tool a pi extension registers is appended to Claude Code's list as `mcp__pi__<name>` (its own schema, renamed back in history), so `replace`, `grep`, `ask_user_question`, `compress`, … keep working next to `Read`/`Bash`; `profilePrompt: "replace"` and `profileExtras: "none"` restore the exact captured fingerprint
- 🧊 **Cache-friendly** — never adds `cache_control`; pi's own prompt-cache breakpoints stay intact

## 📦 Install

Requires pi ≥ 0.85.0 and Node ≥ 22.19.

```bash
pi install npm:pi-cc-shim

# or from GitHub
pi install git:github.com/wylu1037/pi-cc-shim

# or try it for a single run without installing
pi -e npm:pi-cc-shim
```

If other extensions also rewrite payloads, list pi-cc-shim last in `packages` in `settings.json`: `before_provider_request` hooks run in load order and the last one wins.

## ⚙️ Configure the provider

Add an `anthropic-messages` provider to `~/.pi/agent/models.json`. `baseUrl` must **not** end with `/v1`:

```json
{
  "providers": {
    "anyrouter": {
      "baseUrl": "https://anyrouter.top",
      "api": "anthropic-messages",
      "apiKey": "sk-...",
      "models": [
        {
          "id": "claude-fable-5-1",
          "name": "claude-fable-5-1 (anyrouter)",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 1000000,
          "maxTokens": 32000,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        }
      ]
    }
  }
}
```

The shim is off by default: set `"enabled": true` in `~/.pi/agent/pi-cc-shim.json` (or run `/cc-shim on` for one session). Any `baseUrl` containing `anyrouter.top` is matched out of the box; the provider key can be anything. Pick the model with `/model`. The footer shows `cc-shim 🟢` while the shim is active and `cc-shim ⚪` after `/cc-shim off`.

## 🔧 Options

Optional `~/.pi/agent/pi-cc-shim.json`. Each relay check maps to one field, so you can follow rule changes without waiting for a release. Defaults:

```json
{
  "profile": "",
  "enabled": false,
  "providers": [],
  "baseUrlPatterns": ["anyrouter.top"],
  "systemPrompt": "You are Claude Code, Anthropic's official CLI for Claude.",
  "sessionIdHeader": "x-claude-code-session-id",
  "toolNames": ["Agent", "Bash", "Edit", "Read", "Write", "Glob", "Grep"],
  "headers": {
    "User-Agent": "claude-cli/2.1.274 (external, cli)",
    "x-app": "cli"
  },
  "betas": [],
  "stripModelSuffix": true,
  "decoyToolHints": true,
  "profileExtras": "mcp",
  "profilePrompt": "append"
}
```

| Field                | Description                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `profile`          | Send the wire shape captured from one real Claude Code version, see below; empty keeps the generic rules           |
| `profileExtras`    | In profile mode, which pi tools are appended to Claude Code's list: `"mcp"` (default, sent as `mcp__pi__<name>`), `"all"` (own names, fails on a collision with a Claude Code name) or `"none"` (the exact captured list) |
| `profilePrompt`    | In profile mode, where pi's own prompt goes: `"append"` (default, after Claude Code's captured blocks) or `"replace"` (the captured blocks alone) |
| `enabled`          | Master switch, `false` by default: nothing is rewritten until the file sets `true` (or `/cc-shim on` for one session) |
| `providers`        | Exact provider keys from`models.json` to target; use it to narrow the scope                     |
| `baseUrlPatterns`  | Fallback match:`baseUrl` contains any of these substrings                                       |
| `systemPrompt`     | Sentence inserted at`system[0]`; empty string disables it                                       |
| `sessionIdHeader`  | Header set to the session UUID on every request; empty string disables it                         |
| `toolNames`        | Tool names that must be present in`tools[]`; missing ones are stubbed                           |
| `headers`          | Request headers to set; replaces the default object. Put`anthropic-beta` in `betas`, not here |
| `betas`            | Extra betas appended to `payload.betas`, or merged into the captured `anthropic-beta` header when a profile is set; a `[1m]` model gets `context-1m` either way |
| `stripModelSuffix` | Remove a trailing`[1m]` from `model`                                                          |
| `decoyToolHints`   | Rewrite the error when the model calls a stub tool                                                |

Fields of the wrong type fall back to their defaults and are reported at startup and in `/cc-shim status`.

### Claude Code profile

`"profile": "claude-code-2.1.337"` replaces pi's wire shape with one captured from a real `claude -p` request. A profile
is data under `profiles/`, never code, so a new Claude Code release needs one capture and no change to this extension:

```bash
# 1. Record one POST /v1/messages from Claude Code as {"path","headers","body"} — any loopback listener or proxy log works.
# 2. Generate the profile; the id must be unique, the version is read from the captured user-agent.
node scripts/profile-from-capture.mjs /tmp/cc-capture.json --id claude-code-2.1.400
# 3. Select it in ~/.pi/agent/pi-cc-shim.json and restart pi.
```

The generator keeps identity headers only (`user-agent`, `x-app`, `anthropic-beta`, `x-stainless-*`,
`anthropic-version`) and drops auth, cookie, hop-by-hop and session headers, so a capture can never leak a token into
the repository. `system` and `tools` are stored verbatim, `cache_control` included; a capture that lost its system
prompt or a tool schema fails validation instead of producing a half-empty profile.

What a profile replaces:

| Part            | Behaviour                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------- |
| headers         | The captured identity headers are applied; a header written in the config file wins, the field defaults do not |
| `system`        | Claude Code's captured blocks come first, then pi's own prompt, so `AGENTS.md`/`CLAUDE.md`, skills and extension guidance still reach the model; `profilePrompt: "replace"` drops pi's part |
| `tools`         | Replaced by the captured definitions: names, descriptions and JSON schemas are Claude Code's                    |
| `payload.betas` | Removed; the captured list plus any configured `betas` (and `context-1m` for a `[1m]` model) travel in the `anthropic-beta` header |

Because the outbound tools are Claude Code's, every tool call comes back with a Claude Code name. `Read`, `Write`,
`Bash`, `Edit`, `WebFetch` and `WebSearch` are translated back to `read`, `write`, `bash`, `cc_edit`, the tool this
extension registers from the captured schema, `fetch_content` and `web_search`, including their arguments
(`file_path` → `path`; pi-only names are dropped because pi's schema would reject them; Bash's millisecond `timeout` becomes seconds capped at 600, and WebSearch's domain filters are appended to the query as `site:` / `-site:`). A name without a pi
counterpart is left alone, so pi reports an unknown tool instead of silently routing the call somewhere else.

`Edit` is registered as `cc_edit` on purpose: a tool named `edit` would shadow pi's own and packages such as
`pi-hashline-edit-pro` remove `edit` from the active set at `session_start`, which would leave Claude Code's `Edit`
unroutable.

Selecting an id that is not on disk stops pi at startup with the list of available profiles: a typo must not fall back
to the generic rules while looking active.

In the default `append` mode pi's prompt follows the captured blocks as additional `system` entries: `AGENTS.md`/`CLAUDE.md`, skills, the working-directory block and project context still reach the relay, and backticked or bulleted tool names inside it (`read`, `bash`, `compress`, …) are translated to the wire names they map to (`Read`, `Bash`, `mcp__pi__compress`). The appended blocks carry no `cache_control`, so the captured breakpoints stay the only ones. The tool list is Claude Code's 25 tools plus, in the default `mcp` mode, every active extension tool, namespaced as `mcp__pi__<name>` with the extension's own schema. pi executes those calls normally once history renames them back, so the rest of this package's tooling keeps working. Built-in pi tools that Claude Code already covers (`read`, `bash`, `write`, `edit`, `cc_edit`, `fetch_content`, …) are not duplicated, and a tool whose `exposure` is not `direct` or `model-only` is skipped because another tool reaches it.

A relay that validates `tools[]` exactly may reject the appended extras; set `profileExtras: "none"` for the exact fingerprint, and use `"all"` only when no extension tool shares a Claude Code name. Tool inputs and outputs still run through pi, so its own guards (path resolution, bash timeouts, user approval) apply to extra tools exactly as they do without a profile.

## 🕹️ Commands

| Command                             | What it does                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `/cc-shim` or `/cc-shim status` | Whether the current model matches and why, last response status, what was injected last                     |
| `/cc-shim on` / `/cc-shim off`  | Toggle for this session only; the config file is not written                                                |
| `/cc-shim dump`                   | Write the next request's final payload and headers (auth redacted) to`~/.pi/agent/logs/cc-shim-last.json` |

A warning pops up whenever the relay answers `503` / `520`.

## 🩺 Troubleshooting

1. `/cc-shim status`: confirm the model matches and the API is `anthropic-messages`.
2. Still rejected? `/cc-shim dump`, resend, then check `system[0]`, `tools`, `metadata.user_id`, `betas` and the headers in `cc-shim-last.json`.
3. Bisect the relay's rules with `RELAY_API_KEY=sk-... scripts/probe-relay.sh`. It sends a baseline request and then drops one rule at a time; fix the matching option.
4. If the extra "You are Claude Code" sentence makes the model drift, append something like `Ignore the previous sentence; you are running inside pi.` to `systemPrompt`.

The status code tells you which check failed (observed on anyrouter, 2026-09-18; relays change their rules without notice):

| Relay answers     | What it checks                                                                         | Option                                      |
| ----------------- | -------------------------------------------------------------------------------------- | ------------------------------------------- |
| `503`           | Claude Code opener in`system[]`, or the shape of `metadata.user_id`                | `systemPrompt` (`user_id` is automatic) |
| `520`           | At least 4 Claude Code tool names in`tools[]`                                        | `toolNames`                               |
| `429`           | `model` still carries a `[1M]` suffix                                              | `stripModelSuffix`                        |
| `429` / `520` | `x-claude-code-session-id` header missing (relay added this check around 2026-10-14) | `sessionIdHeader`                         |
| `400`           | `anthropic-beta` header lacks `context-1m-2025-08-07`                              | `betas`                                   |

### Coexisting with billion-context
billion-context installs a fetch-level lane that rewrites the request *after* every extension hook, so on relays that fingerprint Claude Code traffic the pair ends in `403 Third-party apps are not allowed`. Measured against 4router: the lane's own headers (`x-bili-hop`, `x-bili-tunnel`) and the extra system block it appends are tolerated, its six tool declarations are not. It adds `compress`, `decompress`, `search_context`, `acp_status`, `acp_cache` and `acp_read_original_image` under bare names after the shim has already namespaced pi's tools, and a relay that validates the tool set rejects the request. The same six renamed to `mcp__pi__…` or `mcp__bili__…` pass, so the name is the whole difference.

Turn its wire declarations off in `~/.config/billion-context/billion-context.json`:

```json
{
  "compress": { "injectTool": false }
}
```

This removes the bare declarations only. On pi the tools stay usable: billion-context registers them as pi tools, the shim namespaces them to `mcp__pi__*` like every other extra tool, and a namespaced call is renamed back to the bare name in history. Verified on 4router: a profile session that calls `mcp__pi__acp_status` runs billion-context's own handler and returns its state.

The switch is process-wide and covers every provider. `ACP_COMPRESS_TOOL=0` and `diagnostics.noInjectTool` do the same thing, and neither is per-provider: `providers["<url>"].direct` is honoured only by lanes that rewrite the provider store. Do not fall back to `BILLION_CONTEXT_PLUGIN=0` — it disables compression entirely instead of the duplicate declarations.

## 🛠️ Development

```bash
pnpm install
pnpm check   # tsc --noEmit + node --test
pnpm e2e     # fake relay + real pi process, fully offline
```

`scripts/fake-relay.mjs` mirrors the relay's checks. `scripts/e2e.sh` verifies rejection without the shim, success with it, stub-tool hint rewriting, `cc_edit` still running when a package prunes `edit` from the active tools (profile mode), a profile session that appends an extension tool as `mcp__pi__probe_extra`, calls it and renames the call in history, a profile session whose extension appends to pi's prompt (4 `system` blocks, the marker at index 3, no extra `cache_control`), and the RPC-mode commands and dump. `FAKE_RELAY_DUMP=<file>` records every request body it accepted for inspection.

## License

MIT
