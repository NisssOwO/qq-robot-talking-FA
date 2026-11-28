# Antigravity 接入 TODO

> 目标：让机器人在 `backend=antigravity` 下用 Google AI Pro 的 Antigravity 订阅额度说话，额度见底自动退回 standalone（阿里云百炼）。
> 起点：2026-11-28。所有代码在工作区，`dist/qq-bot/` 已同步，**尚未 commit**。

## 进度总览

| 编号 | 内容 | 状态 | 验收 |
| --- | --- | --- | --- |
| A0 | ACP 客户端（握手 / 建会话 / 换模型 / 跑回合 / 工具链路） | ✅ 已完成 | `scripts/test-agy-acp.mjs` 63 项 |
| A1 | 额度解析与阈值判定 | ✅ 已完成 | `scripts/test-agy-acp.mjs` 内 21 项 |
| A2 | Antigravity 后端（contract 第三实现，含降级） | ✅ 已完成 | `scripts/test-antigravity-backend.mjs` 47 项 |
| A3 | `bridge.js` 配置白名单 + 面板三态 | ✅ 已完成 | 启动日志出现 `[antigravity] backend 就绪` |
| A4 | 同步 dist | ✅ 已完成 | 六个文件 SHA256 src=dist |
| A5 | 补丁台帐与文档 | ✅ 已完成 | `patch-check` 全绿；`docs/ANTIGRAVITY.md` |
| A6 | **真机一轮完整对话** | ✅ 已完成 | 10:01:51 建会话、4 次工具批准、10:03:56 回合完成（124.3s，in 41214 / out 3922，正文 0 字但消息已用 `qq_send_message` 发出） |
| A8 | 模型名被 bridge 的 `llm.model` 污染 | ✅ 已完成 | 日志曾出现「模型 deepseek-v4.1-flash 不在可选清单…用默认 gemini-4-neon」；已在 `selectModel` 里挡掉非 ACP 名字（测试 50 项） |
| A7 | **额度见底自动降级实测** | ✅ 单测覆盖 | 11 项判定 + 4 项「额度失败 → 进降级」；真机额度 96%，触发不了 |
| C1 | location 失败的重试与提示 | ✅ 已完成 | 连续 3 次 `acp_location` 时日志直说「换一个 Gemini 支持地区的节点」 |
| C2 | 降级到期自动恢复 | ✅ 已完成 | `degraded()` 到期清状态并打「降级已到期，下一条消息回到 ACP」 |
| B3 | 额度低于阈值时面板告警 | ✅ 已完成 | 自检多一条 `antigravity-quota`（39 项测试） |
| B1 | 面板显示 Antigravity 额度 | ✅ 代码完成（待面板重启） | 「后端」卡片多一个「查询额度」按钮，显示周窗口 / 5 小时窗口剩余与重置时间 |
| B2 | 额度查询接口 `/panel/api/antigravity/quota` | ✅ 代码完成 | 返回 `/usage` 解析结果 + `evaluateQuota` 判定，缓存 5 分钟 |
| C3 | 日志里 `DSH 事件流` 残留确认 | ✅ 已查清并修 | 真相：`backendLabel()` 在模块级，读不到 `main()` 里的局部 `cfg`，`try/catch` 一直返回 `'DSH'`——功能正常，只是每处日志都写错后端名。已改成读模块级 `CFG_BACKEND` 缓存 |
| D1 | 提交 | ✅ 已完成 | `deacfc7`（30 文件）→ `b0ba7dd`（bump 1.3.0）→ `6f0aaba`（release upload 修复）；工作区 0 处变更 |
| D2 | 版本号与发版 | ✅ 1.3.1 已发布 | https://github.com/NisssOwO/qq-robot-talking-FA/releases/tag/v1.3.1 · setup.exe 27.2 MB / zip 42 MB，远端 SHA256 校验一致 |

## A6 真机一轮完整对话

代码路径已经通了（`_verify-antigravity.mjs` 直连验证过一轮：10.3 秒、正文 28 字、in 22817 / out 306），但那是脚本，不是 bridge。要确认的是：

1. 群消息进来 → `buildWakePromptV2()` → ACP `session/prompt` → 回复落到 QQ；
2. 中途调 `qq_status` 这类工具时，`session/request_permission` 被自动批准，`tool/result` 被 bridge 收下。

不看 200 字以上的回复，那是模型在念工具名。

## A7 额度降级实测

`evaluateQuota()` 的判定与 `enterDegrade()` 的切换都有单测，但「真的因为额度见底而切换」没跑过（现在周额度 98%，跑不出来）。做法：临时把 `DEFAULT_QUOTA_THRESHOLDS` 的 `weekly` 改成 100，重启，说一句话，看日志是否出现降级并转 standalone，然后改回 10。

## B1/B2 面板额度

现在是三态 radio，没有额度。要加：

- `src/backend/agy-quota.mjs` 的解析已经有了，缺的是「怎么定期拿到 `/usage` 的文本」。
- `/usage` 是斜杠命令，只能在会话里跑，**会污染上下文**。所以不能每个回合都查，得单独开一个短会话跑一次然后 `session/close`，或者用 CLI `agy -p "/usage"`（约 3 秒，不复用会话）。
- 缓存 5 分钟，面板轮询读缓存。

## C3 那个 DSH 事件流的疑问

09:53:56 启动日志里同时出现：

```
[antigravity] backend 就绪：*** / 模型 gemini-3.8-flash-medium
连接 DSH 事件流…
DSH 已就绪（模式: reserved2）
```

`backend` 已经是 `antigravity`，按理不该再连 DSH。两种可能：一是这两条日志来自 bridge 里另一个独立的 mux 组件（与模型后端无关）；二是 `pumpMux` 没按 backend 分支。确认方式：把 DSH 停掉，看机器人还能不能回话——能回就说明 ACP 是唯一通道，那两条日志只是噪声。

## 明确不做

- 不做 HTTP 反代（CLIProxyAPI 那条路）。社区一手反馈里「反代 gemini3.8 几个月没啥问题」，但「反重力反代用 Claude 死号很快」；ACP 走官方客户端，Google 那边看到的是 agy 自己，风险面小得多。
- 不用 Claude / GPT-OSS 模型。`agy models` 里有 `claude-opus-5-5-*`、`claude-sonnet-5-5-*`、`gpt-oss-120b-medium`，但它们走另一组额度池，且社区对「反代 Claude」的评价是死号快。
- 不做工具文本标记（hakimi 的 `[[QQ:...]]`）。本项目已经有 41 个 stdio MCP 工具和 `toOpenAiTool()`，走真 function calling 更稳。
- 不迁历史。降级到 standalone 时新建同名源会话，不搬 ACP 那边的上下文。

## 决策记录

- **走 ACP 而不是反代**：反代要把 Gemini 的 HTTP 接口伪装成 OpenAI，tools 与图片是已知重灾区（CLIProxyAPI #4995/#6825/#5933/#478）；ACP 是官方给的客户端协议，工具通过 MCP 反向注入，本项目 41 个工具可以原样复用。
- **默认 `gemini-3.8-flash-medium`**：实测 `-low` 的输出只有 1 token、thinking 0，角色扮演会变傻；`-high` 的 thinking 117 token，日常聊天用不上。
- **降级只在 `quota` / `auth` 两类**：`location` 是出口 IP 的问题，换节点就好，降级反而把用户锁在 deepseek 上 30 分钟。
- **`looksLikeFailureReply` 用 usage 判**：失败时 agy 不回 JSON-RPC error，而是把错误文本塞进 `agent_message_chunk`；有 usage 且 `inputTokens > 0` 说明模型真的跑过，不算失败。

## D2 发版手册

**前置**：Inno Setup 6 已装，位置是用户级目录 `C:\Users\Nis\AppData\Local\Programs\Inno Setup 6\ISCC.exe`（`build-installer.mjs:47` 自己会找这个路径，也认 `ISCC` 环境变量与 PATH）。不在 `Program Files` 下，别按系统级安装去找。二选一：

- 发全套：按下面五步走
- 只发 zip：跳过第 2 步，第 4 步改用 `--assets` 只指定 zip

**步骤**

1. 定版本号，两处一起改：`package.json` 的 `version`、`dist\qq-bot\VERSION`（现在都是 `1.2.0`，而 v1.2.0 的 release 已经发过）
2. 出安装包：`node scripts/build-installer.mjs`
   —— 内部先 `build-standalone` 打一份干净绿色目录到 `dist\release`（不带网关、不带个人数据），再调 ISCC 编成 `dist\QQ聊天机器人-<版本>-setup.exe`
   —— `--keep` 复用已有 `dist\release`（当前存在，11 个文件）；`--no-sign` 不签名
3. 出绿色包 `dist\QQ聊天机器人-<版本>.zip`
4. 发版：`node scripts/release.mjs --allow-dirty`
   —— 七阶段 preflight → token → tag → draft → upload → verify → publish
   —— 先建 draft 再传资产最后转正，中途崩了外面看不到
   —— 资产名脚本自动映射成 ASCII 的 `qq-robot-talking-FA-*`，中文名会被 GitHub 弄坏
5. 只发 zip 时：`node scripts/release.mjs --allow-dirty --assets "QQ聊天机器人-<版本>.zip"`

**为什么不能直接跑**：版本号没定；且 `build-installer` 会重建 `dist\release` 与安装包，属于发版级动作，得你说发才发。

### 发版记录（2026-11-28，v1.3.0）

发布地址：https://github.com/NisssOwO/qq-robot-talking-FA/releases/tag/v1.3.0

- 版本号：`package.json` 与 `dist\qq-bot\VERSION` 同步改成 `1.3.0`
- 安装包：`node scripts/build-installer.mjs`（不带 `--keep`，因为已有 `dist\release` 是 11/1 的旧内容），ISCC 编译 35 秒，产物 27.2 MB
- 绿色包：用 `[System.IO.Compression.ZipFile]::CreateFromDirectory(src, dst, Optimal, $false)` 打 `dist\release`，4380 条目 42.0 MB（1.2.0 那次是 4404 条目 44,037,755 字节）
- 资产 SHA256：`qq-robot-talking-FA-1.3.0-setup.exe` c342e79fe2c9…、`qq-robot-talking-FA-v1.3.0.zip` c445048a7b10…，verify 阶段下载回来逐个比对一致

**踩到的两个坑**

1. **git 全局代理是失效的 7897**：`http.proxy` / `https.proxy` 都指向 `127.0.0.1:7897`，而本机 Clash Mi 实际在 `7890`，`git push origin v1.3.0` 直接 `Failed to connect to 127.0.0.1 port 7897`。用 `git -c http.proxy=http://127.0.0.1:7890` 推成功。已把本仓库 proxy 改到 7890。
2. **`release.mjs` 的 upload 阶段有个真 bug**：`state.assets` 落盘时只存了 `kind/name/size/sha256`，没存 `localPath`，upload 里 `path.isAbsolute(a.localPath)` 直接 `TypeError: The "path" argument must be of type string. Received undefined`。dry-run 发现不了，因为 dry-run 在打印后就 `continue` 了。已修：preflight 时把 `localPath`（相对 ROOT）写进 state，upload 时优先用 `spec.localPath`、退到 state 里的相对路径，都没有就明确报错。`test-release.mjs` 仍 49 项全绿。

**未做**：安装包没有签名。`installer\sign.ps1` 调 `Get-ChildItem -CodeSigningCert`，本机 PowerShell 的 Certificate provider 没有这个参数，`build-installer` 报「签名失败（1）」后继续——不影响发布，只是别人装会看到「未知发布者」。

### 发版记录（2026-11-28，v1.3.1）

v1.3.0 的包打在 UI 额度渲染修复之前（`dist\release` 的快照是 10:09，修复在 10:49），装了 1.3.0 点「查询额度」仍是 `周 NaN%`。所以补发一版，不覆盖 v1.3.0——那个 tag 指向 `deacfc7`，修复在后面的 `50f79e4`，覆盖同版本号会让 tag 和包对不上。

- 版本：`1.3.1`，tag 指向 `b4a71bd`
- 安装包：`QQ聊天机器人-1.3.1-setup.exe` 28,487,083 字节（ISCC 编译 29.156 秒）
- 绿色包：`QQ聊天机器人-1.3.1.zip` 44,085,814 字节，4380 条目
- 资产 SHA256：setup `941bcaa47460…`、zip `e9d6246c352f…`，verify 下载回来逐个比对一致
- 发布地址：https://github.com/NisssOwO/qq-robot-talking-FA/releases/tag/v1.3.1

打包前确认 `dist\release\app\ui.html` 含 `d.verdict`（新渲染），避免再发一次旧快照。签名仍失败，同前（`sign.ps1` 的 `CodeSigningCert` 参数不存在）。

**踩的第三个坑**：想把这份记录 amend 进 bump 提交，结果 hash 从 `b4a71bd` 变成 `fa2510d`，而 tag `v1.3.1` 已经指向 `b4a71bd` 推上去了——amend 会让 tag 指向的 commit 变成不可达对象。`git reset --hard b4a71bd` 回退，记录单独成一个提交。**已经打了 tag 的提交不能 amend。**
