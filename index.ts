// @ts-nocheck
/**
 * opencode-memory-sync
 *
 * opencode equivalent of the official MemOS Cloud lifecycle plugin:
 *   - Recall:   experimental.chat.system.transform -> POST /search/memory -> inject context
 *   - Add:      session.idle                       -> POST /add/message
 *
 * Credentials are read from the `memos-mcp` server entry in
 * ~/.config/opencode/opencode.json (or MEMOS_* env vars), so it writes to
 * whichever MemOS project that API key belongs to.
 *
 * Install (opencode.json):
 *   "plugin": [
 *     ["file:///Users/ama/Repositories/opencode-memory-sync/index.ts", {
 *       "match": ["kirimwa"],
 *       "knowledgebaseIds": ["base-..."],
 *       "tags": ["kirimwa", "opencode"]
 *     }]
 *   ]
 *
 * Options:
 *   match[]                 only act on sessions whose worktree/dir/content contains one (ci). [] = all
 *   knowledgebaseIds[]      KB ids passed to /search/memory
 *   allowKnowledgebaseIds[] KB ids passed to /add/message (allow_knowledgebase_ids)
 *   tags[]                  tags for /add/message
 *   recallEnabled           default true
 *   addEnabled              default true
 *   memoryLimit             default 6
 *   preferenceLimit         default 5
 *   relativity              optional 0..1
 *   recallThrottleMs        min gap between searches per session (default 3000)
 *   recallCacheTtlMs        reuse identical query result (default 60000)
 *   timeoutMs               HTTP timeout (default 6000)
 */
import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const CONFIG_PATH = join(homedir(), ".config", "opencode", "opencode.json")
const DATA_DIR = join(homedir(), ".local", "share", "opencode-memory-sync")
const STATE_PATH = join(DATA_DIR, "state.json")
const LOG_PATH = join(DATA_DIR, "plugin.log")

function ensureDir() {
  try {
    mkdirSync(DATA_DIR, { recursive: true })
  } catch {
    /* ignore */
  }
}

function log(msg) {
  try {
    ensureDir()
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`)
  } catch {
    /* never break the session */
  }
}

function listOf(v) {
  return Array.isArray(v) ? v.map((s) => String(s)).filter(Boolean) : []
}

function readCreds() {
  let apiKey = process.env.MEMOS_API_KEY || ""
  let userId = process.env.MEMOS_USER_ID || ""
  let baseUrl = process.env.MEMOS_BASE_URL || ""
  let source = process.env.MEMOS_SOURCE || "MEMOS"
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8"))
    const env = (cfg && cfg.mcp && cfg.mcp["memos-mcp"] && cfg.mcp["memos-mcp"].environment) || {}
    apiKey = apiKey || env.MEMOS_API_KEY || ""
    userId = userId || env.MEMOS_USER_ID || ""
    baseUrl = baseUrl || env.MEMOS_BASE_URL || ""
    source = process.env.MEMOS_SOURCE || env.MEMOS_SOURCE || source
  } catch (e) {
    log("config read failed: " + (e instanceof Error ? e.message : String(e)))
  }
  return {
    apiKey,
    userId,
    baseUrl: (baseUrl || "https://memos.memtensor.cn/api/openmem/v1").replace(/\/+$/, ""),
    source,
  }
}

function loadState() {
  try {
    const j = JSON.parse(readFileSync(STATE_PATH, "utf8"))
    return j && typeof j === "object" ? j : {}
  } catch {
    return {}
  }
}

function saveState(s) {
  try {
    ensureDir()
    writeFileSync(STATE_PATH, JSON.stringify(s))
  } catch (e) {
    log("state save failed: " + (e instanceof Error ? e.message : String(e)))
  }
}

function textOf(parts) {
  if (!Array.isArray(parts)) return ""
  return parts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim()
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
    return { ok: true, data: await res.json().catch(() => null) }
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }
  } finally {
    clearTimeout(timer)
  }
}

function formatRecall(data) {
  const mem = Array.isArray(data && data.memory_detail_list)
    ? data.memory_detail_list.map((x) => x && x.memory_value)
    : []
  const pref = Array.isArray(data && data.preference_detail_list)
    ? data.preference_detail_list.map((x) => x && (x.memory_value || x.preference))
    : []
  const items = [...mem, ...pref].map((s) => String(s || "").trim()).filter(Boolean)
  if (items.length === 0) return ""

  let out =
    "\n## MemOS recall\nRelevant memories from prior sessions. Use only if relevant to the current request; if they conflict with the user's latest message, prefer the user's message.\n"
  let total = 0
  for (const it of items) {
    const line = "- " + it.replace(/\s+/g, " ").slice(0, 600) + "\n"
    if (total + line.length > 4000) break
    out += line
    total += line.length
  }
  return out
}

export default async function plugin(input, options) {
  const { client, directory, worktree } = input || {}
  const opt = options || {}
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

  const inflight = new Set()
  const recallCache = new Map() // sessionID -> { query, ts, block }

  async function getSession(sessionID) {
    const args = { path: { id: sessionID } }
    if (directory) args.query = { directory }
    const result = await client.session.messages(args)
    const entries = Array.isArray(result) ? result : result && result.data ? result.data : []
    const mapped = (entries || [])
      .map((e) => ({ role: String((e && e.info && e.info.role) || ""), content: textOf(e && e.parts) }))
      .filter((m) => m.content)
    const hay = `${worktree || ""} ${directory || ""} ${mapped.map((m) => m.content).join(" ")}`.toLowerCase()
    return { entries: entries || [], mapped, hay }
  }

  function inScope(hay) {
    return match.length === 0 || match.some((k) => hay.includes(k))
  }

  async function recall(sessionID) {
    try {
      const { apiKey, userId, baseUrl, source } = readCreds()
      if (!apiKey || !userId) return ""

      const { mapped, hay } = await getSession(sessionID)
      if (!inScope(hay)) return ""
      const lastUser = [...mapped].reverse().find((m) => m.role === "user")
      if (!lastUser || !lastUser.content) return ""

      const query = lastUser.content.slice(0, 1000)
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

  async function add(sessionID) {
    if (!addEnabled || !sessionID || inflight.has(sessionID)) return
    inflight.add(sessionID)
    try {
      const { apiKey, userId, baseUrl, source } = readCreds()
      if (!apiKey || !userId) return

      const { entries, mapped, hay } = await getSession(sessionID)
      if (!entries.length || !inScope(hay)) return

      const state = loadState()
      const cursor = Number.isInteger(state[sessionID]) ? state[sessionID] : 0
      if (entries.length <= cursor) return

      const firstUser = (mapped.find((m) => m.role === "user") || mapped[0]).content
      const conversationId = createHash("md5").update(userId + "\n" + firstUser).digest("hex")

      const messages = entries
        .slice(cursor)
        .map((e) => ({
          role: String((e && e.info && e.info.role) || "user") || "user",
          content: textOf(e && e.parts).slice(0, 8000),
        }))
        .filter((m) => m.content)

      if (messages.length === 0) {
        state[sessionID] = entries.length
        saveState(state)
        return
      }

      const body = { user_id: userId, conversation_id: conversationId, messages, source }
      if (tags.length) body.tags = tags
      if (allowKnowledgebaseIds.length) body.allow_knowledgebase_ids = allowKnowledgebaseIds

      const res = await postJson(baseUrl, apiKey, "/add/message", body, timeoutMs)
      if (!res.ok) {
        log(`add/message failed (${res.status}): ${res.error}`)
        return
      }
      state[sessionID] = entries.length
      saveState(state)
      log(`synced ${messages.length} message(s) session=${sessionID}`)
    } catch (e) {
      log("add error: " + (e instanceof Error ? e.message : String(e)))
    } finally {
      inflight.delete(sessionID)
    }
  }

  return {
    "experimental.chat.system.transform": async (hookInput, output) => {
      if (!recallEnabled) return
      const sessionID = hookInput && hookInput.sessionID
      if (!sessionID || !output || !Array.isArray(output.system)) return
      const block = await recall(sessionID)
      if (block) output.system.push(block)
    },

    event: async ({ event }) => {
      if (!event || event.type !== "session.idle") return
      const sessionID = event.properties && event.properties.sessionID
      if (sessionID) await add(sessionID)
    },
  }
}
