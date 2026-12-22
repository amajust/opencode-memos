// @ts-nocheck
/**
 * @9to9/opencode-memos
 *
 * opencode V2 equivalent of the official MemOS Cloud lifecycle plugin:
 *   - Recall:   session hook "context"              -> POST /search/memory -> inject context
 *   - Add:      event "session.execution.succeeded" -> POST /add/message
 *
 * Requires OpenCode >= 2.x (V2 plugin API: `Plugin.define` with `id` + `setup`).
 * V1 (`@opencode-ai/plugin`, default export function) is not supported.
 *
 * Credentials are read from the `memos-mcp` server entry in
 * ~/.config/opencode/opencode.json (or opencode.jsonc / MEMOS_* env vars), so
 * it writes to whichever MemOS project that API key belongs to.
 *
 * Install (opencode.json):
 *   "plugins": [
 *     {
 *       "package": "@9to9/opencode-memos@latest",
 *       "options": {
 *         "match": ["kirimwa"],
 *         "knowledgebaseIds": ["base-..."],
 *         "tags": ["kirimwa", "opencode"]
 *       }
 *     }
 *   ]
 *
 * Options:
 *   match[]                 only act on sessions whose dir/canonical/title/content contains one (ci). [] = all
 *   knowledgebaseIds[]      KB ids passed to /search/memory
 *   allowKnowledgebaseIds[] KB ids passed to /add/message (allow_knowledgebase_ids)
 *   tags[]                  KB ids / tags for /add/message
 *   recallEnabled           default true
 *   addEnabled              default true
 *   memoryLimit             default 6
 *   preferenceLimit         default 5
 *   relativity              optional 0..1
 *   recallThrottleMs        min gap between searches per session (default 3000)
 *   recallCacheTtlMs        reuse identical query result (default 60000)
 *   timeoutMs               HTTP timeout for recall (default 6000)
 *   addTimeoutMs            HTTP timeout for add/message (default max(timeoutMs, 20000))
 */
import { createHash } from "node:crypto"
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"

const RECALL_MARKER = "## MemOS recall"
const STALE_LOCK_MS = 60_000
const MAX_MESSAGE_CHARS = 8_000
const MAX_BATCH_MESSAGES = 10
const MAX_BATCH_CHARS = 16_000
const MAX_RECALL_ITEM_CHARS = 1_500
const MAX_RECALL_TOTAL_CHARS = 6_000
const RECENT_IDS_WINDOW = 8

function getDataDir() {
  return process.env.MEMOS_DATA_DIR || join(homedir(), ".local", "share", "opencode-memory-sync")
}

function getConfigCandidates() {
  if (process.env.OPENCODE_CONFIG_PATH) return [process.env.OPENCODE_CONFIG_PATH]
  const dirs = []
  if (process.env.XDG_CONFIG_HOME) dirs.push(join(process.env.XDG_CONFIG_HOME, "opencode"))
  dirs.push(join(homedir(), ".config", "opencode"))
  const out = []
  for (const d of dirs) {
    out.push(join(d, "opencode.json"), join(d, "opencode.jsonc"))
  }
  return out
}

function ensureDir(dir = getDataDir()) {
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* ignore */
  }
}

function log(msg) {
  try {
    const dir = getDataDir()
    ensureDir(dir)
    appendFileSync(join(dir, "plugin.log"), `[${new Date().toISOString()}] ${msg}\n`)
  } catch {
    /* never break the session */
  }
}

function listOf(v) {
  return Array.isArray(v) ? v.map((s) => String(s)).filter(Boolean) : []
}

function normDir(d) {
  return String(d || "").replace(/\/+$/, "")
}

/**
 * Strip `//` and block comments outside JSON string literals, plus trailing
 * commas before `}` or `]`, so OpenCode JSONC configs parse cleanly.
 */
function parseJsonc(raw) {
  let out = ""
  let inStr = false
  let esc = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    const next = raw[i + 1]
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") i++
      out += "\n"
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++
      i++
      continue
    }
    out += ch
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, "$1"))
}

function readCreds() {
  let apiKey = process.env.MEMOS_API_KEY || ""
  let userId = process.env.MEMOS_USER_ID || ""
  let baseUrl = process.env.MEMOS_BASE_URL || ""
  let source = process.env.MEMOS_SOURCE || ""

  for (const cfgPath of getConfigCandidates()) {
    if (!existsSync(cfgPath)) continue
    try {
      const cfg = parseJsonc(readFileSync(cfgPath, "utf8"))
      const env = (cfg && cfg.mcp && cfg.mcp["memos-mcp"] && cfg.mcp["memos-mcp"].environment) || {}
      apiKey = apiKey || env.MEMOS_API_KEY || ""
      userId = userId || env.MEMOS_USER_ID || ""
      baseUrl = baseUrl || env.MEMOS_BASE_URL || ""
      source = source || env.MEMOS_SOURCE || ""
      break
    } catch (e) {
      log(`config read failed (${cfgPath}): ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  return {
    apiKey,
    userId,
    baseUrl: (baseUrl || "https://memos.memtensor.cn/api/openmem/v1").replace(/\/+$/, ""),
    source: source || "MEMOS",
  }
}

function loadState() {
  try {
    const j = JSON.parse(readFileSync(join(getDataDir(), "state.json"), "utf8"))
    return j && typeof j === "object" ? j : {}
  } catch {
    return {}
  }
}

function saveState(s) {
  try {
    const dir = getDataDir()
    ensureDir(dir)
    writeFileSync(join(dir, "state.json"), JSON.stringify(s))
  } catch (e) {
    log("state save failed: " + (e instanceof Error ? e.message : String(e)))
  }
}

function normalizeStateEntry(raw) {
  if (Number.isInteger(raw) && raw >= 0) {
    return { cursor: raw, ids: [], conversationId: "" }
  }
  if (raw && typeof raw === "object") {
    const ids = Array.isArray(raw.ids)
      ? raw.ids.filter((id) => typeof id === "string" && id)
      : typeof raw.lastId === "string" && raw.lastId
        ? [raw.lastId]
        : []
    return {
      cursor: Number.isInteger(raw.cursor) && raw.cursor >= 0 ? raw.cursor : 0,
      ids,
      conversationId: typeof raw.conversationId === "string" ? raw.conversationId : "",
    }
  }
  return { cursor: 0, ids: [], conversationId: "" }
}

/**
 * Determine the first unsynced index in `entries`, resilient to both turn
 * reverts and context compaction (which shrink `entries.length`).
 */
function resolveStartIndex(entries, rec) {
  if (rec.ids.length > 0) {
    for (let k = rec.ids.length - 1; k >= 0; k--) {
      const targetId = rec.ids[k]
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i] && entries[i].id === targetId) return i + 1
      }
    }
    // None of the recent synced IDs exist in `entries`: context was compacted
    // past the recent window (or completely reset). Resume after the latest
    // compaction boundary so new turns keep syncing.
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i] && entries[i].type === "compaction") return i + 1
    }
    return rec.cursor <= entries.length ? rec.cursor : 0
  }
  if (rec.cursor <= entries.length) return rec.cursor
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i] && entries[i].type === "compaction") return i + 1
  }
  return 0
}

function buildStateEntry(entries, endIdx, conversationId) {
  const sliceStart = Math.max(0, endIdx - RECENT_IDS_WINDOW)
  const ids = entries
    .slice(sliceStart, endIdx)
    .map((e) => (e && typeof e.id === "string" ? e.id : ""))
    .filter(Boolean)
  return {
    cursor: endIdx,
    lastId: ids[ids.length - 1] || "",
    ids,
    conversationId,
  }
}

/**
 * Flatten a V2 `session.context()` entry into `{ role, content }`.
 * V2 returns a discriminated union (`type: "user" | "assistant" | ...`), not the
 * V1 `{ info: { role }, parts }` shape. Only `type === "text"` assistant parts
 * are captured (excluding internal `reasoning` scratchpad and tool outputs).
 */
function mapMessage(m) {
  if (!m || typeof m !== "object") return null
  switch (m.type) {
    case "user":
      return { role: "user", content: String(m.text || "").trim() }
    case "assistant": {
      const content = (Array.isArray(m.content) ? m.content : [])
        .filter((p) => p && p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("\n")
        .trim()
      return { role: "assistant", content }
    }
    case "synthetic":
    case "system":
    case "skill":
      // Notices and skill activations: keep them out of the recall query by
      // never mapping them to role "user".
      return { role: "system", content: String(m.text || "").trim() }
    default:
      return null
  }
}

function extractLastUserFromHookMessages(messages) {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== "user") continue
    if (typeof m.content === "string" && m.content.trim()) return m.content.trim()
    if (Array.isArray(m.content)) {
      const text = m.content
        .filter((p) => p && p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("\n")
        .trim()
      if (text) return text
    }
  }
  return ""
}

async function postJson(baseUrl, apiKey, path, body, timeoutMs) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(baseUrl + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Token " + apiKey },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      return { ok: false, status: res.status, error: text.slice(0, 300) }
    }
    const data = await res.json().catch(() => null)
    // MemOS answers HTTP 200 with a non-zero `code` for API-level failures
    // (key scope, quota, malformed payload). Those must not advance the cursor.
    if (data && typeof data.code === "number" && data.code !== 0) {
      const detail = String(data.message || data.msg || data.error || "")
      return {
        ok: false,
        status: res.status,
        code: data.code,
        error: ("code " + data.code + (detail ? ": " + detail : "")).slice(0, 300),
      }
    }
    return { ok: true, data }
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Unwrap MemOS `{ code: 0, data: { memory_detail_list, preference_detail_list } }`
 * envelope (while still accepting flat objects for backwards compatibility).
 */
function formatRecall(raw) {
  const payload =
    raw && typeof raw === "object" && raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)
      ? raw.data
      : raw
  const mem = Array.isArray(payload && payload.memory_detail_list)
    ? payload.memory_detail_list.map((x) => x && x.memory_value)
    : []
  const pref = Array.isArray(payload && payload.preference_detail_list)
    ? payload.preference_detail_list.map((x) => x && (x.preference || x.memory_value))
    : []
  const seen = new Set()
  const items = []
  for (const s of [...mem, ...pref]) {
    const clean = String(s || "").trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    items.push(clean)
  }
  if (items.length === 0) return ""

  let out =
    "\n## MemOS recall\nRelevant memories from prior sessions. Use only if relevant to the current request; if they conflict with the user's latest message, prefer the user's message.\n"
  let total = 0
  for (const it of items) {
    const line = "- " + it.replace(/\s+/g, " ").slice(0, MAX_RECALL_ITEM_CHARS) + "\n"
    if (total + line.length > MAX_RECALL_TOTAL_CHARS) break
    out += line
    total += line.length
  }
  return out
}

function buildMessageBatches(entries, startIdx) {
  const batches = []
  let current = []
  let currentChars = 0
  let lastEntryIdx = startIdx

  for (let i = startIdx; i < entries.length; i++) {
    const m = mapMessage(entries[i])
    lastEntryIdx = i + 1
    if (!m || !m.content || (m.role !== "user" && m.role !== "assistant")) continue
    const content = m.content.slice(0, MAX_MESSAGE_CHARS)
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_MESSAGES || currentChars + content.length > MAX_BATCH_CHARS)
    ) {
      batches.push({ messages: current, endIdx: i })
      current = []
      currentChars = 0
    }
    current.push({ role: m.role, content })
    currentChars += content.length
  }

  if (current.length > 0) {
    batches.push({ messages: current, endIdx: lastEntryIdx })
  }
  return batches
}

/**
 * Cross-process per-session lock. One plugin instance exists per known location,
 * and every instance receives the same turn-completion event, so without this
 * the same turn could be posted more than once.
 */
function acquireLock(sessionID) {
  try {
    const lockDir = join(getDataDir(), "locks")
    mkdirSync(lockDir, { recursive: true })
    const safe = String(sessionID).replace(/[^a-zA-Z0-9._-]/g, "_")
    const path = join(lockDir, safe + ".lock")
    const take = () => {
      const fd = openSync(path, "wx")
      closeSync(fd)
      return () => {
        try {
          unlinkSync(path)
        } catch {
          /* ignore */
        }
      }
    }
    try {
      return take()
    } catch {
      try {
        // Break locks left behind by a crashed instance.
        if (Date.now() - statSync(path).mtimeMs > STALE_LOCK_MS) {
          unlinkSync(path)
          return take()
        }
      } catch {
        /* ignore */
      }
      return null
    }
  } catch {
    return null
  }
}

export default Plugin.define({
  id: "opencode-memos",

  async setup(ctx) {
    const opt = ctx.options || {}
    const match = listOf(opt.match).map((s) => s.toLowerCase())
    const knowledgebaseIds = listOf(opt.knowledgebaseIds)
    const allowKnowledgebaseIds = listOf(opt.allowKnowledgebaseIds)
    const tags = listOf(opt.tags)
    const recallEnabled = opt.recallEnabled !== false
    const addEnabled = opt.addEnabled !== false
    const memoryLimit = Number(opt.memoryLimit) || 6
    const preferenceLimit = Number(opt.preferenceLimit) || 5
    const relativity = typeof opt.relativity === "number" ? opt.relativity : undefined
    const recallThrottleMs = Number.isFinite(opt.recallThrottleMs) ? Number(opt.recallThrottleMs) : 3000
    const recallCacheTtlMs = Number.isFinite(opt.recallCacheTtlMs) ? Number(opt.recallCacheTtlMs) : 60000
    const timeoutMs = Number(opt.timeoutMs) || 6000
    const addTimeoutMs = Number(opt.addTimeoutMs) || Math.max(timeoutMs, 20000)

    const directory = normDir(ctx.location && ctx.location.directory)
    const canonical =
      normDir(ctx.location && ctx.location.project && ctx.location.project.canonical) || directory

    const inflight = new Set()
    const recallCache = new Map() // sessionID -> { query, ts, block }
    const sessionMetaCache = new Map() // sessionID -> { dir, title }

    async function getSessionMeta(sessionID) {
      if (sessionMetaCache.has(sessionID)) return sessionMetaCache.get(sessionID)
      if (!ctx.session || typeof ctx.session.get !== "function") return { dir: "", title: "" }
      try {
        const info = await ctx.session.get({ sessionID })
        const meta = {
          dir: normDir(info && info.location && info.location.directory),
          title: (info && info.title) || "",
        }
        if (meta.dir || meta.title) sessionMetaCache.set(sessionID, meta)
        return meta
      } catch {
        return { dir: "", title: "" }
      }
    }

    async function getSession(sessionID, extraDir = "") {
      const meta = await getSessionMeta(sessionID)
      const ownerDir = normDir(extraDir) || meta.dir || ""
      const result = await ctx.session.context({ sessionID })
      const entries = Array.isArray(result) ? result : []
      const mapped = entries.map(mapMessage).filter((m) => m && m.content)
      const switchedDirs = entries
        .filter((e) => e && e.type === "location-switched" && e.location && e.location.directory)
        .map((e) => e.location.directory)
      const sessionDir = ownerDir || directory
      const sessionCanonical = sessionDir === directory ? canonical : sessionDir
      const hay = [
        sessionDir,
        sessionCanonical,
        meta.title,
        ...switchedDirs,
        ...mapped.map((m) => m.content),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
      return { entries, mapped, hay, ownerDir }
    }

    function ownsLocation(ownerDir) {
      const clean = normDir(ownerDir)
      return !clean || !directory || clean === directory
    }

    function inScope(hay) {
      return match.length === 0 || match.some((k) => hay.includes(k))
    }

    async function recall(sessionID, hookMessages) {
      try {
        const { apiKey, userId, baseUrl, source } = readCreds()
        if (!apiKey || !userId) return ""

        const { mapped, hay, ownerDir } = await getSession(sessionID)
        if (!ownsLocation(ownerDir)) return ""
        const fallbackUser = extractLastUserFromHookMessages(hookMessages)
        if (!inScope(fallbackUser ? `${hay} ${fallbackUser.toLowerCase()}` : hay)) return ""

        const lastUserEntry = [...mapped].reverse().find((m) => m.role === "user")
        const userText = (lastUserEntry && lastUserEntry.content) || fallbackUser
        if (!userText) return ""

        const query = userText.slice(0, 1000)
        const now = Date.now()
        const cache = recallCache.get(sessionID)
        if (cache && cache.query === query && now - cache.ts < recallCacheTtlMs) return cache.block
        if (cache && now - cache.ts < recallThrottleMs) return cache.block || ""

        const body = {
          query,
          user_id: userId,
          memory_limit_number: memoryLimit,
          include_preference: true,
          preference_limit_number: preferenceLimit,
          source,
        }
        if (knowledgebaseIds.length) body.knowledgebase_ids = knowledgebaseIds
        if (typeof relativity === "number") body.relativity = relativity

        const res = await postJson(baseUrl, apiKey, "/search/memory", body, timeoutMs)
        const block = res.ok ? formatRecall(res.data) : ""
        if (!res.ok) log(`search/memory failed (${res.status}): ${res.error}`)
        recallCache.set(sessionID, { query, ts: now, block })
        return block
      } catch (e) {
        log("recall error: " + (e instanceof Error ? e.message : String(e)))
        return ""
      }
    }

    async function add(sessionID, trigger, eventDir = "") {
      if (!addEnabled || !sessionID || !ownsLocation(eventDir) || inflight.has(sessionID)) return
      inflight.add(sessionID)
      let release = null
      try {
        const { apiKey, userId, baseUrl, source } = readCreds()
        if (!apiKey || !userId) return

        // Pre-check ownership and scope before touching the file lock so an
        // unrelated location instance never starves an in-scope sibling instance.
        const initial = await getSession(sessionID, eventDir)
        if (!ownsLocation(initial.ownerDir) || !initial.entries.length || !inScope(initial.hay)) {
          return
        }

        const preState = normalizeStateEntry(loadState()[sessionID])
        if (resolveStartIndex(initial.entries, preState) >= initial.entries.length) return

        release = acquireLock(sessionID)
        if (!release) {
          log(`add skipped (lock busy) session=${sessionID} trigger=${trigger}`)
          return
        }

        const { entries, mapped, hay, ownerDir } = await getSession(sessionID, eventDir)
        if (!ownsLocation(ownerDir) || !entries.length || !inScope(hay)) return

        // Re-read the cursor inside the lock: a sibling instance may have written
        // this turn while we were waiting.
        const state = loadState()
        const rec = normalizeStateEntry(state[sessionID])
        const startIdx = resolveStartIndex(entries, rec)
        if (startIdx >= entries.length) return

        const firstUserObj = mapped.find((m) => m.role === "user") || mapped[0]
        const firstUser = (firstUserObj && firstUserObj.content) || sessionID
        const conversationId =
          rec.conversationId || createHash("md5").update(userId + "\n" + firstUser).digest("hex")

        const batches = buildMessageBatches(entries, startIdx)
        if (batches.length === 0) {
          state[sessionID] = buildStateEntry(entries, entries.length, conversationId)
          saveState(state)
          return
        }

        let syncedCount = 0
        for (const batch of batches) {
          const body = {
            user_id: userId,
            conversation_id: conversationId,
            messages: batch.messages,
            source,
          }
          if (tags.length) body.tags = tags
          if (allowKnowledgebaseIds.length) body.allow_knowledgebase_ids = allowKnowledgebaseIds

          const res = await postJson(baseUrl, apiKey, "/add/message", body, addTimeoutMs)
          if (!res.ok) {
            log(`add/message failed (${res.status}): ${res.error}`)
            return
          }
          // Advance and persist cursor after each batch so partial progress is
          // preserved and sessions never wedge on MemOS input token limits.
          const latestState = loadState()
          latestState[sessionID] = buildStateEntry(entries, batch.endIdx, conversationId)
          saveState(latestState)
          syncedCount += batch.messages.length
        }

        log(`synced ${syncedCount} message(s) session=${sessionID} trigger=${trigger}`)
      } catch (e) {
        log("add error: " + (e instanceof Error ? e.message : String(e)))
      } finally {
        if (release) release()
        inflight.delete(sessionID)
      }
    }

    // --- Recall: inject MemOS context into every model request -----------------
    const contextHook = await ctx.session.hook("context", async (event) => {
      if (!recallEnabled) return
      const sessionID = event && event.sessionID
      if (!sessionID || !Array.isArray(event.system)) return
      // Several instances may observe the same request; inject only once.
      if (
        event.system.some(
          (part) => part && typeof part.text === "string" && part.text.includes(RECALL_MARKER),
        )
      ) {
        return
      }
      const block = await recall(sessionID, event.messages)
      if (block) event.system.push({ type: "text", text: block })
    })

    // --- Add: sync the conversation to MemOS when a turn finishes --------------
    // V2 dev does not emit "session.idle" for a completed turn; the terminal
    // event is "session.execution.succeeded". Keep "session.idle" for builds that
    // still emit it. Failed turns are intentionally not stored (they would keep
    // unanswered user messages).
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({
          types: ["session.execution.succeeded", "session.idle"],
          signal: controller.signal,
        })) {
          const sessionID = ev && ev.data && ev.data.sessionID
          const eventDir = (ev && ev.location && ev.location.directory) || ""
          if (sessionID) await add(sessionID, ev && ev.type, eventDir)
        }
      } catch (e) {
        // Aborted during cleanup is expected; anything else is worth logging.
        if (!controller.signal.aborted) {
          log("event subscription error: " + (e instanceof Error ? e.message : String(e)))
        }
      }
    })()

    log(`loaded (dir=${directory})`)

    return () => {
      controller.abort()
      return contextHook.dispose().catch(() => {})
    }
  },
})
