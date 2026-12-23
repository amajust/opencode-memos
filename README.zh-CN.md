# @9to9/opencode-memos

**[English](README.md) | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md)**

> 为 [opencode](https://opencode.ai) 打造的持久记忆——每次提示前自动**召回**相关记忆，每次运行结束后**存储**新的对话轮次，由 [MemOS Cloud](https://memos.memtensor.cn) 提供支持。

这是官方 MemOS Cloud 生命周期插件（`@memtensor/memos-cloud-openclaw-plugin`，面向 OpenClaw / Moltbot / ClawDBot 构建）的 **opencode** 对应版本。它把同一套生命周期——**召回 → 回答 → 写入**——移植到了 opencode 的插件钩子上。

---

## 目录

- [为什么](#为什么)
- [工作原理](#工作原理)
- [生命周期对照](#生命周期对照)
- [环境要求](#环境要求)
- [安装](#安装)
- [配置](#配置)
  - [选项](#选项)
  - [凭据](#凭据)
- [MemOS API 约定](#memos-api-约定)
- [行为细节](#行为细节)
- [文件与状态](#文件与状态)
- [安全](#安全)
- [故障排查](#故障排查)
- [开发](#开发)
- [发布与维护](#发布与维护)
- [常见问题](#常见问题)
- [许可证](#许可证)

---

## 为什么

LLM 会话是无状态的。没有记忆，每个新的 opencode 会话都从零开始——昨天的决策、ID、部署步骤和偏好统统被遗忘。

`@9to9/opencode-memos` 解决了这个问题：

- **召回（Recall）**——在模型回答之前，插件会在你的 MemOS 项目中搜索与当前消息相关的记忆，并把它们注入系统上下文。
- **写入（Add）**——当一轮对话结束（触发 `session.execution.succeeded`，并保留 `session.idle` 作为回退）时，插件把新增的对话轮次发送给 MemOS，由服务端提取出持久的记忆。

无需手动输入“记住这个”。无需额外调用工具。一切自动发生。

---

## 工作原理

```
                 ┌────────────────────────────────┐
 用户消息     ──▶│ session 钩子："context"        │
                 │  → 取最后一条用户消息          │
                 │  → POST /search/memory         │
                 │  → 把 "## MemOS recall" 追加到 │
                 │    系统上下文                  │
                 └───────────────┬────────────────┘
                                 │
                             LLM 回答
                                 │
                 ┌───────────────▼───────────────────────────┐
                 │ 事件：session.execution.succeeded / .idle │
                 │  → 读取新消息（分批 + 加锁）              │
                 │  → POST /add/message                      │
                 └───────────────────────────────────────────┘
```

1. **召回**（`ctx.session.hook("context")`）：读取会话消息，取最新一条用户消息作为查询，调用 `POST /search/memory`，解开 MemOS 返回的 `{ code, data }` 信封结构，然后把格式化后的 `## MemOS recall` 块追加到 `event.system`（并在多个插件实例之间去重）。
2. **写入**（`session.execution.succeeded` / `session.idle` 事件）：获取按会话的跨实例文件锁，只读取自上次同步以来新增的用户/助手文本消息（能应对上下文压缩和轮次回退），把它们分成有上限的批次发送，避免长会话触及 MemOS 输入 token 上限；只有在 HTTP 200 且 `code === 0` 时才推进游标。

这两个步骤都是 **fail-open（失败不影响主流程）**：网络错误、超时或错误响应只会被记入日志，绝不会中断会话。

---

## 生命周期对照

| 能力 | 官方 MemOS Cloud（OpenClaw） | 本插件（opencode） |
|---|---|---|
| 宿主 | OpenClaw / Moltbot / ClawDBot | **opencode** |
| 召回 / 注入 | `before_prompt_build` → `/search/memory` | `session.hook("context")` → `/search/memory` ✅ |
| 写入 | `agent_end` → `/add/message` | `session.execution.succeeded`（+ `session.idle`） → `/add/message` ✅ |
| 鉴权 | `Authorization: Token <key>` | 相同 ✅ |
| 会话 ID | `md5(user_id + "\n" + first message)` | 相同 ✅ |
| 标签 / 知识库 ID | `tags`、`allow_knowledgebase_ids`、`knowledgebase_ids` | 相同 ✅ |
| 去重 | 基于快照 | 按会话游标 ✅ |
| 配置界面 | 本地 Web UI（`:38463`） | —（使用 `opencode.json`） |
| 多智能体 / 环境变量文件解析 / 自动更新检查 | 有 | —（不适用 / 未实现） |

**核心生命周期是等价的**。宿主特有的附加功能（配置界面、多智能体隔离、环境变量文件优先级、自动更新）有意不在范围内，因为 opencode 解析插件与配置的方式不同。

---

## 环境要求

- [opencode](https://opencode.ai) **v2.x 或更高版本**（V2 插件 API：带 `id` + `setup` 的 `Plugin.define`；V1 插件已无法加载）
- 一个 MemOS Cloud API key（`mpg-…`）——https://memos-dashboard.openmem.net/cn/apikeys/
- 一个 `MEMOS_USER_ID`（通常是你的邮箱）
- opencode 所使用的 Node/Bun 运行时（本插件只用到 `node:` 内置模块和全局 `fetch`）

运行时依赖：`@opencode/plugin`（V2 插件 SDK，已在 `package.json` 中声明）。

---

## 安装

### 方案 A：npm 安装（推荐大多数用户）

从 npm 仓库安装（npm 包名：`@9to9/opencode-memos`），然后在 `~/.config/opencode/opencode.json`（或项目级的 `opencode.json`）中按包名引用它：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "@9to9/opencode-memos@latest",
      "options": {
        "match": ["kirimwa"],
        "knowledgebaseIds": ["base-xxxxxxxx"],
        "tags": ["kirimwa", "opencode"]
      }
    }
  ]
}
```

要固定版本，请写 `"package": "@9to9/opencode-memos@0.2.0"`。

### 方案 B：本地目录（开发 / 私有使用）

V2 只能从**目录**加载本地插件（单个 `.ts` 文件会被跳过），因此请指向克隆下来的仓库：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/Users/ama/Repositories/opencode-memory-sync",
      "options": {
        "match": ["kirimwa"],
        "knowledgebaseIds": ["base-xxxxxxxx"],
        "tags": ["kirimwa", "opencode"]
      }
    }
  ]
}
```

> 建议放在固定位置（把仓库克隆到长期保留的目录）——重启后路径必须仍然有效，且必须已通过 `npm run build` 生成 `dist/index.js`。

然后**重启 opencode**（插件在启动时加载；配置不会热重载）。

插件还需要一个 `memos-mcp` 条目来读取凭据（见[凭据](#凭据)），例如：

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

> 本地目录必须保留在原位（克隆到固定位置），这样重启后路径才能解析。

配置目录下的改动会被监听；编辑 `opencode.json` 后插件列表会自动重新加载（如果没有生效，执行 `opencode service restart`）。

---

## 配置

选项通过插件条目的 `options` 对象传入。全部为可选项。

### 选项

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `match` | `string[]` | `[]` | 仅对 `worktree`、`directory` 或消息内容包含任一给定字符串的会话生效（不区分大小写）。`[]` = 对所有会话生效。用于隔离不同项目的记忆。 |
| `knowledgebaseIds` | `string[]` | `[]` | 发送给 `/search/memory` 的知识库 ID（从精选文档中召回）。 |
| `allowKnowledgebaseIds` | `string[]` | `[]` | 作为 `allow_knowledgebase_ids` 发送给 `/add/message` 的知识库 ID。 |
| `tags` | `string[]` | `[]` | 附加到 `/add/message` 的标签。 |
| `recallEnabled` | `boolean` | `true` | 开启召回注入。 |
| `addEnabled` | `boolean` | `true` | 开启回合结束时的写入。 |
| `memoryLimit` | `number` | `6` | 召回的陈述性记忆数量（`memory_limit_number`）。 |
| `preferenceLimit` | `number` | `5` | 召回的偏好记忆数量（`preference_limit_number`）。 |
| `relativity` | `number` | — | `/search/memory` 的相关度阈值 `0..1`。 |
| `recallThrottleMs` | `number` | `3000` | 同一会话两次搜索之间的最小间隔。 |
| `recallCacheTtlMs` | `number` | `60000` | 相同查询的结果在此时间内复用。 |
| `timeoutMs` | `number` | `6000` | `/search/memory` 召回请求的 HTTP 超时。 |
| `addTimeoutMs` | `number` | `max(timeoutMs, 20000)` | 后台 `/add/message` 写入请求的 HTTP 超时。 |

### 凭据

解析顺序：

1. 环境变量 `MEMOS_API_KEY`、`MEMOS_USER_ID`、`MEMOS_BASE_URL`、`MEMOS_SOURCE`
2. `~/.config/opencode/opencode.json` 中的 `mcp.memos-mcp.environment`

`MEMOS_BASE_URL` 默认为 `https://memos.memtensor.cn/api/openmem/v1`。
`MEMOS_SOURCE` 默认为 `MEMOS`。

---

## MemOS API 约定

每个请求都带鉴权头：

```
Authorization: Token <MEMOS_API_KEY>
Content-Type: application/json
```

### 召回 — `POST {base}/search/memory`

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

插件会读取响应中的 `memory_detail_list[]` 和 `preference_detail_list[]`，把排在前面的条目格式化进 `## MemOS recall` 块。

### 写入 — `POST {base}/add/message`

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

`conversation_id` 的生成方式与官方插件 / MemOS MCP 完全一致，因此记忆会落入同一个会话线程。

---

## 行为细节

- **作用域（`match`）。** 如果提供，只有当会话的 worktree、目录或任意消息文本包含任一关键词时插件才会执行动作。这样你可以在同一个 opencode 安装中处理其他工作时，让某个 MemOS 项目保持干净。
- **增量写入。** 按会话的游标（`state.json`）记录已经发送了多少条消息条目，只提交新增的条目。不会产生重复记忆。
- **召回缓存。** 在 `recallCacheTtlMs` 内重复的相同查询会复用上一次的结果；`recallThrottleMs` 限制快速连续的提示构建（如工具循环）中的请求频率。
- **内容上限。** 仅处理文本部分（忽略工具输出）；每条消息上限 8,000 字符，召回块上限 4,000 字符。
- **失败不影响主流程（Fail-open）。** 任何错误都会写入日志，会话照常继续。

---

## 文件与状态

| 路径 | 用途 |
|---|---|
| `~/.local/share/opencode-memory-sync/state.json` | 按会话的游标、最近的消息 ID 以及 `conversation_id`（用于去重） |
| `~/.local/share/opencode-memory-sync/locks/` | 按会话的锁文件，防止多个 location 实例重复写入 |
| `~/.local/share/opencode-memory-sync/plugin.log` | 运行时日志（同步、失败） |

删除 `state.json` 可强制对所有新会话重新完整同步；删除 `plugin.log` 可重置日志。

---

## 安全

- **本仓库不包含任何密钥。** 凭据在运行时从你的 opencode 配置或环境变量读取。
- 只有消息的**文本部分**会发送给 MemOS；工具调用和工具输出会被排除。
- 请求范围限定在你的 API key 所对应的 MemOS 项目内。
- 强制应用超时；失败绝不会中断 opencode。

---

## 故障排查

**什么都没发生 / 没有日志文件**

- 编辑 `opencode.json` 后是否重启（或重新加载）了 opencode？
- 确认配置的包/目录路径存在，并且 `dist/index.js` 已构建（`npm run build`）。
- 查看 `~/.local/share/opencode-memory-sync/plugin.log`。
- 在 opencode 服务端日志中查找 `failed to load plugin target=@9to9/opencode-memos`——V2 要求默认导出为 `{ id, setup }`。

**`add/message failed (401)`**

- `MEMOS_API_KEY` 错误或已过期，或者没有在 `memos-mcp` 的环境变量 / `MEMOS_API_KEY` 中设置。

**召回结果为空**

- 该用户还没有任何记忆，或 `knowledgebaseIds` 指向了一个空知识库。
- 尝试调低 `relativity` 或调高 `memoryLimit`。

**会话没有同步**

- `match` 可能把它们排除了。用 `match: []` 同步所有会话，或加入正确的关键词。

**记忆重复**

- 删除 `state.json` 并重启以重置游标（这会重新发送最近的消息）。

**提示变慢**

- 调高 `recallThrottleMs` / `recallCacheTtlMs`，调低 `memoryLimit`，或用 `recallEnabled: false` 关闭召回。

---

## 开发

本插件只使用 `node:` 内置模块 + 全局 `fetch`，外加 V2 插件 SDK（`@opencode/plugin`，由 esbuild 通过 `--external` 打包，运行时从 `node_modules` 解析）。

快速加载检查：

```bash
npm run check    # builds dist/index.js and verifies the V2 default export
```

应输出 `plugin ok: opencode-memos`。默认导出必须是带有 `id` 和 `setup` 的对象——普通函数（V1 形态）在 OpenCode 2.x 中加载会失败，并报错 `Plugin must export a default definition with an id and an effect or setup function.`

---

## 发布与维护

**构建可发布的 bundle**（纯 ESM 的 `dist/index.js`，这样 opencode 和普通 Node 使用者都可以导入）：

```bash
npm run build          # npx esbuild ... -> dist/index.js
npm pack               # produces 9to9-opencode-memos-X.Y.Z.tgz
```

`package.json` 将 `main`/`exports` 指向 `dist/index.js`，`prepublishOnly` 会在发布前自动构建。

**发布到 npm**（任选其一）：

```bash
# manual
npm login
npm publish --access public

# or: bump version, tag, push — the Release workflow publishes
npm version patch        # creates vX.Y.Z tag
git push --follow-tags
```

**GitHub Actions**（位于 `.github/workflows/`）：

- `ci.yml` — 在 push/PR 时：用 esbuild 打包、验证 V2 默认导出（`id` + `setup`），并运行 `npm pack --dry-run`。
- `release.yml` — 在 `v*` tag（或手动触发）时：构建并通过 **npm Trusted Publishing（OIDC）** 执行 `npm publish --access public`——无需 token。

要启用自动发布，请在 npm 上为 `@9to9/opencode-memos` 注册 **Trusted Publisher**：包 **Settings → Trusted publishing → GitHub Actions**，user `amajust`，repo `opencode-memos`，workflow `release.yml`。无需 `NPM_TOKEN` secret。安装不需要任何 Actions——它们只用于自动化校验和发布。

---

## 常见问题

**它会取代 `memos-mcp` MCP 服务器吗？**

不会。MCP 为模型提供显式的 `search_memory` / `add_message` 工具；本插件则在生命周期事件上自动完成召回和写入。二者可以共存（如果模型也手动调用 `add_message` 会有一点重复风险——配套的说明文件会禁用该调用）。

**它按项目生效吗？**

是的——MemOS 项目由 API key 决定。插件会写入所配置的 key 所属的项目；`match` 可以让会话保持在限定范围内。

**我可以把它用于另一个 MemOS 项目吗？**

修改 `MEMOS_API_KEY`（以及可选的 `knowledgebaseIds`/`tags`）并重启。

**它和官方 OpenClaw 插件一样吗？**

生命周期和 API 相同；宿主不同，功能集更小（没有配置界面、多智能体、自动更新）。

---

## 许可证

MIT © 2026 Ama

