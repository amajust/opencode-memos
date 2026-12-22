import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import plugin from "./dist/index.js"

function makeEventBus() {
  const listeners = new Set()
  return {
    emit(ev) {
      for (const fn of listeners) fn(ev)
    },
    subscribe({ signal } = {}) {
      const queue = []
      let notify = null
      let closed = false
      const push = (ev) => {
        if (closed) return
        queue.push(ev)
        if (notify) {
          const n = notify
          notify = null
          n()
        }
      }
      listeners.add(push)
      const close = () => {
        closed = true
        listeners.delete(push)
        if (notify) {
          const n = notify
          notify = null
          n()
        }
      }
      if (signal) {
        if (signal.aborted) close()
        else signal.addEventListener("abort", close, { once: true })
      }
      return {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              while (queue.length === 0 && !closed) {
                await new Promise((r) => {
                  notify = r
                })
              }
              if (queue.length > 0) return { done: false, value: queue.shift() }
              return { done: true, value: undefined }
            },
            async return() {
              close()
              return { done: true, value: undefined }
            },
          }
        },
      }
    },
  }
}

test("plugin exports valid V2 definition", () => {
  assert.equal(typeof plugin, "object")
  assert.equal(plugin.id, "opencode-memos")
  assert.equal(typeof plugin.setup, "function")
})

test("recall unwraps MemOS { code: 0, data: { ... } } envelope, excludes reasoning on add, batches large syncs, and handles multi-instance match + compaction", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "opencode-memos-test-"))
  const dataDir = join(tempRoot, "data")
  const cfgPath = join(tempRoot, "opencode.jsonc")

  const requests = []
  let failNextCode = 0
  const origFetch = globalThis.fetch

  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    const body = JSON.parse(String(init.body || "{}"))
    requests.push({ path: u.pathname, headers: init.headers, body })

    const makeRes = (status, payload) => ({
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return payload
      },
      async text() {
        return JSON.stringify(payload)
      },
    })

    if (u.pathname.endsWith("/search/memory")) {
      return makeRes(200, {
        code: 0,
        message: "ok",
        data: {
          memory_detail_list: [{ id: "m1", memory_value: "KirimWA deploys to /opt/wacloud" }],
          preference_detail_list: [
            {
              id: "p1",
              preference: "Prefer concise TypeScript patches",
              memory_value: "raw quote",
            },
          ],
        },
      })
    }
    if (u.pathname.endsWith("/add/message")) {
      if (failNextCode !== 0) {
        const code = failNextCode
        failNextCode = 0
        return makeRes(200, { code, data: null, message: "quota or scope error" })
      }
      return makeRes(200, { code: 0, data: { task_id: "t1" }, message: "ok" })
    }
    return makeRes(404, { error: "not found" })
  }

  // Write JSONC config with comments, URL containing `//`, and trailing commas to test parseJsonc
  writeFileSync(
    cfgPath,
    `{
      // OpenCode JSONC comment
      /* multi-line
         comment */
      "mcp": {
        "memos-mcp": {
          "environment": {
            "MEMOS_API_KEY": "mpg-test-key",
            "MEMOS_USER_ID": "test@example.com",
            "MEMOS_BASE_URL": "https://memos.example.test/api/openmem/v1/",
          },
        },
      },
    }`,
  )

  const prevDataDir = process.env.MEMOS_DATA_DIR
  const prevCfg = process.env.OPENCODE_CONFIG_PATH
  const prevKey = process.env.MEMOS_API_KEY
  const prevUser = process.env.MEMOS_USER_ID
  const prevUrl = process.env.MEMOS_BASE_URL

  process.env.MEMOS_DATA_DIR = dataDir
  process.env.OPENCODE_CONFIG_PATH = cfgPath
  delete process.env.MEMOS_API_KEY
  delete process.env.MEMOS_USER_ID
  delete process.env.MEMOS_BASE_URL

  try {
    const bus = makeEventBus()
    const sessions = new Map()
    const hooks = []

    function makeCtx(dir, options) {
      return {
        options,
        location: { directory: dir, project: { canonical: dir } },
        event: bus,
        session: {
          async get({ sessionID }) {
            const s = sessions.get(sessionID)
            return s ? { id: sessionID, title: s.title, location: { directory: s.dir } } : null
          },
          async context({ sessionID }) {
            const s = sessions.get(sessionID)
            return s ? s.entries : []
          },
          async hook(name, fn) {
            if (name === "context") hooks.push(fn)
            return { async dispose() {} }
          },
        },
      }
    }

    // Boot TWO instances (simulating /Users/ama and /Users/ama/Repositories/kirimwa-2.0)
    const cleanupHome = await plugin.setup(
      makeCtx("/Users/ama", { match: ["kirimwa"], tags: ["global-tag"] }),
    )
    const cleanupProject = await plugin.setup(
      makeCtx("/Users/ama/Repositories/kirimwa-2.0", {
        match: ["kirimwa"],
        tags: ["kirimwa", "opencode"],
      }),
    )

    // Session in kirimwa-2.0 whose message text does NOT contain the word "kirimwa"
    sessions.set("ses_1", {
      dir: "/Users/ama/Repositories/kirimwa-2.0",
      title: "Fix build script",
      entries: [
        { id: "msg_1", type: "user", text: "How do we deploy?" },
        {
          id: "msg_2",
          type: "assistant",
          content: [
            { type: "reasoning", text: "SECRET_INTERNAL_THINKING_DO_NOT_SYNC" },
            { type: "tool", name: "bash" },
          ],
        },
        {
          id: "msg_3",
          type: "assistant",
          content: [
            { type: "reasoning", text: "More internal thinking" },
            { type: "text", text: "Deploy via docker compose in /opt/wacloud." },
          ],
        },
      ],
    })

    // 1. Test Recall across both hooks (should unwrap data.data and deduplicate injection)
    const hookEvent = { sessionID: "ses_1", system: [], messages: [] }
    for (const h of hooks) await h(hookEvent)

    assert.equal(hookEvent.system.length, 1, "recall should inject system block once")
    assert.match(hookEvent.system[0].text, /KirimWA deploys to \/opt\/wacloud/)
    assert.match(hookEvent.system[0].text, /Prefer concise TypeScript patches/)

    // 2. Test HTTP 200 with non-zero code does NOT advance cursor
    failNextCode = 40305
    bus.emit({
      type: "session.execution.succeeded",
      location: { directory: "/Users/ama/Repositories/kirimwa-2.0" },
      data: { sessionID: "ses_1" },
    })
    await new Promise((r) => setTimeout(r, 50))
    const failedState = (() => {
      try {
        return JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8"))
      } catch {
        return {}
      }
    })()
    assert.equal(failedState.ses_1, undefined, "failed API code must not advance state cursor")

    // 3. Re-emit (plus duplicate session.idle) and verify owning instance writes once, excludes reasoning, and saves state
    const beforeSes1Retry = requests.filter((r) => r.path.endsWith("/add/message")).length
    bus.emit({
      type: "session.execution.succeeded",
      location: { directory: "/Users/ama/Repositories/kirimwa-2.0" },
      data: { sessionID: "ses_1" },
    })
    bus.emit({
      type: "session.idle",
      location: { directory: "/Users/ama/Repositories/kirimwa-2.0" },
      data: { sessionID: "ses_1" },
    })
    await new Promise((r) => setTimeout(r, 60))

    const ses1Adds = requests
      .filter((r) => r.path.endsWith("/add/message"))
      .slice(beforeSes1Retry)
    assert.equal(ses1Adds.length, 1, "turn must only be written once across events & instances")
    assert.deepEqual(
      ses1Adds[0].body.tags,
      ["kirimwa", "opencode"],
      "owning location instance options must win over global instance",
    )
    assert.deepEqual(ses1Adds[0].body.messages, [
      { role: "user", content: "How do we deploy?" },
      { role: "assistant", content: "Deploy via docker compose in /opt/wacloud." },
    ])

    const savedState = JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8"))
    assert.equal(savedState.ses_1.cursor, 3)
    assert.equal(savedState.ses_1.lastId, "msg_3")
    const convId1 = savedState.ses_1.conversationId
    assert.ok(convId1)

    // 4. Simulate context compaction (entries array shrinks) + 14 new messages (chunked into 2 batches)
    const compactedEntries = [{ id: "cmp_1", type: "compaction" }]
    for (let i = 1; i <= 7; i++) {
      compactedEntries.push({ id: `post_u_${i}`, type: "user", text: `Question ${i}` })
      compactedEntries.push({
        id: `post_a_${i}`,
        type: "assistant",
        content: [{ type: "text", text: `Answer ${i}` }],
      })
    }
    sessions.get("ses_1").entries = compactedEntries

    const beforeCompaction = requests.filter((r) => r.path.endsWith("/add/message")).length
    bus.emit({
      type: "session.execution.succeeded",
      location: { directory: "/Users/ama/Repositories/kirimwa-2.0" },
      data: { sessionID: "ses_1" },
    })
    await new Promise((r) => setTimeout(r, 60))

    const postCompactionAdds = requests
      .filter((r) => r.path.endsWith("/add/message"))
      .slice(beforeCompaction)
    assert.equal(postCompactionAdds.length, 2, "14 messages should split into 2 batches (10 + 4)")
    assert.equal(postCompactionAdds[0].body.messages.length, 10)
    assert.equal(postCompactionAdds[1].body.messages.length, 4)
    assert.equal(
      postCompactionAdds[0].body.conversation_id,
      convId1,
      "conversation_id must stay stable across compaction",
    )

    // 4. Out-of-scope session must not trigger any /add/message request
    sessions.set("ses_other", {
      dir: "/Users/ama/Repositories/villanusa",
      title: "Unrelated repo",
      entries: [
        { id: "o_1", type: "user", text: "Hello" },
        { id: "o_2", type: "assistant", content: [{ type: "text", text: "Hi" }] },
      ],
    })
    const beforeOther = requests.filter((r) => r.path.endsWith("/add/message")).length
    bus.emit({
      type: "session.execution.succeeded",
      location: { directory: "/Users/ama/Repositories/villanusa" },
      data: { sessionID: "ses_other" },
    })
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(requests.filter((r) => r.path.endsWith("/add/message")).length, beforeOther)

    // 5. Legacy numeric state.json compatibility + turn-1 recall via hook event.messages
    writeFileSync(join(dataDir, "state.json"), JSON.stringify({ ses_legacy: 1 }))
    sessions.set("ses_legacy", {
      dir: "/Users/ama/Repositories/kirimwa-2.0",
      title: "Legacy cursor session",
      entries: [
        { id: "leg_1", type: "user", text: "Already synced turn" },
        { id: "leg_2", type: "user", text: "New unsynced turn" },
        { id: "leg_3", type: "assistant", content: [{ type: "text", text: "New answer" }] },
      ],
    })
    const beforeLegacy = requests.filter((r) => r.path.endsWith("/add/message")).length
    bus.emit({
      type: "session.execution.succeeded",
      location: { directory: "/Users/ama/Repositories/kirimwa-2.0" },
      data: { sessionID: "ses_legacy" },
    })
    await new Promise((r) => setTimeout(r, 60))
    const legacyAdds = requests
      .filter((r) => r.path.endsWith("/add/message"))
      .slice(beforeLegacy)
    assert.equal(legacyAdds.length, 1)
    assert.deepEqual(legacyAdds[0].body.messages, [
      { role: "user", content: "New unsynced turn" },
      { role: "assistant", content: "New answer" },
    ])

    // Turn-1 recall fallback when session.context() has no entries yet
    sessions.set("ses_turn1", {
      dir: "/Users/ama/Repositories/kirimwa-2.0",
      title: "",
      entries: [],
    })
    const turn1HookEvent = {
      sessionID: "ses_turn1",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "First prompt ever" }] }],
    }
    for (const h of hooks) await h(turn1HookEvent)
    assert.equal(turn1HookEvent.system.length, 1, "turn-1 fallback should still recall")

    await cleanupHome()
    await cleanupProject()
  } finally {
    globalThis.fetch = origFetch
    if (prevDataDir === undefined) delete process.env.MEMOS_DATA_DIR
    else process.env.MEMOS_DATA_DIR = prevDataDir
    if (prevCfg === undefined) delete process.env.OPENCODE_CONFIG_PATH
    else process.env.OPENCODE_CONFIG_PATH = prevCfg
    if (prevKey !== undefined) process.env.MEMOS_API_KEY = prevKey
    if (prevUser !== undefined) process.env.MEMOS_USER_ID = prevUser
    if (prevUrl !== undefined) process.env.MEMOS_BASE_URL = prevUrl
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
