// [qqbot-patch:p10-agy-acp] begin
// Antigravity CLI（agy）的 ACP 客户端：官方 Chat 通道，不反代、不复刻 Gemini HTTP 接口。
//
// 为什么走 ACP 而不是 OpenAI 兼容反代：
//   - Google 零容忍反代（社区一手：CLIProxyAPI 反代被封），ACP 是官方对外协议，
//     请求由 agy 自己发出，客户端只做 JSON-RPC。
//   - 反代要清洗工具 schema（Antigravity 路径的 tool_call index / functionResponse.name
//     有已知错配），ACP 让官方进程自己做这一层。
//
// 实测过的协议事实（2026-11-28，agy 1.5.18，Google AI Pro）：
//   - initialize        → agentCapabilities{image, embeddedContext, resume/close/load/list}
//   - session/new       → {sessionId, models:{availableModels}, configOptions:[model, thought_level, mode],
//                          _meta.antigravity.tier:{name,id}}
//   - session/set_model → {sessionId, modelId, thoughtLevel}  (方法名是下划线，setConfig 不存在)
//   - session/set_mode  → {sessionId, modeId}
//   - session/prompt    → {stopReason, usage:{inputTokens,outputTokens,thoughtTokens,...}}
//   - 流式通知 session/update：usage_update{used,size} / session_info_update{title} /
//     agent_thought_chunk / agent_message_chunk / available_commands_update
//
// **最大的坑**：失败不会作为 JSON-RPC error 返回，而是塞进 agent_message_chunk 的正文
// （"⚠ FAILED_PRECONDITION (code 400): User location is not supported…"），stopReason 照样是
// end_turn、usage 缺失。不识别这个模式，机器人会把错误当成自己的回答发出去。

import { spawn } from 'node:child_process';

/** 上下文窗口在 usage_update 里报的 size（实测 1048576，即 1M）。 */
export const ACP_CONTEXT_SIZE_HINT = 1048576;

/** 会话回收：每进程最多开几个 ACP 会话、空闲多久关。ACP worker 不会自己退，只有 close 会。 */
export const ACP_MAX_SESSIONS = 3;
export const ACP_IDLE_CLOSE_MS = 120_000;

/** 致命错误前缀：agy 把 API 失败包装成正文时用的固定样式。 */
const FAILURE_PREFIX = /^\s*[⚠✖]\s*/;

/**
 * 把 agy 塞进正文的错误文本归类。返回 null 表示「不像失败」。
 * @param {string} text
 * @returns {{kind: string, raw: string} | null}
 */
export function classifyAcpFailure(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const hit = raw.match(FAILURE_PREFIX) || /\b(FAILED_PRECONDITION|RESOURCE_EXHAUSTED|UNAUTHENTICATED|PERMISSION_DENIED)\b/.test(raw);
  if (!hit) return null;
  if (/User location is not supported/i.test(raw)) return { kind: 'location', raw };
  if (/RESOURCE_EXHAUSTED|quota|quotaExceeded/i.test(raw)) return { kind: 'quota', raw };
  if (/UNAUTHENTICATED|invalid_grant|credentials/i.test(raw)) return { kind: 'auth', raw };
  if (/FAILED_PRECONDITION|PERMISSION_DENIED/i.test(raw)) return { kind: 'precondition', raw };
  return { kind: 'unknown', raw };
}

/** 正文是否只是「错误回显」：没有 usage 且命中了失败样式，才算失败。 */
export function looksLikeFailureReply({ text, usage }) {
  if (usage && Number(usage.inputTokens) > 0) return null;
  return classifyAcpFailure(text);
}

/** 从 session/new 的结果里抽出可用的模型名与当前档位。 */
export function describeSessionModels(result) {
  const models = result?.models?.availableModels ?? [];
  const opts = result?.configOptions ?? [];
  const model = opts.find((c) => c?.category === 'model' || c?.id === 'model');
  const level = opts.find((c) => c?.category === 'thought_level' || c?.id === 'thought_level');
  const mode = opts.find((c) => c?.category === 'mode' || c?.id === 'mode');
  return {
    models: models.map((m) => ({ id: m.modelId, name: m.name })),
    modelId: model?.currentValue ?? '',
    modelChoices: (model?.options ?? []).map((o) => o.value),
    thoughtLevel: level?.currentValue ?? '',
    thoughtChoices: (level?.options ?? []).map((o) => o.value),
    mode: mode?.currentValue ?? '',
    tier: result?._meta?.antigravity?.tier ?? null
  };
}

/**
 * 起一个 agy acp 子进程，按 NDJSON 收发 JSON-RPC 2.0。
 * @param {object} options
 * @param {string} options.exe        agy 可执行文件
 * @param {string} [options.cwd]      工作目录（sandbox）
 * @param {Record<string,string>} [options.env] 额外环境变量（代理在这里给）
 * @param {(line: string) => void} [options.log]
 * @param {number} [options.requestTimeoutMs]
 * @param {string[]} [options.args]
 */
export function createAgyAcpClient({
  exe,
  cwd,
  env = {},
  log = () => {},
  requestTimeoutMs = 180_000,
  args = ['acp', '--stdio']
} = {}) {
  if (!exe) throw new Error('agy 可执行文件路径缺失');

  /** @type {Map<number, {resolve: Function, reject: Function, timer: any, method: string}>} */
  const pending = new Map();
  const listeners = new Set();
  let idSeq = 1;
  let buf = '';
  let closed = false;
  let spawnError = null;

  const child = spawn(exe, args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env }
  });

  child.on('error', (error) => {
    spawnError = error;
    log(`[agy-acp] 子进程启动失败：${error?.message ?? error}`);
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`agy acp 启动失败：${error?.message ?? error}`));
    }
    pending.clear();
  });

  child.on('exit', (code, signal) => {
    closed = true;
    log(`[agy-acp] 子进程退出 code=${code} signal=${signal ?? ''}`);
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`agy acp 已退出（${p.method}）`));
    }
    pending.clear();
    for (const fn of listeners) {
      try { fn({ type: 'exit', code, signal }); } catch { /* 观察者异常不影响主流程 */ }
    }
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        log(`[agy-acp] 非 JSON 行：${line.slice(0, 200)}`);
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'rpc error'), { rpc: msg.error }));
        else p.resolve(msg.result ?? {});
        continue;
      }
      if (msg.method) {
        // 带 id 且不在 pending 里 = 服务端发来的 request（比如 session/request_permission），
        // 必须由我们回一个 result，否则那一侧会一直挂着等。
        const isRequest = msg.id !== undefined && msg.id !== null;
        for (const fn of listeners) {
          try { fn({ type: isRequest ? 'request' : 'notify', id: msg.id, method: msg.method, params: msg.params }); } catch { /* 同上 */ }
        }
      }
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) log(`[agy-acp:stderr] ${text.slice(0, 400)}`);
  });

  function send(method, params, timeoutMs = requestTimeoutMs) {
    if (closed || spawnError) return Promise.reject(new Error('agy acp 不可用'));
    const id = idSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`agy acp 超时：${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  /** 订阅通知（session/update 等）。返回取消函数。 */
  function onEvent(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    onEvent,
    initialize: (params) => send('initialize', params ?? {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'qq-robot-talking-FA', version: '1.0.0' }
    }),
    newSession: (params) => send('session/new', { mcpServers: [], ...params }),
    setModel: (sessionId, modelId, thoughtLevel) =>
      send('session/set_model', { sessionId, modelId, ...(thoughtLevel ? { thoughtLevel } : {}) }, 20_000),
    setMode: (sessionId, modeId) => send('session/set_mode', { sessionId, modeId }, 20_000),
    closeSession: (sessionId) => send('session/close', { sessionId }, 20_000).catch(() => ({})),
    resumeSession: (sessionId) => send('session/resume', { sessionId }, 20_000),
    listSessions: () => send('session/list', {}, 20_000),
    prompt: (sessionId, text, { meta } = {}) =>
      send('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: String(text ?? '') }],
        ...(meta ? { _meta: meta } : {})
      }),
    /** 回服务端发来的 request（session/request_permission 之类）。 */
    respond(id, result) {
      if (closed || spawnError) return false;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
      return true;
    },
    get closed() { return closed; },
    kill() {
      closed = true;
      try { child.kill(); } catch { /* 已退出 */ }
    }
  };
}

/**
 * 跑一个回合：发 prompt、收集流式片段、判定成败。
 * @param {ReturnType<typeof createAgyAcpClient>} client
 * @param {string} sessionId
 * @param {string} text
 * @param {object} [options]
 * @returns {Promise<{text: string, thought: string, stopReason: string, usage: object|null,
 *   failure: null | {kind: string, raw: string}, updates: string[], title: string}>}
 */
export async function runAcpTurn(client, sessionId, text, { meta, timeoutMs } = {}) {
  let body = '';
  let thought = '';
  let title = '';
  const updates = [];

  const off = client.onEvent((ev) => {
    if (ev.type !== 'notify') return;
    const sid = ev.params?.sessionId;
    if (sid && sid !== sessionId) return;
    const update = ev.params?.update;
    if (!update) return;
    updates.push(update.sessionUpdate);
    if (update.sessionUpdate === 'agent_message_chunk') {
      const piece = update.content?.text ?? '';
      if (piece) body += piece;
    } else if (update.sessionUpdate === 'agent_thought_chunk') {
      const piece = update.content?.text ?? '';
      if (piece) thought += piece;
    } else if (update.sessionUpdate === 'session_info_update') {
      title = String(update.title ?? title);
    }
  });

  try {
    const result = await client.prompt(sessionId, text, { meta, timeoutMs });
    const usage = result?.usage ?? null;
    const failure = looksLikeFailureReply({ text: body, usage });
    return {
      text: body,
      thought,
      stopReason: String(result?.stopReason ?? ''),
      usage,
      failure,
      updates,
      title
    };
  } finally {
    off();
  }
}
// [qqbot-patch:p10-agy-acp] end
