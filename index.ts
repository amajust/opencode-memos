// @ts-nocheck
/**
 * opencode-memory-sync
 *
 * Automatically syncs opencode sessions to a MemOS project when a session goes
 * idle. It reads the MemOS credentials from the `memos-mcp` server entry in
 * ~/.config/opencode/opencode.json (or MEMOS_* env vars), so it writes to
 * whichever MemOS project that API key belongs to.
 *
 * Install (opencode.json):
 *   "plugin": [
 *     ["file:///Users/ama/Repositories/opencode-memory-sync/index.ts", { "match": ["kirimwa"] }]
 *   ]
 *
 * Options:
 *   match?: string[]  Only sync sessions whose worktree/directory/content
 *                     contains one of these (case-insensitive). Empty = sync all.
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

export default async function plugin(input, options) {
  const { client, directory, worktree } = input || {}
  const matchRaw = options && Array.isArray(options.match) ? options.match : []
  const match = matchRaw.map((s) => String(s).toLowerCase()).filter(Boolean)
  const inflight = new Set()

  async function sync(sessionID) {
    if (!sessionID || inflight.has(sessionID)) return
    inflight.add(sessionID)
    try {
      const { apiKey, userId, baseUrl, source } = readCreds()
      if (!apiKey || !userId) return

      const args = { path: { id: sessionID } }
      if (directory) args.query = { directory }
      const result = await client.session.messages(args)
      const entries = Array.isArray(result) ? result : result && result.data ? result.data : []
      if (!entries || entries.length === 0) return

      const mapped = entries
        .map((e) => ({
          role: String((e && e.info && e.info.role) || ""),
          content: textOf(e && e.parts),
        }))
        .filter((m) => m.content)
      if (mapped.length === 0) return

      if (match.length > 0) {
        const hay = `${worktree || ""} ${directory || ""} ${mapped.map((m) => m.content).join(" ")}`.toLowerCase()
        if (!match.some((k) => hay.includes(k))) return
      }

      const state = loadState()
      const cursor = Number.isInteger(state[sessionID]) ? state[sessionID] : 0
      if (entries.length <= cursor) return

      const firstUser = (mapped.find((m) => m.role === "user") || mapped[0]).content
      const conversationId = createHash("md5").update(userId + "\n" + firstUser).digest("hex")

      const newMessages = entries
        .slice(cursor)
        .map((e) => ({
          role: String((e && e.info && e.info.role) || "user") || "user",
          content: textOf(e && e.parts).slice(0, 8000),
        }))
        .filter((m) => m.content)

      if (newMessages.length === 0) {
        state[sessionID] = entries.length
        saveState(state)
        return
      }

      const res = await fetch(baseUrl + "/add/message", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Token " + apiKey,
        },
        body: JSON.stringify({
          user_id: userId,
          conversation_id: conversationId,
          messages: newMessages,
          source,
        }),
      })

      if (!res.ok) {
        const body = await res.text().catch(() => "")
        log(`add/message HTTP ${res.status}: ${body.slice(0, 300)}`)
        return
      }

      state[sessionID] = entries.length
      saveState(state)
      log(`synced ${newMessages.length} message(s) session=${sessionID}`)
    } catch (e) {
      log("sync error: " + (e instanceof Error ? e.message : String(e)))
    } finally {
      inflight.delete(sessionID)
    }
  }

  return {
    event: async ({ event }) => {
      if (!event || event.type !== "session.idle") return
      const sessionID = event.properties && event.properties.sessionID
      if (!sessionID) return
      await sync(sessionID)
    },
  }
}
