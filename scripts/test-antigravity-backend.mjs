// Antigravity backend 的端到端测试：真的 spawn 一个假 agy 子进程，
// 走真实的 NDJSON JSON-RPC 管道，验证 backend 契约（workspace/sessions/events）的形状。
//
// 运行：F:\node-v24.16.0-win-x64\node.exe scripts\test-antigravity-backend.mjs

import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBackend } from '../src/backend/contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;

function eq(name, actual, expected) {
  if (Object.is(actual, expected)) passed += 1;
  else {
    failed += 1;
    console.error(`  ✗ ${name} — 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
  }
}

function ok(name, cond, detail = '') {
  if (cond) passed += 1;
  else {
    failed += 1;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// 假 agy：够 backend 走完建会话 + 一轮 + 失败分支
const FAKE = String.raw`
import { createInterface } from 'node:readline';
const mode = process.env.FAKE_AGY_MODE || 'ok';
const SID = 'acp-sess-1';
let promptCount = 0;
let pendingPromptId = null;
function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
function notify(method, params) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); }

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const t = line.trim(); if (!t) return;
  let m; try { m = JSON.parse(t); } catch { return; }
  const { id, method, params } = m;
  // 客户端回给我们的权限响应（没有 method，只有一个 id）
  if (!method && id === 900) {
    notify('session/update', { sessionId: SID, update: { sessionUpdate: 'perm_echo', perm: JSON.stringify(m.result) } });
    notify('session/update', { sessionId: SID, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', name: 'mcp_snowluma_qq_status', status: 'completed', content: [{ type: 'text', text: '工具输出：OK perm=' + JSON.stringify(m.result) }] } });
    notify('session/update', { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '工具返回 OK' } } });
    return reply(pendingPromptId, { stopReason: 'end_turn', usage: { inputTokens: 12000, outputTokens: 30, thoughtTokens: 10 } });
  }
  // 客户端会关会话（失败重建、空闲回收都会），不回这条它会等满超时。
  if (method === 'session/close') return reply(id, {});
  if (method === 'initialize') return reply(id, {
    protocolVersion: 1,
    agentInfo: { name: 'Fake ACP', version: '0.0.1' },
    agentCapabilities: { sessionCapabilities: { resume: true, close: true } },
    authMethods: [{ id: 'oauth-personal' }],
    _meta: { antigravity: { tier: true, systemPrompt: { append: true } } }
  });
  if (method === 'session/new') {
    notify('session/update', { sessionId: SID, update: { sessionUpdate: 'session_info_update', title: '测试' } });
    return reply(id, {
      sessionId: SID,
      models: { availableModels: [{ modelId: 'gemini-3.8-flash-medium', name: 'A' }] },
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-3.8-flash',
          options: [{ value: 'gemini-3.8-flash' }, { value: 'gemini-4-neon' }] },
        { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'medium',
          options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }
      ],
      _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } }
    });
  }
  if (method === 'session/set_model' || method === 'session/set_mode' || method === 'session/close') return reply(id, {});
  if (method === 'session/prompt') {
    promptCount += 1;
    const userText = (params?.prompt || []).map((p) => p.text || '').join('');
    const appendMeta = params?._meta?.antigravity?.systemPrompt?.append;
    notify('session/update', { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '回声：' + userText } } });
    if (appendMeta) {
      notify('session/update', { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[系统提示 ' + appendMeta.length + ' 字]' } } });
    }
    if (mode === 'location' || (mode === 'location-once' && promptCount === 1)) {
      notify('session/update', { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n' } } });
      return reply(id, { stopReason: 'end_turn' });
    }
    if (mode === 'quota') {
      notify('session/update', { sessionId: SID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ RESOURCE_EXHAUSTED: Individual quota reached.' } } });
      return reply(id, { stopReason: 'end_turn' });
    }
    if (mode === 'tool') {
      // 先报 tool_call，再发权限请求，客户端不回就一直挂——真实 agy 就是这样。
      pendingPromptId = id;
      notify('session/update', { sessionId: SID, update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'mcp_snowluma_qq_status', status: 'in_progress', rawInput: { toolSummary: '查状态' }, title: 'Run x' } });
      notify('session/update', { sessionId: SID, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', name: 'mcp_snowluma_qq_status', status: 'pending', rawInput: { toolSummary: '查状态' }, title: 'Run x' } });
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 900,
        method: 'session/request_permission',
        params: {
          sessionId: SID,
          toolCall: { toolCallId: 'call_1', name: 'mcp_snowluma_qq_status' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
          ]
        }
      }) + '\n');
      return;
    }
    return reply(id, { stopReason: 'end_turn', usage: { inputTokens: 12000, outputTokens: 88, thoughtTokens: 40 } });
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no ' + method } }) + '\n');
});
`;

const root = mkdtempSync(path.join(tmpdir(), 'agy-backend-'));
mkdirSync(root, { recursive: true });
const fakePath = path.join(root, 'fake-agy.mjs');
writeFileSync(fakePath, FAKE, 'utf8');

function makeBackend(mode, opts = {}) {
  return createBackend(
    {
      backend: 'antigravity',
      stateDir: opts.stateDir ?? path.join(root, `state-${mode}-${Math.random().toString(36).slice(2, 6)}`),
      antigravity: {
        exe: process.execPath,
        args: [fakePath, 'acp', '--stdio'],
        cwd: root,
        proxy: '',
        model: 'gemini-3.8-flash-medium',
        env: { FAKE_AGY_MODE: mode }
      }
    },
    { log: opts.logs ? (m) => opts.logs.push(String(m)) : () => {} }
  );
}

/** 收事件直到 turn/end。 */
async function drain(backend, sessionId, timeoutMs = 20_000) {
  const events = [];
  const gen = backend.events.mux({});
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (Date.now() > deadline) return { events, timedOut: true };
    const next = await Promise.race([
      gen.next(),
      new Promise((r) => setTimeout(() => r({ done: true, timeout: true }), 300))
    ]);
    if (next?.timeout) continue;
    if (next?.done) break;
    const payload = next.value?.payload;
    if (!payload) continue;
    if (payload.type === 'session/event' && payload.sessionId === sessionId) {
      events.push(payload.event);
      if (payload.event.type === 'turn/end') return { events, timedOut: false };
    }
  }
  return { events, timedOut: false };
}

// ── 1. kind 与基本契约 ───────────────────────────────────────────────────
{
  const b = makeBackend('ok');
  eq('backend.kind', b.kind, 'antigravity');
  ok('有 workspace.create', typeof b.workspace?.create === 'function');
  ok('有 sessions.prompt', typeof b.sessions?.prompt === 'function');
  ok('有 events.mux', typeof b.events?.mux === 'function');

  const ws = await b.workspace.create({ path: root });
  ok('workspace.create 返回 id', !!ws.result?.value?.workspace?.id);

  const created = await b.sessions.create({ workspaceId: ws.result.value.workspace.id, agentPreset: 'qq' });
  const sid = created.result?.value?.sessionId;
  ok('sessions.create 返回 sessionId', !!sid);
  eq('create 是 ok', created.result?.ok, true);

  const listed = await b.sessions.list();
  ok('list 里有这个会话', (listed.result?.value?.sessions ?? []).some((s) => s.sessionId === sid));

  const bad = await b.sessions.prompt({ sessionId: 'no-such-session', content: [{ type: 'text', text: 'x' }] });
  eq('不存在的会话返回 not-found', bad.result?.error?.code, 'not-found');

  const empty = await b.sessions.prompt({ sessionId: sid, content: [] });
  eq('空 content 返回 invalid', empty.result?.error?.code, 'invalid');

  await b.dispose();
}

// ── 2. 正常一轮：事件序列 + usage + 系统提示注入 ─────────────────────────
{
  const b = makeBackend('ok');
  const created = await b.sessions.create({ workspaceId: 'ws-1', agentPreset: 'qq' });
  const sid = created.result.value.sessionId;
  b.events.follow(sid);

  const p = await b.sessions.prompt({
    sessionId: sid,
    content: [{ type: 'text', text: '今天好累' }],
    system: '你是七草はづき，不是助手。'
  });
  eq('prompt 被接受', p.result?.value?.accepted, true);

  const { events, timedOut } = await drain(b, sid);
  eq('没有超时', timedOut, false);
  ok('第一个事件是 turn/start', events[0]?.type === 'turn/start', JSON.stringify(events[0]?.type));
  const assistant = events.find((e) => e.type === 'assistant/message');
  ok('有 assistant/message', !!assistant);
  ok('正文是回声', String(assistant?.data?.message?.content?.[0]?.text || '').includes('回声：今天好累'));
  ok('系统提示走 _meta 追加（长度回显）', String(assistant?.data?.message?.content?.[0]?.text || '').includes('[系统提示'));
  eq('usage.inputTokens 透传', assistant?.data?.usage?.inputTokens, 12000);
  eq('thoughtTokens 记为 reasoning', assistant?.data?.usage?.reasoningTokens, 40);
  eq('provider 标记', assistant?.data?.provider, 'antigravity');

  const end = events.find((e) => e.type === 'turn/end');
  eq('正常结束 kind=completed', end?.data?.reason?.kind, 'completed');

  const q = await b.quotaStatus();
  eq('未降级', q.degraded, false);
  eq('有一个活跃 ACP 会话', q.sessions, 1);

  await b.dispose();
}

// ── 3. 地区失败：识别成 failed，不发正文 ─────────────────────────────────
{
  const b = makeBackend('location');
  const created = await b.sessions.create({ workspaceId: 'ws-1' });
  const sid = created.result.value.sessionId;
  b.events.follow(sid);

  await b.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: '在吗' }] });
  const { events } = await drain(b, sid);

  const assistant = events.find((e) => e.type === 'assistant/message');
  ok('失败时不发 assistant/message（不把报错当回答）', !assistant);
  const end = events.find((e) => e.type === 'turn/end');
  eq('结束原因 failed', end?.data?.reason?.kind, 'failed');
  eq('code 带 location', end?.data?.reason?.code, 'acp_location');
  ok('message 保留原始错误', String(end?.data?.reason?.message || '').includes('location'));

  await b.dispose();
}

// ── 4. 额度失败：进入降级 ────────────────────────────────────────────────
{
  const b = makeBackend('quota');
  const created = await b.sessions.create({ workspaceId: 'ws-1' });
  const sid = created.result.value.sessionId;
  b.events.follow(sid);

  await b.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: '在吗' }] });
  const { events } = await drain(b, sid);
  const end = events.find((e) => e.type === 'turn/end');
  eq('额度失败 code', end?.data?.reason?.code, 'acp_quota');

  const q = await b.quotaStatus();
  eq('已进入降级', q.degraded, true);
  ok('降级原因记录 quota', String(q.reason).includes('quota'));
  ok('有解除时间', q.until > Date.now());

  await b.dispose();
}

// ── 5. selectModel：解析族 + 档位 ────────────────────────────────────────
{
  const b = makeBackend('ok');
  const created = await b.sessions.create({ workspaceId: 'ws-1' });
  const sid = created.result.value.sessionId;
  const r = await b.sessions.selectModel({ sessionId: sid, provider: 'antigravity', model: 'gemini-3.8-flash-high' });
  eq('selectModel 返回 ok', r.result?.ok, true);
  eq('回显模型', r.result?.value?.selected?.model, 'gemini-3.8-flash-high');
  // bridge 会把自己那份 llm.model（deepseek-…）原样传进来：那不是 ACP 认得的名字，
  // 写进会话之后建会话会落到默认模型 gemini-4-neon，比 flash-medium 贵得多。
  const ignored = await b.sessions.selectModel({ sessionId: sid, provider: 'antigravity', model: 'deepseek-v4.1-flash' });
  eq('非 ACP 模型名不覆盖已有模型', ignored.result?.value?.selected?.model, 'gemini-3.8-flash-high');
  const switched = await b.sessions.selectModel({ sessionId: sid, provider: 'antigravity', model: 'gemini-4-hydrogen-xhigh' });
  eq('ACP 家族仍可切换', switched.result?.value?.selected?.model, 'gemini-4-hydrogen-xhigh');
  ok('切回 flash 档位仍能解析', (await b.sessions.selectModel({ sessionId: sid, model: 'gemini-3.8-flash-medium' })).result?.ok === true);
  await b.dispose();
}

// ── 6. callUnary 模型目录 ────────────────────────────────────────────────
{
  const b = makeBackend('ok');
  const cat = await b.callUnary('session.modelCatalog');
  eq('provider id', cat.result?.value?.providers?.[0]?.id, 'antigravity');
  ok('上下文窗口 1M', cat.result?.value?.providers?.[0]?.models?.[0]?.contextWindow === 1048576);
  const other = await b.callUnary('unknown.method');
  eq('未知方法返回 unsupported', other.result?.error?.code, 'unsupported');
  await b.dispose();
}

// ── 7. 工具链路：权限请求自动批准 + tool/call、tool/result 事件 ─────────
{
  const b = makeBackend('tool');
  const created = await b.sessions.create({ workspaceId: 'ws-1' });
  const sid = created.result.value.sessionId;
  b.events.follow(sid);
  await b.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: '查一下状态' }] });
  const { events, timedOut } = await drain(b, sid, 10_000);
  ok('工具回合没有超时', !timedOut);

  const call = events.find((e) => e.type === 'tool/call');
  ok('发出 tool/call', !!call);
  eq('工具名去掉了 mcp_ 前缀', call?.data?.name, 'qq_status');
  eq('callId 透传', call?.data?.callId, 'call_1');

  const result = events.find((e) => e.type === 'tool/result');
  ok('发出 tool/result', !!result);
  const resultText = String(result?.data?.message?.content?.[0]?.text ?? '');
  ok('结果文本带回来', resultText.includes('工具输出：OK'), resultText.slice(0, 80));
  eq('结果不算错误', result?.data?.message?.isError, false);
  // 权限请求必须被自动批准，否则真实 agy 会一直挂在 pending。
  ok('权限请求回的是 allow', resultText.includes('"optionId":"allow"'), resultText.slice(0, 120));

  const end = events.find((e) => e.type === 'turn/end');
  eq('回合正常结束', end?.data?.reason?.kind, 'completed');
  ok('有助手消息', events.some((e) => e.type === 'assistant/message' && String(JSON.stringify(e.data)).includes('工具返回 OK')));
  await b.dispose();
}

// ── 8. 契约层分派 ────────────────────────────────────────────────────────
{
  let threw = null;
  try { createBackend({ backend: 'nope' }, { log: () => {} }); } catch (e) { threw = e; }
  ok('未知 backend 抛错', !!threw);
  ok('错误信息列出三种', /antigravity/.test(String(threw?.message)));
}

// ── 9. 旧会话文件里的脏模型名回落到配置值 ────────────────────────────────
// 11-28 修 bug 之前，bridge 的 llm.model（deepseek-v4.1-flash）被写进了会话文件，
// loadSession 直接吃它，建会话就走到「不在可选清单 → 用默认 gemini-4-neon」。
// 这一组守的是：磁盘上的脏值不能再影响选型。
{
  const stateDir = path.join(root, 'state-dirty-model');
  const b1 = makeBackend('ok', { stateDir });
  const created = await b1.sessions.create({ workspaceId: 'ws-1' });
  const sid = created.result.value.sessionId;
  b1.events.follow(sid);
  await b1.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: '第一轮' }] });
  await drain(b1, sid, 10_000);
  await b1.dispose();

  const file = path.join(stateDir, 'antigravity', 'sessions', `${sid}.json`);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  eq('会话文件里存的是配置的模型名', saved.model, 'gemini-3.8-flash-medium');
  saved.model = 'deepseek-v4.1-flash';
  writeFileSync(file, JSON.stringify(saved), 'utf8');

  const logs = [];
  const b2 = makeBackend('ok', { stateDir, logs });
  b2.events.follow(sid);
  await b2.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: '第二轮' }] });
  const { events } = await drain(b2, sid, 10_000);

  ok('脏模型名没让会话落到默认', !logs.some((l) => l.includes('不在可选清单')), logs.join(' | ').slice(0, 200));
  ok('按配置的模型建了会话', logs.some((l) => l.includes('模型设为 gemini-3.8-flash')), logs.join(' | ').slice(0, 300));
  eq('第二轮正常结束', events.find((e) => e.type === 'turn/end')?.data?.reason?.kind, 'completed');
  await b2.dispose();
}

// Windows 上假子进程退出得比 rmSync 慢，目录常被占着——清不掉就算了，临时目录自己会收。
try { rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ }

console.log(`\nantigravity backend 测试：${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
