# @9to9/opencode-memos

> Persistent memory for [opencode](https://opencode.ai) — automatically **recalls** relevant memories before each prompt and **stores** new conversation turns after each run, backed by [MemOS Cloud](https://memos.memtensor.cn).

This is the **opencode** counterpart to the official MemOS Cloud lifecycle plugin (`@memtensor/memos-cloud-openclaw-plugin`, built for OpenClaw/Moltbot/ClawDBot). It ports the same lifecycle — **recall → answer → add** — to opencode's plugin hooks.

---

## Table of contents

- [Why](#why)
- [How it works](#how-it-works)
- [Lifecycle parity](#lifecycle-parity)
- [Requirements](#requirements)
- [Installation](#installation)
- [Configuration](#configuration)
  - [Options](#options)
  - [Credentials](#credentials)
- [MemOS API contract](#memos-api-contract)
- [Behavior details](#behavior-details)
- [Files and state](#files-and-state)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [FAQ](#faq)
- [License](#license)

---

## Why

LLM sessions are stateless. Without memory, every new opencode session starts from zero — it forgets decisions, IDs, deploy steps, and preferences from yesterday.

`@9to9/opencode-memos` fixes that:

- **Recall** — before the model answers, it searches your MemOS project for memories relevant to the current message and injects them into the system context.
- **Add** — when the session goes idle, it sends the new turns to MemOS, which extracts durable memories server-side.

No manual "remember this" prompts. No extra tools to call. It just happens.

---

## How it works

```
                 ┌─────────────────────────────┐
 user message ──▶│ experimental.chat.system.   │
                 │ transform                   │
                 │  → find last user message   │
                 │  → POST /search/memory      │
                 │  → append "## MemOS recall" │
                 │    to system context        │
                 └──────────────┬──────────────┘
                                │
                          LLM answers
                                │
                 ┌──────────────▼──────────────┐
                 │ event: session.idle         │
                 │  → read new messages        │
                 │  → POST /add/message        │
                 └─────────────────────────────┘
```

1. **Recall** (`experimental.chat.system.transform`): reads the session messages, takes the latest user message as the query, calls `POST /search/memory`, and appends a formatted `## MemOS recall` block to `output.system`.
2. **Add** (`session.idle`): reads the session messages, sends only the **new** messages since the last sync (per-session cursor), and updates the cursor on success.

Both steps are **fail-open**: network errors, timeouts, or bad responses are logged and never break the session.

---

## Lifecycle parity

| Capability | Official MemOS Cloud (OpenClaw) | This plugin (opencode) |
|---|---|---|
| Host | OpenClaw / Moltbot / ClawDBot | **opencode** |
| Recall / inject | `before_prompt_build` → `/search/memory` | `experimental.chat.system.transform` → `/search/memory` ✅ |
| Add | `agent_end` → `/add/message` | `session.idle` → `/add/message` ✅ |
| Auth | `Authorization: Token <key>` | same ✅ |
| Conversation id | `md5(user_id + "\n" + first message)` | same ✅ |
| Tags / KB ids | `tags`, `allow_knowledgebase_ids`, `knowledgebase_ids` | same ✅ |
| Dedup | snapshot-based | per-session cursor ✅ |
| Config UI | local web UI (`:38463`) | — (uses `opencode.json`) |
| Multi-agent / env-file resolution / update check | yes | — (not applicable / not implemented) |

The **core lifecycle is equivalent**. Host-specific extras (config UI, multi-agent isolation, env-file precedence, self-update) are intentionally out of scope because opencode resolves plugins and config differently.

---

## Requirements

- [opencode](https://opencode.ai) (plugin hooks `experimental.chat.system.transform` and `session.idle`)
- A MemOS Cloud API key (`mpg-…`) — https://memos-dashboard.openmem.net/cn/apikeys/
- A `MEMOS_USER_ID` (typically your email)
- Node/Bun runtime as used by opencode (the plugin only uses `node:` builtins and global `fetch`)

No npm dependencies.

---

## Installation

### Option A — npm (recommended for everyone else)

Install from the npm registry (name on npm: `@9to9/opencode-memos`) and reference it by package name in `~/.config/opencode/opencode.json` (or a project `opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "@9to9/opencode-memos",
      {
        "match": ["kirimwa"],
        "knowledgebaseIds": ["base-xxxxxxxx"],
        "tags": ["kirimwa", "opencode"]
      }
    ]
  ]
}
```

Pin a version with `"@9to9/opencode-memos@0.1.0"`.

### Option B — local file (development / private)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "file:///Users/ama/Repositories/opencode-memory-sync/index.ts",
      {
        "match": ["kirimwa"],
        "knowledgebaseIds": ["base-xxxxxxxx"],
        "tags": ["kirimwa", "opencode"]
      }
    ]
  ]
}
```

> Prefer a stable location (clone somewhere permanent) — the `file://` path must resolve after a restart.

Then **restart opencode** (plugins load at startup; config is not hot-reloaded).

The plugin also needs a `memos-mcp` entry so it can read credentials (see [Credentials](#credentials)), e.g.:

```json
{
  "mcp": {
    "memos-mcp": {
      "type": "local",
      "command": ["npx", "-y", "@memtensor/memos-api-mcp@latest"],
      "enabled": true,
      "environment": {
        "MEMOS_API_KEY": "mpg-…",
        "MEMOS_USER_ID": "you@example.com"
      }
    }
  }
}
```

> Prefer a stable location for the file (e.g. clone the repo somewhere permanent) — the `file://` path must resolve after a restart.

---

## Configuration

Options are passed as the second element of the plugin tuple. All are optional.

### Options

| Option | Type | Default | Description |
|---|---|---|---|
| `match` | `string[]` | `[]` | Only act on sessions whose `worktree`, `directory`, or message content contains one of these strings (case-insensitive). `[]` = every session. Use this to keep a project's memory isolated. |
| `knowledgebaseIds` | `string[]` | `[]` | Knowledge base ids sent to `/search/memory` (recall from curated docs). |
| `allowKnowledgebaseIds` | `string[]` | `[]` | KB ids sent to `/add/message` as `allow_knowledgebase_ids`. |
| `tags` | `string[]` | `[]` | Tags attached to `/add/message`. |
| `recallEnabled` | `boolean` | `true` | Enable recall injection. |
| `addEnabled` | `boolean` | `true` | Enable add-on-idle. |
| `memoryLimit` | `number` | `6` | Factual memories to recall (`memory_limit_number`). |
| `preferenceLimit` | `number` | `5` | Preference memories to recall (`preference_limit_number`). |
| `relativity` | `number` | — | Relevance threshold `0..1` for `/search/memory`. |
| `recallThrottleMs` | `number` | `3000` | Min gap between searches per session. |
| `recallCacheTtlMs` | `number` | `60000` | Reuse an identical-query result for this long. |
| `timeoutMs` | `number` | `6000` | HTTP timeout per request (both endpoints). |

### Credentials

Resolution order:

1. Environment variables `MEMOS_API_KEY`, `MEMOS_USER_ID`, `MEMOS_BASE_URL`, `MEMOS_SOURCE`
2. `mcp.memos-mcp.environment` in `~/.config/opencode/opencode.json`

`MEMOS_BASE_URL` defaults to `https://memos.memtensor.cn/api/openmem/v1`.
`MEMOS_SOURCE` defaults to `MEMOS`.

---

## MemOS API contract

Auth header on every request:

```
Authorization: Token <MEMOS_API_KEY>
Content-Type: application/json
```

### Recall — `POST {base}/search/memory`

```json
{
  "query": "<latest user message>",
  "user_id": "you@example.com",
  "memory_limit_number": 6,
  "include_preference": true,
  "preference_limit_number": 5,
  "knowledgebase_ids": ["base-..."],
  "relativity": 0.4,
  "source": "MEMOS"
}
```

The plugin reads `memory_detail_list[]` and `preference_detail_list[]` from the response and formats the top entries into a `## MemOS recall` block.

### Add — `POST {base}/add/message`

```json
{
  "user_id": "you@example.com",
  "conversation_id": "<md5(user_id + \"\\n\" + first user message)>",
  "messages": [
    { "role": "user", "content": "..." },
    { "role": "assistant", "content": "..." }
  ],
  "tags": ["kirimwa", "opencode"],
  "allow_knowledgebase_ids": ["base-..."],
  "source": "MEMOS"
}
```

`conversation_id` is derived exactly like the official plugin / MemOS MCP, so memories land in the same conversation thread.

---

## Behavior details

- **Scoping (`match`).** If provided, the plugin only acts when the session's worktree, directory, or any message text contains one of the keywords. This lets you keep one MemOS project clean while running other work in the same opencode install.
- **Incremental add.** A per-session cursor (`state.json`) tracks how many message entries were already sent; only new ones are posted. No duplicate memories.
- **Recall cache.** Identical query within `recallCacheTtlMs` reuses the previous result; `recallThrottleMs` limits request frequency across rapid prompt builds (tool loops).
- **Content caps.** Text parts only (tool output ignored); each message capped at 8,000 chars, recall block at 4,000 chars.
- **Fail-open.** Any error is written to the log and the session continues normally.

---

## Files and state

| Path | Purpose |
|---|---|
| `~/.local/share/opencode-memory-sync/state.json` | Per-session cursors (dedup) |
| `~/.local/share/opencode-memory-sync/plugin.log` | Runtime log (syncs, failures) |

Delete `state.json` to force a full re-sync of new sessions; delete `plugin.log` to reset logs.

---

## Security

- **No secrets in this repo.** Credentials are read at runtime from your opencode config or env.
- Only message **text parts** are sent to MemOS; tool calls/outputs are excluded.
- Requests are scoped to the MemOS project tied to your API key.
- Timeouts are enforced; failures never interrupt opencode.

---

## Troubleshooting

**Nothing happens / no log file**
- Did you restart opencode after editing `opencode.json`?
- Verify the `file://` path exists and is a `.ts` file.
- Check `~/.local/share/opencode-memory-sync/plugin.log`.

**`add/message failed (401)`**
- Wrong/expired `MEMOS_API_KEY`, or key not set in the `memos-mcp` env / `MEMOS_API_KEY`.

**Recall is empty**
- No memories yet for this user, or `knowledgebaseIds` points to an empty KB.
- Try lowering `relativity` or raising `memoryLimit`.

**Sessions aren't syncing**
- `match` may exclude them. Use `match: []` to sync everything, or include the right keyword.

**Duplicate memories**
- Delete `state.json` and restart to reset cursors (this will resend recent messages).

**Slow prompts**
- Increase `recallThrottleMs` / `recallCacheTtlMs`, lower `memoryLimit`, or disable recall with `recallEnabled: false`.

---

## Development

The plugin has no dependencies and uses only `node:` builtins + global `fetch`.

Quick load check (Node with TS type stripping, e.g. Node 22+):

```bash
node --input-type=module -e "import('file://'"$PWD"'/index.ts').then(m=>console.log(typeof m.default))"
```

It should print `function`.

Hooks rely on the `@opencode-ai/plugin` types but do **not** import them at runtime (type-only), so no install is needed inside this repo.

---

## Distribution / maintainers

**Build the publishable bundle** (plain ESM `dist/index.js`, so both opencode and normal Node consumers can import it):

```bash
npm run build          # npx esbuild ... -> dist/index.js
npm pack               # produces 9to9-opencode-memos-X.Y.Z.tgz
```

`package.json` points `main`/`exports` at `dist/index.js` and `prepublishOnly` builds automatically before publish.

**Publish to npm** (pick one):

```bash
# manual
npm login
npm publish --access public

# or: bump version, tag, push — the Release workflow publishes
npm version patch        # creates vX.Y.Z tag
git push --follow-tags
```

**GitHub Actions** (in `.github/workflows/`):

- `ci.yml` — on push/PR: bundles with esbuild, verifies the default export, and runs `npm pack --dry-run`.
- `release.yml` — on `v*` tags (or manual dispatch): builds and runs `npm publish --access public` via **npm Trusted Publishing (OIDC)** — no token.

To enable automated publishing, register a **Trusted Publisher** on npm for `@9to9/opencode-memos`: package **Settings → Trusted publishing → GitHub Actions**, user `amajust`, repo `opencode-memos`, workflow `release.yml`. No `NPM_TOKEN` secret is needed. No Actions are required for installation — they only automate validation and publishing.

---

## FAQ

**Does it replace the `memos-mcp` MCP server?**
No. The MCP gives the model explicit `search_memory` / `add_message` tools. This plugin automates recall + add on lifecycle events. They can coexist (with a slight duplicate risk if the model also calls `add_message` manually — the accompanying instruction file disables that).

**Does it work per project?**
Yes — MemOS projects are keyed by API key. The plugin writes to whichever project the configured key belongs to; `match` keeps sessions scoped.

**Can I use it for a different MemOS project?**
Change `MEMOS_API_KEY` (and optionally `knowledgebaseIds`/`tags`) and restart.

**Is it the same as the official OpenClaw plugin?**
Same lifecycle and API; different host and a smaller feature set (no config UI/multi-agent/self-update).

---

## License

MIT © 2026 Ama
