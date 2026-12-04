# opencode-memory-sync

The **opencode** equivalent of the official MemOS Cloud lifecycle plugin: it **recalls** memories before a prompt and **adds** new messages after a run — no manual “remember this” prompts.

It is generic: credentials are read from the `memos-mcp` entry in `~/.config/opencode/opencode.json`, so it writes to **whatever MemOS project that API key belongs to**.

## Lifecycle (parity with MemOS Cloud OpenClaw plugin)

| MemOS lifecycle | opencode hook | Endpoint |
|---|---|---|
| Recall / inject | `experimental.chat.system.transform` | `POST /search/memory` |
| Add | `session.idle` | `POST /add/message` |

- **Recall:** before the model runs, it searches MemOS for the last user message and appends a `## MemOS recall` block to the system context. Results are throttled and cached per session.
- **Add:** on session idle it posts only the **new** messages (per-session cursor, no duplicates) with `tags` / `allow_knowledgebase_ids` if configured.
- **Auth:** `Authorization: Token <MEMOS_API_KEY>` (same as the official plugin).
- **Conversation id:** `md5(user_id + "\n" + first user message)` — identical to the MemOS MCP.
- Fail-open: network/timeout errors are logged and never break the session.

## Install

```json
{
  "plugin": [
    ["file:///Users/ama/Repositories/opencode-memory-sync/index.ts", {
      "match": ["kirimwa"],
      "knowledgebaseIds": ["base-..."],
      "tags": ["kirimwa", "opencode"]
    }]
  ]
}
```

Requires a `memos-mcp` server entry (`MEMOS_API_KEY`, `MEMOS_USER_ID`) in the same config, or `MEMOS_*` env vars. Restart opencode after changes.

## Options

| option | default | meaning |
|---|---|---|
| `match` | `[]` | only act on sessions whose worktree/dir/content contains one of these (case-insensitive). `[]` = all |
| `knowledgebaseIds` | `[]` | KB ids sent to `/search/memory` |
| `allowKnowledgebaseIds` | `[]` | KB ids sent to `/add/message` (`allow_knowledgebase_ids`) |
| `tags` | `[]` | tags for `/add/message` |
| `recallEnabled` | `true` | enable recall injection |
| `addEnabled` | `true` | enable add-on-idle |
| `memoryLimit` | `6` | factual memories to recall |
| `preferenceLimit` | `5` | preference memories to recall |
| `relativity` | — | relevance threshold 0..1 |
| `recallThrottleMs` | `3000` | min gap between searches per session |
| `recallCacheTtlMs` | `60000` | reuse identical query result |
| `timeoutMs` | `6000` | HTTP timeout |

## Files / state

- Cursor: `~/.local/share/opencode-memory-sync/state.json`
- Log: `~/.local/share/opencode-memory-sync/plugin.log`

## Security

- No secrets in this repo; credentials come from your opencode config at runtime.
- Only text parts are sent (tool output ignored); content capped at 8,000 chars/message and recall block at 4,000 chars.

## License

MIT
