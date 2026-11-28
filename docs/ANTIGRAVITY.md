# Antigravity（agy acp）接入

用 Antigravity 的订阅额度当机器人模型。不是把订阅反代成 OpenAI 兼容接口，而是驱动
Google 官方的 `agy acp`（Agent Client Protocol）。

## 为什么走 ACP，不走反代

| | 反代（CLIProxyAPI / sub2api 之类） | ACP（本方案） |
|---|---|---|
| 请求由谁发出 | 我们伪造 Gemini HTTP 客户端 | `agy` 自己，Google 只看到官方进程 |
| 工具 | 要把 OpenAI `tools[]` 洗成 Antigravity 形状，已知 `tool_call` index 重复、`functionResponse.name` 错配 | 直接把 MCP server 交给 agy，客户端只做 JSON-RPC |
| 封号风险 | 社区一手：CLIProxyAPI 反代被封、「反重力主要杀反代」 | 官方对外协议，等同正常使用 CLI |
| 图片 | #478 / #7008：Antigravity 路径图片被丢 | `promptCapabilities.image: true`，实测可用 |

社区时间线（两批一手反馈）：2026-04 「google 零容忍，反代直接封」；2026-11 「反重力主要杀反代」、
「反代 gemini3.8 几个月没啥问题」、「反重力反代用 **Claude** 死号很快」、「多人并发高了才封」。
→ 只用 `gemini-3.8-flash-*`，单账号，不用 `claude-*`。

## 怎么开

`config.json`：

```json
{
  "backend": "antigravity",
  "antigravity": {
    "exe": "C:\\Users\\Nis\\AppData\\Local\\agy\\bin\\agy.exe",
    "model": "gemini-3.8-flash-medium",
    "proxy": "http://127.0.0.1:7890",
    "cwd": "F:\\work\\shiny colors"
  }
}
```

`agy` 必须能连 Google：token 与 `daily-cloudcode-pa.googleapis.com` 都在墙外。
本机 Clash 的规则是 `DOMAIN-KEYWORD,google,云溪`，走的是「云溪」组不是「飞鸟云」。

登录一次即可（凭证在 `C:\Users\Nis\.gemini`）：

```
agy acp --login
```

## 结构

```
bridge.js
  └─ createBackend(cfg)                     src/backend/contract.mjs
       ├─ dsh                               连 DSH Web API
       ├─ standalone                        自建 OpenAI 兼容循环
       └─ antigravity                       本文件所在路线
            └─ src/backend/antigravity-acp.mjs
                 ├─ src/backend/agy-acp-client.mjs   JSON-RPC + NDJSON
                 └─ src/backend/agy-quota.mjs         /usage 解析与阈值
```

MCP 工具同机 stdio 交给 agy，不需要反向隧道：

```
session/new { mcpServers: [
  { name: 'snowluma', command: <node>, args: ['src/mcp-snowluma-safe.js'] },
  { name: 'web',      command: <node>, args: ['src/mcp-web-search-safe.js'] }
]}
```

## 已实测（2026-11-28，agy 1.5.18，Google AI Pro）

- 握手：`initialize` → `sessionCapabilities{resume,close,load,list}`、
  `_meta.antigravity{tier, systemPrompt:{append}}`。
- 建会话：`session/new` → `sessionId` + `models.availableModels` + `configOptions[model, thought_level, mode]` +
  `_meta.antigravity.tier.name = "Google AI Pro"`。
- 换模型：**只有 `session/set_model {sessionId, modelId, thoughtLevel}`**（下划线）。
  `session/setConfig`、`session/setModel`（驼峰）等九种写法全部 `-32601`。
- 一轮：`session/prompt {sessionId, prompt:[{type:'text',text}]}` →
  `{stopReason:'end_turn', usage:{inputTokens,outputTokens,thoughtTokens}}`；
  正文走 `session/update` 的 `agent_message_chunk` 分块到达。
- 上下文窗口 1M（`usage_update.size = 1048576`）。
- 事件全链路：`turn/start` → `assistant/message` → `turn/end`，6.3 秒一轮。

**代价**：挂上 41 个 MCP 工具后，每次调用 input 从 ~11.9k 涨到 **~23.7k**（工具定义占一半）。
按账本日均 16 轮算，约 38 万 token/日；周额度按实测反推约 7.2M token（98% → 96% 是 11 次调用
≈ 14 万），够跑十来天，但远不是「随便用」。

## 最大的坑

失败**不返回 JSON-RPC error**，而是变成正文：

```
⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.
```

`result` 只有 `{stopReason:'end_turn'}`、没有 `usage`。不识别就会把这个错误当成机器人的
回答发到群里。判定规则在 `looksLikeFailureReply()`：**有 usage 且 inputTokens > 0 才算真回答**。

## 降级

被动降级，不主动查额度：

- 一轮失败且 `kind` 是 `quota` / `auth` → 写 `state/antigravity/degrade.json`，
  30 分钟内所有 prompt 转给 `standalone`（deepseek）。
- `location` / `precondition` 失败只重建 ACP 会话重试，不降级（那是网络或地区问题，
  换 deepseek 也解决不了「这轮本来该用的模型」）。
- 降级期间的历史不迁移（ACP 的上下文搬不过去），新会话从空开始。

主动查额度的出口只有 `agy -p "/usage"`（会起一次 CLI），`agy-quota.mjs` 负责解析：

```
Gemini Models           Weekly Limit Remaining        98%   2026-12-04T03:15:40Z
Gemini Models           Five Hour Limit Remaining     97%   2026-11-28T04:01:48Z
Claude and GPT models   Weekly Limit Remaining       100%   1970-01-01T00:00:00Z
```

`1970-01-01T00:00:00Z` 表示这组窗口还没开始计，不是「已过期」。

## 测试

```
node scripts/test-agy-acp.mjs              63 项  JSON-RPC 管道 + 失败识别 + 额度解析（假 agy 子进程）
node scripts/test-antigravity-backend.mjs  37 项  backend 契约端到端（假 agy 子进程）
```

两个都用临时生成的假 agy 跑真实的 `spawn` + NDJSON 往返，不联网、不消耗额度。

## 还没验证

- **MCP 工具的实际调用**：工具定义确实被加载了（input token 翻倍是证据），但还没有一次
  真实的 `tool_call` → 执行 → 结果回灌的完整回合。`session/update` 里 `tool_call` /
  `tool_call_update` 的形状是按 ACP 规范写的，没实测。
- **多轮上下文**：单轮已通，同一 ACP 会话连续多轮（`session/resume` 语义）没跑过。
- **`_meta.antigravity.systemPrompt.append` 的实际效果**：参数能发出去，模型有没有真按它
  改变行为没验证（这属于非公开文档的键）。

## 已知限制

- ACP 的上下文在 agy 那边，我们清不掉。所以审核隔离不能像 standalone 那样「删本地
  messages」，只能关会话重开——历史一起没了。
- `auditStatus()` 恒返回 `{recovery: null, blocked: false}`：这套机制在 antigravity 后端下
  不生效，靠的是「失败即重建会话」。
- `markTurnUnsent()` 只标在本地 `recent` 记录上，不改变 ACP 侧状态。

## 2026-11-28 首次真机跑通后修的四件事

真机那一轮（10:01:51 建会话、四次工具自动批准、10:03:56 回合完成 in 41214 / out 3922）暴露了四个问题，都已修：

### 1. 模型被 bridge 的 `llm.model` 顶掉

`selectModel` 原来无条件写 `s.model = m`。bridge 传进来的是它自己那份 `llm.model`（`deepseek-v4.1-flash`），建会话时不在 ACP 清单里，于是落到**默认的 `gemini-4-neon`**——而 `config.json` 里写的 `gemini-3.8-flash-medium` 一次都没生效。

现在只接受 ACP 家族名字：

```js
const ACP_MODEL_RE = /^(gemini[-.]|claude-|gpt-oss)/i;
```

日志会明说「忽略非 ACP 模型名 deepseek-v4.1-flash（继续用 gemini-3.8-flash-medium）」。

### 2. 工具调用卡死

agy 每次调工具前发 `session/request_permission`（`params.options` 里有 `allow` / `deny`），**客户端不回就永远挂着**，表面看是 240 秒超时。现在 `onAcpEvent` 自动挑 `allow` 回执，日志打「批准工具调用：xxx → allow」。

### 3. 日志一直说自己是 DSH

`backendLabel()` 定义在模块级，却引用 `main()` 里的局部 `const cfg`；`try/catch` 把 `ReferenceError` 吞了之后永远返回 `'DSH'`。所以日志里 `DSH 已就绪（模式: reserved2）` / `连接 DSH 事件流…` 全是假的，实际后端是 Antigravity。

改成 `loadConfig()` 末尾写模块级 `CFG_BACKEND`，`backendLabel()` 只读缓存。

### 4. 额度与降级的收尾

- `degraded()` 到期会清状态并落盘，打一条「降级已到期，下一条消息回到 ACP」；以前状态不清，面板永远显示降级中。
- `acp_location` 连续三次时直接提示「换一个 Gemini 支持地区的节点（日本 / 新加坡 / 美国）」，不再让人对着 `User location is not supported` 猜配置。
- 面板「后端」卡片加了「查询额度」按钮 → `GET /panel/api/antigravity/quota`（跑 `agy -p /usage` + `/credits`，缓存 5 分钟）。
- 自检多一条 `antigravity-quota`，只在额度低 / 降级时报 warn。

### 5. 真实开销

| 指标 | 实测 |
|---|---|
| 挂 41 个 MCP 工具后单次 input | 22,817 ~ 23,725 token（不挂工具时 11.9k） |
| 一轮完整对话（含 4 次工具） | 124 秒，in 41,214 / out 3,922 |
| 额度消耗 | 11 次短调用约 2% 周额度（08:30 → 09:00，98% → 96%） |
| 反推窗口容量 | 周约 7.2M token，5 小时约 4.8M token |
