# opencode-memory-sync

Automatically sync your **opencode** sessions to a **MemOS** project when a session goes idle — no manual “remember this” prompts.

It is generic: it reads the MemOS credentials from your `memos-mcp` MCP entry in `~/.config/opencode/opencode.json`, so it writes to **whatever MemOS project that API key belongs to**. Switching the API key switches the target project.

## How it works

- Hooks the opencode `session.idle` event.
- Pulls the session's messages via `client.session.messages(...)`.
- Keeps a per-session cursor in `~/.local/share/opencode-memory-sync/state.json`, so only **new** messages are sent (no duplicates).
- Derives the same `conversation_id` the MemOS MCP uses (`md5(user_id + "\n" + first user message)`).
- POSTs to `POST <base>/add/message` with `Authorization: Token <MEMOS_API_KEY>`:

```json
{
  "user_id": "you@example.com",
  "conversation_id": "<md5>",
  "messages": [{ "role": "user", "content": "..." }, { "role": "assistant", "content": "..." }],
  "source": "MEMOS"
}
```

MemOS does the memory extraction server-side.

## Install

Add to `~/.config/opencode/opencode.json`:

```json
{
  "plugin": [
    ["file:///Users/ama/Repositories/opencode-memory-sync/index.ts", { "match": ["kirimwa"] }]
  ]
}
```

Then **restart opencode**. It requires a `memos-mcp` server entry (with `MEMOS_API_KEY` / `MEMOS_USER_ID`) in the same config, or the `MEMOS_*` env vars.

## Options

- `match` (`string[]`, optional): only sync sessions whose `worktree`, `directory`, or message content contains one of these strings (case-insensitive). Empty/omitted = sync every session. Use this to keep a specific MemOS project clean.

## Files / state

- State (per-session cursor): `~/.local/share/opencode-memory-sync/state.json`
- Log: `~/.local/share/opencode-memory-sync/plugin.log`

## Security

- No secrets are stored in this repo; credentials are read from your opencode config at runtime.
- Only text parts of messages are sent; tool output is ignored.
- Message content is capped at 8,000 chars each.

## License

MIT
