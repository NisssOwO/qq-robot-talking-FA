# Antigravity 面板引导与体验优化 TODO

> 目标：补齐 Antigravity 后端在 `3199` 面板里的**配置入口、登录后引导、运行态/自检联动**，同时修掉已发现的配置保存与 UI 反馈 bug。
> 起点：2026-11-28（基于 v1.3.1 / `488e7f0`）。**U1–U12 已全部实现并同步至 `dist/qq-bot/`**（11 个测试脚本 + `patch-check` 全绿；如需在运行中的实例立即生效，重启面板与机器人进程即可）。

---

## 进度总览

| 编号 | 分组 | 内容 | 优先级 | 状态 | 涉及文件 | 验收标准 |
| --- | --- | --- | --- | --- | --- | --- |
| U1 | Bug 修复 | 修复 `mergeConfig()` 保存配置时把 `backend: 'antigravity'` 静默覆盖成 `'standalone'` | 高 | ✅ 已完成 | `app/ui.mjs` | 面板点「保存配置」后 `config.json` 保留 `backend: "antigravity"` |
| U2 | Bug 修复 | 修复「模型与密钥」底部保存栏缺失 `toast3` 元素，且保存后自动刷新回填掩码 | 高 | ✅ 已完成 | `app/ui.html` | 点「保存配置」显示「已保存」或错误原因，密码框重新显示已填掩码 |
| U3 | 配置闭环 | `mergeConfig()` 支持保存 `antigravity.{model, proxy, exe}`；代理显式留空不强行兜底 `7890` | 高 | ✅ 已完成 | `app/ui.mjs`、`src/backend/antigravity-acp.mjs` | 面板修改模型/代理/路径后写入 `config.json`；显式清空代理时按空值生效 |
| U4 | 模型与密钥索引 | 「后端」卡片补齐 Antigravity 表单（模型名 + 常用 chip、代理地址、`agy.exe` 路径）与登录后 3 步引导 | 高 | ✅ 已完成 | `app/ui.html` | 不用手动改 `config.json` 即可在面板配完 Antigravity 并看懂登录后怎么做 |
| U5 | 角色提示联动 | 选中 Antigravity 时，左侧「语言模型」卡片顶部提示其仅作「额度不足时的自动降级备用」 | 高 | ✅ 已完成 | `app/ui.html` | 切换后端单选框时左侧提示实时联动显隐 |
| U6 | 交互减负 | 「后端」卡片按所选后端条件展开对应子区块（Antigravity / DSH 互斥显隐）；「网关接入」默认折叠 | 中 | ✅ 已完成 | `app/ui.html` | 选直连时不露出 DSH 与 Antigravity 子配置；「网关接入」可点击展开 |
| U7 | 重启闭环 | 「模型与密钥」底部保存栏增加「保存并重启机器人」按钮；切换后端后显式提醒重启 | 中 | ✅ 已完成 | `app/ui.html` | 机器人运行中时点一键保存并重启，无需切回「启动与状态」页 |
| U8 | 额度与错误归因 | 「查询额度」失败按原因分类提示（缺 `agy.exe` / 未 `agy acp --login` / 代理或地区受限）；进页自动复用 5 分钟缓存 | 中 | ✅ 已完成 | `app/ui.mjs`、`app/ui.html` | 常见失败给出明确下一步动作；5 分钟内重进页面直接显示上次额度 |
| U9 | 快速开始引导 | 「快速开始」第 2 步兼容 Antigravity / DSH，不再强制要求填 DeepSeek API Key 才算完成 | 中 | ✅ 已完成 | `app/ui.html` | 选 Antigravity 且检测到 `agy.exe` 时，第 2 步显示「已完成」 |
| U10 | 运行态与自检 | `bridge.js` 暴露 `backend.quotaStatus()` 到 `/api/live`；`ui.mjs` 传入 `selfcheck`；自检按 `backend` 区分检查项 | 中 | ✅ 已完成 | `src/bridge.js`、`app/ui.mjs`、`src/selfcheck.mjs`、`scripts/test-selfcheck.mjs` | `backend=antigravity` 无直连 Key 时自检为 `warn` 而非 `fail`；检查 `agy.exe` 存在性；降级状态在自检和概览可见 |
| U11 | 用量页联动 | 「令牌用量」页顶部增加 Antigravity 订阅额度卡（5 小时 / 周窗口剩余、重置时间、降级状态） | 低-中 | ✅ 已完成 | `app/ui.html` | 后端为 Antigravity 时在「令牌用量」页可直接看窗口剩余与刷新按钮 |
| U12 | 同步与回归 | 同步改动到 `dist/qq-bot/`（校验 SHA256），跑全套单测并更新补丁台帐 | 高 | ✅ 已完成 | `dist/qq-bot/*`、`work/patches/*` | 11 个测试脚本 + `patch-check` 全绿；5 份运行文件 SHA256 一致 |

---

## 分阶段执行建议

### 第一批：修 Bug + 「模型与密钥」闭环（U1–U8）
聚焦纯面板层（`app/ui.mjs` + `app/ui.html`，外加代理空值处理），风险最低、体感提升最大：

1. **U1 + U3（`app/ui.mjs`）**
   - `mergeConfig()` 第 1963 行：把 `input.backend` 改为三态白名单 `antigravity | dsh | standalone`。
   - 新增 `input.antigravity`（或平铺字段 `agModel / agProxy / agExe`）合并逻辑，保留原有未传字段。
   - 代理默认值区分 `undefined`（首次默认 `http://127.0.0.1:7890`）与 `""`（显式留空不走代理）。
2. **U2 + U4 + U5 + U6 + U7（`app/ui.html`）**
   - 底部保存栏补 `<span class="toast" id="toast3"></span>` 和「保存并重启机器人」按钮；`saveAll()` 成功后调 `refresh()` 回填掩码。
   - 「后端」卡片里给 `Antigravity 订阅` 增加专属子区块：
     - **模型名**输入框 + 快捷 chip（`gemini-3.8-flash-medium` / `gemini-3.8-flash-high` / `gemini-4-neon-high`）
     - **代理地址**输入框（默认提示 `http://127.0.0.1:7890`）
     - **`agy.exe` 路径**输入框（留空走本机默认路径）
     - **查询额度（兼登录验收）**按钮 + 状态行
     - **登录后怎么用（3 步紧凑指引）**：① 终端执行 `agy acp --login` → ② 点「查询额度」验收登录与代理 → ③ 保存并重启机器人即可，之后在 QQ 正常聊天
   - 选中 `antigravity` 时收起 DSH 子区块，并在左侧「语言模型」卡顶部展示提示：「当前主后端为 Antigravity，此处接口与 Key 仅作为额度耗尽时的自动降级备用」。
   - 「网关接入」卡片改为 `<details>` 折叠块（默认收起）。
3. **U8（错误归因与缓存复用）**
   - `/panel/api/antigravity/quota`（不带 `force=1` 且仅读缓存，或返回 `cached` 标记）允许前端进页时无感展示 5 分钟内已有结果。
   - 失败信息识别三类高频原因并附带修复建议：
     - `没找到 agy` → 提示检查 `agy.exe` 路径或安装 Antigravity CLI
     - 未登录 / 认证失败 → 提示在终端运行 `agy acp --login`
     - `User location is not supported` / 超时 / 代理拒绝 → 提示检查代理端口或切换日本 / 新加坡 / 美国节点

### 第二批：引导与运行态联动（U9–U11）
涉及 `bridge.js` 和 `selfcheck.mjs`，需要同步 `dist/qq-bot/src/` 并重启机器人进程：

1. **U9（「快速开始」适配）**
   - `/panel/api/status` 返回 `antigravity.exeFound`（布尔值）。
   - `startView` 第 2 步改为「选好模型大脑」，支持 `standalone`（有 Key）/ `antigravity`（找到 `agy.exe`）/ `dsh`（有地址）三种完成态。
2. **U10（`quotaStatus()` 接通自检与概览）**
   - `src/bridge.js` 在 `/api/live` 中带出 `antigravity: await backend.quotaStatus?.()`。
   - `app/ui.mjs` 组装 `selfcheck` 上下文时传入 `config.backend`、`antigravity.exeFound`、以及来自 `/api/live` 或 `quotaCache` 的 `quota`。
   - `src/selfcheck.mjs`：
     - `backend === 'antigravity'` 时：新增 `antigravity-exe` 检查项；`llm-key` 缺失降级为 `warn`（提示未配降级备用 Key）。
     - 若 `quota.degraded` 为真，在自检与概览状态栏明确提示「已降级到备用后端」及恢复时间。
   - 补充 `scripts/test-selfcheck.mjs` 单测。
3. **U11（「令牌用量」页订阅额度卡）**
   - 当 `backend === 'antigravity'` 时，在「令牌用量」页顶部展示 5 小时 / 周窗口剩余百分比与重置时间，提供刷新按钮。

---

## 实施注意点（来自交接文档）

- `app/ui.html` 为 **CRLF** 行尾，编辑时注意匹配行尾，避免大段误替换。
- 改完 `app/ui.html` 刷新 `3199` 即可；改 `app/ui.mjs` 需重启面板进程；改 `src/bridge.js` / `src/selfcheck.mjs` / `src/backend/*` 需同步到 `dist/qq-bot/` 并重启 `QQ聊天机器人.exe`。
- 同步后对比 `src/`、`app/` 与 `dist/qq-bot/` 对应文件的 SHA256，确保运行目录一致。
