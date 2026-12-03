// [qqbot-patch:p10-agy-acp] begin
// Antigravity 后端：走官方 `agy acp`（Agent Client Protocol），把订阅额度当模型用。
//
// 为什么不是「反代成 OpenAI 兼容接口」：
//   - Google 对反代零容忍（CLIProxyAPI 反代被封的一手反馈），ACP 是官方对外协议，
//     请求由 agy 自己发出，我们只做 JSON-RPC 客户端。
//   - 反代要把 OpenAI 的 tools 洗成 Antigravity 的形状，那条路上 tool_call index /
//     functionResponse.name 的已知错配正好命中本项目「非流式 + 多轮工具」。
//
// 与 standalone 后端的关系：
//   - 对外形状完全一样（workspace / sessions / events / respond / callUnary），
//     这样 bridge.js 只需要换一个工厂函数。
//   - **上下文由 agy 维护**，不是我们维护 messages。所以 audit-recovery 那套
//     「清空本地 messages」在这里换成「关掉 ACP 会话重开」。
//   - 额度见底时按被动降级转给 standalone：真跑到失败才切，不在每轮之前去查 /usage
//     （查一次就是一次模型调用，反而更贵）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { rpcOk, rpcFail } from './contract.mjs';
import { createStandaloneBackend } from './standalone.mjs';
import {
  createAgyAcpClient,
  runAcpTurn,
  describeSessionModels,
  ACP_MAX_SESSIONS,
  ACP_IDLE_CLOSE_MS
} from './agy-acp-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

/** 默认 agy 位置（本机实测）。找不到就让用户在 config 里写 antigravity.exe。 */
const DEFAULT_AGY = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');

/** 降级持续多久：额度耗尽后先歇 30 分钟再试 ACP。 */
const DEGRADE_MS = 30 * 60 * 1000;
// ACP 认得的模型家族。用来把 bridge 传进来的 llm.model（deepseek-…）挡在外面——
// 那个名字不在 agy 的清单里，放进去只会让会话落到默认模型上。
const ACP_MODEL_RE = /^(gemini[-.]|claude-|gpt-oss)/i;

function nowIso() {
  return new Date().toISOString();
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** 每个会话「这一轮说什么」。ACP 那边自己攒上下文，我们只留一份给降级和排障用。 */
function tailText(text, max = 4000) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(-max) : s;
}

/**
 * @param {object} cfg bridge 的 loadConfig() 结果
 * @param {{log?: Function, toolRegistry?: object}} [options]
 */
export function createAntigravityBackend(cfg, { log = () => {}, toolRegistry } = {}) {
  const acpCfg = cfg?.antigravity ?? {};
  const exe = String(acpCfg.exe || DEFAULT_AGY);
  const cwd = String(acpCfg.cwd || ROOT);
  const model = String(acpCfg.model || 'gemini-3.8-flash-medium');
  const thoughtLevel = String(acpCfg.thoughtLevel || '');
  const proxy = acpCfg.proxy === undefined ? 'http://127.0.0.1:7890' : String(acpCfg.proxy).trim();
  // 测试时允许换掉子进程命令行（用 node 跑假 agy），生产不传就是 agy acp --stdio。
  const acpArgs = Array.isArray(acpCfg.args) && acpCfg.args.length ? acpCfg.args.map(String) : ['acp', '--stdio'];

  const stateDir = path.resolve(ROOT, cfg?.stateDir ? String(cfg.stateDir) : 'state', 'antigravity');
  const sessionsDir = path.join(stateDir, 'sessions');
  const metaFile = path.join(stateDir, 'meta.json');
  const degradeFile = path.join(stateDir, 'degrade.json');

  const env = {
    ...(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy } : {}),
    ...(acpCfg.env && typeof acpCfg.env === 'object' ? acpCfg.env : {})
  };

  // 降级开关：额度/地区失败后一段时间内直接走 standalone，不要再每轮撞一次 ACP。
  let degrade = readJsonFile(degradeFile, { until: 0, reason: '' });
// 从盘上读回来时可能已经是「降级中」，先记住，等它自然到期再打一条「已恢复」。
let degradeWasActive = degrade.until > Date.now();
// 连续地区受限计数：换会话没用，只能换节点，攒够三次直接在日志里说清楚。
let locationHits = 0;

  /** @type {Map<string, any>} */
  const sessions = new Map();
  let meta = readJsonFile(metaFile, { workspaces: {}, sessionSeq: 0 });

  const tools = toolRegistry;

  // ── 事件总线（与 standalone 同形） ───────────────────────────────────────
  const followed = new Set();
  const bus = {
    queue: [],
    waiters: [],
    push(frame) {
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.queue.push(frame);
    },
    async *stream(signal) {
      for (;;) {
        if (signal?.aborted) return;
        if (this.queue.length) {
          yield { payload: this.queue.shift() };
          continue;
        }
        const frame = await new Promise((resolve) => {
          this.waiters.push(resolve);
          signal?.addEventListener?.('abort', () => resolve(null), { once: true });
        });
        if (!frame) return;
        yield { payload: frame };
      }
    }
  };

  function emit(sessionId, event, { snapshot = false } = {}) {
    if (!followed.has(sessionId)) return;
    bus.push(snapshot
      ? { type: 'session/snapshot', sessionId, snapshot: event }
      : { type: 'session/event', sessionId, event });
  }

  // ── ACP 客户端（一个 agy 进程，多会话） ──────────────────────────────────
  let client = null;
  let clientInit = null;
  /** ACP 会话 id → 本地会话 id，用来把工具事件投到正确的会话上。 */
  const acpToLocal = new Map();

  /**
   * 全局事件处理：权限请求 + 工具事件。
   *
   * 权限请求是这里最要紧的一条：实测 agy 在调用 MCP 工具前会发
   * `session/request_permission`（options 里是 allow / deny），**不回就一直挂着**，
   * 表现为 tool_call_update 卡在 status=pending，整轮超时。机器人本来就是自动执行，
   * 所以一律批准——真正的边界在 MCP server 内部（发送类工具要令牌 + 白名单）。
   */
  function onAcpEvent(c, ev) {
    if (ev.type === 'request') {
      if (ev.method === 'session/request_permission') {
        const opts = ev.params?.options ?? [];
        const pick = opts.find((o) => String(o?.optionId) === 'allow')
          ?? opts.find((o) => /allow|approve/i.test(`${o?.optionId ?? ''}${o?.kind ?? ''}`))
          ?? opts[0];
        const resp = pick
          ? { outcome: { outcome: 'selected', optionId: pick.optionId } }
          : { outcome: { outcome: 'cancelled' } };
        c.respond(ev.id, resp);
        log(`[antigravity] 批准工具调用：${ev.params?.toolCall?.name ?? '?'} → ${pick?.optionId ?? '取消'}`);
      } else {
        // 未见过的方法一律取消，避免对端等一个永远不会来的回复。
        c.respond(ev.id, { outcome: { outcome: 'cancelled' } });
        log(`[antigravity] 未处理的请求 ${ev.method}（已回取消）`);
      }
      return;
    }
    if (ev.type !== 'notify') return;
    const u = ev.params?.update;
    if (!u) return;
    if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return;
    const localId = acpToLocal.get(ev.params?.sessionId);
    if (!localId) return;
    // agy 报的工具名带 MCP 前缀（mcp_snowluma_qq_status），去掉它日志和面板才好认。
    const name = String(u.name ?? '').replace(/^mcp_[a-z0-9]+_/i, '');
    if (u.sessionUpdate === 'tool_call') {
      emit(localId, { type: 'tool/call', data: { name, callId: u.toolCallId, arguments: u.rawInput ?? u.args ?? {} } });
      return;
    }
    if (u.status === 'completed' || u.status === 'failed') {
      const text = Array.isArray(u.content)
        ? u.content.map((c) => c?.content?.text ?? c?.text ?? '').join('')
        : '';
      emit(localId, {
        type: 'tool/result',
        data: {
          message: {
            role: 'tool',
            source: { callId: u.toolCallId, name },
            content: [{ type: 'text', text: text || String(u.title ?? ''), isError: u.status === 'failed' }],
            isError: u.status === 'failed'
          }
        }
      });
    }
  }

  async function ensureClient() {
    if (client && !client.closed) return client;
    if (clientInit) return clientInit;
    clientInit = (async () => {
      // 路径写错了先说清楚，不要拖到 60 秒超时才报。
      if (!fs.existsSync(exe)) throw new Error(`agy 不存在：${exe}（改 config.json 的 antigravity.exe）`);
      log(`[antigravity] 启动 agy acp：${exe}（代理 ${proxy || '无'}）`);
      const c = createAgyAcpClient({ exe, args: acpArgs, cwd, env, log, requestTimeoutMs: 300_000 });
      c.onEvent((ev) => onAcpEvent(c, ev));
      await c.initialize();
      client = c;
      clientInit = null;
      log('[antigravity] ACP 握手完成');
      return c;
    })().catch((error) => {
      clientInit = null;
      throw error;
    });
    return clientInit;
  }

  /** 挂给 agy 的 MCP server 清单：同机 stdio，不需要反向隧道。 */
  function mcpServers() {
    const list = [];
    const snow = path.join(ROOT, 'src', 'mcp-snowluma-safe.js');
    const web = path.join(ROOT, 'src', 'mcp-web-search-safe.js');
    if (fs.existsSync(snow)) list.push({ name: 'snowluma', command: process.execPath, args: [snow], env: {} });
    if (fs.existsSync(web)) list.push({ name: 'web', command: process.execPath, args: [web], env: {} });
    return list;
  }

  function sessionFile(sessionId) {
    return path.join(sessionsDir, `${sessionId}.json`);
  }

  function saveSession(s) {
    try {
      writeJsonFile(sessionFile(s.id), {
        id: s.id,
        workspaceId: s.workspaceId,
        preset: s.preset,
        acpSessionId: s.acpSessionId ?? null,
        model: s.model ?? null,
        thoughtLevel: s.thoughtLevel ?? '',
        recent: (s.recent ?? []).slice(-20),
        createdAt: s.createdAt,
        updatedAt: nowIso()
      });
      meta.sessions ??= {};
      meta.sessions[s.id] = { workspaceId: s.workspaceId, preset: s.preset, updatedAt: nowIso() };
      writeJsonFile(metaFile, meta);
      return true;
    } catch (error) {
      log(`[antigravity] 保存会话失败（${s.id}）：${error?.message ?? error}`);
      return false;
    }
  }

  function loadSession(sessionId) {
    if (sessions.has(sessionId)) return sessions.get(sessionId);
    const data = readJsonFile(sessionFile(sessionId), null);
    if (!data) return null;
    const s = {
      id: data.id ?? sessionId,
      workspaceId: data.workspaceId,
      preset: data.preset ?? null,
      acpSessionId: data.acpSessionId ?? null,
      // 旧会话文件可能存着修复前写进去的非 ACP 模型名（如 deepseek-v4.1-flash），
      // 直接吃会让建会话走到「不在可选清单 → 用默认」，而默认 gemini-4-neon 比配置的贵一个量级。
      model: ACP_MODEL_RE.test(String(data.model ?? '')) ? data.model : model,
      thoughtLevel: data.thoughtLevel ?? thoughtLevel,
      recent: Array.isArray(data.recent) ? data.recent : [],
      createdAt: data.createdAt ?? nowIso(),
      turnSeq: 0,
      abort: null,
      chain: Promise.resolve(),
      lastUsedAt: 0
    };
    sessions.set(s.id, s);
    return s;
  }

  /** 关掉 ACP 会话：上下文在 agy 那边，我们清不掉，只能连会话一起关。 */
  async function dropAcpSession(s, why) {
    if (!s.acpSessionId) return;
    const old = s.acpSessionId;
    s.acpSessionId = null;
    acpToLocal.delete(old);
    saveSession(s);
    try {
      if (client && !client.closed) await client.closeSession(old);
      log(`[antigravity] 关闭 ACP 会话 ${old}（${why}）`);
    } catch (error) {
      log(`[antigravity] 关闭 ACP 会话失败（${old}）：${error?.message ?? error}`);
    }
  }

  async function ensureAcpSession(s) {
    const c = await ensureClient();
    if (s.acpSessionId) return s.acpSessionId;
    const created = await c.newSession({ cwd, mcpServers: mcpServers() });
    s.acpSessionId = created.sessionId;
    acpToLocal.set(s.acpSessionId, s.id);
    const desc = describeSessionModels(created);
    // 模型名 ACP 分成「族 + 档位」两段：gemini-3.8-flash-medium → modelId gemini-3.8-flash + thoughtLevel medium。
    const m = String(s.model ?? model).match(/^(.*?)-(low|medium|high|xhigh)$/);
    const wantModel = m ? m[1] : String(s.model ?? model);
    const wantLevel = s.thoughtLevel || (m ? m[2] : '');
    if (wantModel && desc.modelChoices.includes(wantModel)) {
      try {
        await c.setModel(created.sessionId, wantModel, wantLevel || undefined);
        log(`[antigravity] 模型设为 ${wantModel}${wantLevel ? ` / ${wantLevel}` : ''}`);
      } catch (error) {
        log(`[antigravity] 设置模型失败（继续用默认 ${desc.modelId}）：${error?.message ?? error}`);
      }
    } else if (wantModel) {
      log(`[antigravity] 模型 ${wantModel} 不在可选清单（${desc.modelChoices.join(', ')}），用默认 ${desc.modelId}`);
    }
    saveSession(s);
    log(`[antigravity] ACP 会话 ${s.acpSessionId} 已建（tier=${desc.tier?.name ?? '未知'}）`);
    return s.acpSessionId;
  }

  // 空闲回收：ACP worker 不会自己退，只有 close 会。
  let sweeper = null;
  function startSweeper() {
    if (sweeper) return;
    sweeper = setInterval(() => {
      const now = Date.now();
      const live = [...sessions.values()].filter((s) => s.acpSessionId);
      const byIdle = live
        .filter((s) => now - (s.lastUsedAt || 0) > ACP_IDLE_CLOSE_MS)
        .sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
      const over = live.length - ACP_MAX_SESSIONS;
      const victims = [...byIdle];
      for (let i = 0; i < Math.max(0, over); i += 1) {
        const cand = live.find((s) => !victims.includes(s));
        if (cand) victims.push(cand);
      }
      for (const s of victims) dropAcpSession(s, '空闲回收');
    }, 60_000);
    sweeper.unref?.();
  }

  // ── 降级：真失败才切，切过去 30 分钟后再试 ACP ──────────────────────────
  let fallback = null;
  function getFallback() {
    if (!fallback) {
      log('[antigravity] 降级到 standalone（deepseek）');
      fallback = createStandaloneBackend({ ...cfg, backend: 'standalone' }, { log, toolRegistry: tools });
    }
    return fallback;
  }

  function enterDegrade(reason) {
    degrade = { until: Date.now() + DEGRADE_MS, reason: String(reason ?? '') };
    degradeWasActive = true;
    try { writeJsonFile(degradeFile, degrade); } catch { /* 落盘失败不影响内存状态 */ }
    log(`[antigravity] 进入降级（${reason}），${new Date(degrade.until).toISOString()} 后重试 ACP`);
  }

  // 降级到期要自己收尾：degraded() 是每条消息都会问的，顺便把状态清掉，
  // 否则面板会一直显示「降级中」，人以为还在用备用模型。
  function degraded() {
    if (degrade.until > Date.now()) return true;
    if (degradeWasActive) {
      degradeWasActive = false;
      degrade = { until: 0, reason: '' };
      try { writeJsonFile(degradeFile, degrade); } catch { /* 无所谓 */ }
      log('[antigravity] 降级已到期，下一条消息回到 ACP');
    }
    return false;
  }

  // ── 一轮 ──────────────────────────────────────────────────────────────────
  async function runTurnOnce(s, userText, { system, media } = {}) {
    const turn = (s.turnSeq += 1);
    const startedAt = Date.now();
    s.lastUsedAt = startedAt;
    s.abort = new AbortController();

    emit(s.id, { type: 'turn/start', data: { turn } });

    // 静态角色卡走 _meta 追加：agy 的 agent 文件是共享的，每会话的人设只能这么塞。
    const meta = {};
    const sysText = String(system ?? '').trim();
    if (sysText) meta.antigravity = { systemPrompt: { append: sysText } };

    // 地区 / 额度 / 鉴权失败：先把这个 ACP 会话丢掉（下次开口是全新会话），
    // 额度/鉴权还要进降级窗口。这里不做同轮重试——重试要重放整段对话，
    // 而且已经流出去的字没法撤回，交给上层下一轮再试更干净。
    let result = null;
    let failure = null;
    try {
      const acpId = await ensureAcpSession(s);
      const c = client;
      result = await runAcpTurn(c, acpId, userText, { meta });
      if (result.failure) failure = result.failure;
    } catch (error) {
      failure = { kind: 'transport', raw: String(error?.message ?? error) };
    }

    if (failure && ['location', 'quota', 'auth', 'precondition'].includes(failure.kind)) {
      log(`[antigravity] 回合失败（${failure.kind}）：${tailText(failure.raw, 200)}`);
      await dropAcpSession(s, `失败重建：${failure.kind}`);
      if (failure.kind === 'quota' || failure.kind === 'auth') {
        enterDegrade(failure.kind);
      }
      // location 不是账号问题，是出口 IP 落在了 Gemini 不支持的地区。
      // 重建会话治不了这个，只有换节点；连续三次就把话说明白，
      // 免得人对着「User location is not supported」猜是配置错了。
      if (failure.kind === 'location') {
        locationHits += 1;
        if (locationHits === 3) {
          log(`[antigravity] 连续 3 次地区受限：当前出口走 ${proxy}，换一个 Gemini 支持地区的节点（日本 / 新加坡 / 美国）再试`);
        }
      } else {
        locationHits = 0;
      }
    } else if (!failure) {
      locationHits = 0;
    }

    const text = String(result?.text ?? '').trim();
    const usage = result?.usage ?? null;

    if (text && !failure) {
      s.recent = [...(s.recent ?? []), { role: 'assistant', at: nowIso(), text: tailText(text, 2000) }].slice(-20);
      emit(s.id, {
        type: 'assistant/message',
        data: {
          turn,
          step: 1,
          model: s.model ?? model,
          provider: 'antigravity',
          ...(usage ? {
            usage: {
              inputTokens: Number(usage.inputTokens) || 0,
              outputTokens: Number(usage.outputTokens) || 0,
              reasoningTokens: Number(usage.thoughtTokens) || 0,
              cachedReadTokens: Number(usage.cachedReadTokens) || 0
            }
          } : {}),
          message: { role: 'assistant', content: [{ type: 'text', text }] }
        }
      });
    }

    emit(s.id, {
      type: 'turn/end',
      data: {
        turn,
        reason: failure
          ? { kind: 'failed', code: `acp_${failure.kind}`, message: tailText(failure.raw, 300), acp: { kind: failure.kind } }
          : { kind: 'completed' }
      }
    });

    saveSession(s);
    log(`[antigravity] 回合 ${turn} 完成：${((Date.now() - startedAt) / 1000).toFixed(1)}s，正文 ${text.length} 字${usage ? `，in ${usage.inputTokens} / out ${usage.outputTokens}` : ''}`);
    return text;
  }

  async function runTurn(s, userText, opts) {
    // 降级窗口内直接转交，不再每轮撞一次 ACP。
    if (degraded()) {
      const fb = getFallback();
      const sid = await ensureFallbackSession(s, fb);
      return fb.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: userText }], system: opts?.system });
    }
    return runTurnOnce(s, userText, opts);
  }

  /** 降级时在 standalone 里开一个同源会话（历史不迁移，ACP 的上下文搬不过来）。 */
  async function ensureFallbackSession(s, fb) {
    if (s.fallbackSessionId) {
      const listed = await fb.sessions.list();
      if ((listed.result?.value?.sessions ?? []).some((x) => x.sessionId === s.fallbackSessionId)) {
        return s.fallbackSessionId;
      }
    }
    const created = await fb.sessions.create({ workspaceId: s.workspaceId, agentPreset: s.preset });
    s.fallbackSessionId = created.result?.value?.sessionId ?? null;
    saveSession(s);
    log(`[antigravity] 降级会话 ${s.fallbackSessionId} 已建（历史不迁移）`);
    return s.fallbackSessionId;
  }

  // ── Backend 契约 ─────────────────────────────────────────────────────────
  const backend = {
    kind: 'antigravity',

    workspace: {
      async create({ path: dir } = {}) {
        const id = newId('ws');
        meta.workspaces ??= {};
        meta.workspaces[id] = { id, path: dir ?? null, title: path.basename(dir ?? '') || 'workspace', createdAt: nowIso() };
        try { writeJsonFile(metaFile, meta); } catch { /* 同上 */ }
        return rpcOk({ workspace: { id, path: dir ?? null, title: meta.workspaces[id].title }, created: true });
      },
      async rename({ workspaceId, title } = {}) {
        meta.workspaces ??= {};
        if (meta.workspaces[workspaceId]) {
          meta.workspaces[workspaceId].title = title;
          writeJsonFile(metaFile, meta);
        }
        return rpcOk({ ok: true });
      },
      async archiveSession({ sessionId } = {}) {
        const s = sessions.get(sessionId);
        if (s) {
          await dropAcpSession(s, '归档');
          sessions.delete(sessionId);
          followed.delete(sessionId);
        }
        return rpcOk({ ok: true });
      }
    },

    sessions: {
      auditStatus({ sessionId } = {}) {
        // ACP 侧没有「本地 messages 可以清」这回事；审核隔离靠关会话重开。
        const s = sessions.get(sessionId) ?? loadSession(sessionId);
        return s ? { recovery: null, blocked: false } : null;
      },

      async create({ workspaceId, agentPreset } = {}) {
        const id = newId('sess');
        const s = {
          id,
          workspaceId,
          preset: agentPreset ?? null,
          acpSessionId: null,
          model,
          thoughtLevel,
          recent: [],
          createdAt: nowIso(),
          turnSeq: 0,
          abort: null,
          chain: Promise.resolve(),
          lastUsedAt: 0
        };
        sessions.set(id, s);
        saveSession(s);
        log(`[antigravity] 会话 ${id} 已创建（preset=${agentPreset ?? '无'}）`);
        return rpcOk({ sessionId: id });
      },

      async prompt({ sessionId, content, system } = {}) {
        const s = sessions.get(sessionId) ?? loadSession(sessionId);
        if (!s) return rpcFail('not-found', `session ${sessionId} 不存在`);
        const blocks = Array.isArray(content) ? content : [];
        const text = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
        const media = blocks
          .filter((b) => b && typeof b.mimeType === 'string' && typeof b.data === 'string' && b.data)
          .slice(0, 4);
        if (!text && !media.length) return rpcFail('invalid', 'prompt 内容为空');
        s.abort = new AbortController();
        s.chain = s.chain.then(() => runTurn(s, text || '（对方发来一张图片）', { system, media })).catch((error) => {
          log(`[antigravity] 回合异常（${s.id}）：${error?.message ?? error}`);
        });
        return rpcOk({ accepted: true });
      },

      async selectModel({ sessionId, provider, model: m } = {}) {
        const s = sessions.get(sessionId) ?? loadSession(sessionId);
        if (!s) return rpcFail('not-found', `session ${sessionId} 不存在`);
        // bridge 会把它自己那份 llm.model（比如 deepseek-v4.1-flash）原样传进来。
        // 那不是 ACP 认得的名字：写进 s.model 之后，下一轮建会话就会走到
        // 「模型不在可选清单，用默认」——而默认是 gemini-4-neon，比我们要的
        // gemini-3.8-flash-medium 贵得多。所以只接受 ACP 家族的模型名。
        const want = m ? String(m) : '';
        if (!ACP_MODEL_RE.test(want)) {
          if (want && want !== s.model) {
            log(`[antigravity] 忽略非 ACP 模型名 ${want}（继续用 ${s.model ?? model}）`);
          }
          return rpcOk({ selected: { provider: provider ?? null, model: s.model ?? model } });
        }
        s.model = want;
        const parts = want.match(/^(.*?)-(low|medium|high|xhigh)$/);
        if (parts) s.thoughtLevel = parts[2];
        if (s.acpSessionId && client && !client.closed && parts) {
          try { await client.setModel(s.acpSessionId, parts[1], parts[2]); } catch { /* 下一轮重开再设 */ }
        }
        saveSession(s);
        return rpcOk({ selected: { provider: provider ?? null, model: want } });
      },

      async list() {
        return rpcOk({ sessions: [...sessions.values()].map((s) => ({ sessionId: s.id, workspaceId: s.workspaceId, preset: s.preset })) });
      },

      async markTurnUnsent({ sessionId, turn } = {}) {
        // ACP 侧的助手消息我们不留对象引用，只能标在 recent 记录上（供人工核对）。
        const s = sessions.get(sessionId);
        if (!s) return rpcOk({ marked: 0 });
        let marked = 0;
        for (const item of s.recent ?? []) {
          if (item.turn !== Number(turn) || item.unsent) continue;
          item.unsent = true;
          marked += 1;
        }
        if (marked) saveSession(s);
        return rpcOk({ marked });
      }
    },

    settings: {
      async describe() {
        return rpcOk({ namespaces: [] });
      },
      async update() {
        return rpcOk({ ok: true });
      }
    },

    agentPresets: {
      async list() {
        const dir = path.join(ROOT, 'dsh', 'agent-presets');
        let names = [];
        try {
          names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
        } catch { /* 没有 preset 目录就返回空 */ }
        return rpcOk({ presets: names.map((name) => ({ id: name, name })) });
      }
    },

    events: {
      follow(sessionId) {
        followed.add(sessionId);
        const s = loadSession(sessionId);
        if (!s) return;
        emit(sessionId, {
          sessionId,
          messages: (s.recent ?? []).slice(-50).map((m) => ({ role: m.role, content: m.text })),
          projections: {}
        }, { snapshot: true });
      },
      forget(sessionId) {
        followed.delete(sessionId);
      },
      mux({ signal } = {}) {
        return bus.stream(signal);
      }
    },

    async respond() {
      return rpcOk({ ok: true });
    },

    async stopSessionWork(sessionId) {
      const s = sessions.get(sessionId);
      if (s?.abort) s.abort.abort();
      return rpcOk({ ok: true });
    },

    async callUnary(method) {
      if (method === 'session.modelCatalog' || method === 'session.models') {
        return rpcOk({
          providers: [{
            id: 'antigravity',
            name: 'Antigravity',
            models: [
              { id: 'gemini-3.8-flash-medium', name: 'Gemini 3.8 Flash (Medium)', contextWindow: 1048576 },
              { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)', contextWindow: 1048576 },
              { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', contextWindow: 1048576 }
            ]
          }]
        });
      }
      return rpcFail('unsupported', `antigravity 不支持 ${method}`);
    },

    /** 给面板读的额度/降级状态。 */
    async quotaStatus() {
      return {
        degraded: degraded(),
        until: degrade.until,
        reason: degrade.reason,
        exe,
        proxy,
        model,
        sessions: [...sessions.values()].filter((s) => s.acpSessionId).length
      };
    },

    async dispose() {
      if (sweeper) clearInterval(sweeper);
      for (const s of sessions.values()) {
        if (s.acpSessionId) await dropAcpSession(s, '退出');
      }
      if (client) client.kill();
      if (fallback) await fallback.dispose?.();
      await tools?.dispose?.();
    }
  };

  startSweeper();
  log(`[antigravity] backend 就绪：${exe} / 模型 ${model}${thoughtLevel ? ` / ${thoughtLevel}` : ''}${degraded() ? '（当前处于降级）' : ''}`);
  return backend;
}
// [qqbot-patch:p10-agy-acp] end
