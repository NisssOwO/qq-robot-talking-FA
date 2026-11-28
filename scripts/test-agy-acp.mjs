// Antigravity ACP 客户端与额度模块的单测。
//
// 不联网、不真跑 agy：用一个假的 agy 子进程（临时生成的 .mjs）跑真实的
// spawn + NDJSON JSON-RPC 往返，这样测的是真协议管道，而不是 mock 函数。
//
// 运行：F:\node-v24.16.0-win-x64\node.exe scripts\test-agy-acp.mjs

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ACP_CONTEXT_SIZE_HINT,
  classifyAcpFailure,
  looksLikeFailureReply,
  describeSessionModels,
  createAgyAcpClient,
  runAcpTurn
} from '../src/backend/agy-acp-client.mjs';
import {
  DEFAULT_QUOTA_THRESHOLDS,
  parseUsageOutput,
  parseCreditsOutput,
  geminiQuota,
  evaluateQuota
} from '../src/backend/agy-quota.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;

function ok(name, condition, detail = '') {
  if (condition) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function eq(name, actual, expected) {
  ok(name, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
}

// ────────────────────────────────────────────────────────────
// 假 agy：实现 ACP 的最小可观测子集
// ────────────────────────────────────────────────────────────
const FAKE_SOURCE = String.raw`
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_AGY_MODE || 'ok';
const SESSION_ID = 'sess-fake-1';
let buf = '';

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: 1,
      agentInfo: { name: 'Fake ACP Server', version: '0.0.1' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        sessionCapabilities: { resume: true, close: true, load: true, list: true, additionalDirectories: true }
      },
      authMethods: [{ id: 'oauth-personal' }, { id: 'oauth-business' }],
      _meta: { antigravity: { tier: true, systemPrompt: { append: true } } }
    });
  }

  if (method === 'session/new') {
    return reply(id, {
      sessionId: SESSION_ID,
      models: {
        availableModels: [
          { modelId: 'gemini-3.8-flash-medium', name: 'Gemini 3.8 Flash (Medium)' },
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }
        ],
        currentModelId: 'gemini-4-neon-high'
      },
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon' }, { value: 'gemini-3.8-flash' }] },
        { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high',
          options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
        { id: 'mode', category: 'mode', type: 'select', currentValue: 'default',
          options: [{ value: 'default' }, { value: 'plan' }] }
      ],
      _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } }
    });
  }

  if (method === 'session/set_model' || method === 'session/set_mode') {
    notify('session/update', {
      sessionId: SESSION_ID,
      update: { sessionUpdate: 'config_dump', dump: params }
    });
    return reply(id, {});
  }

  if (method === 'session/close') return reply(id, {});

  if (method === 'session/prompt') {
    if (mode === 'slow') return; // 故意不回，测超时
    if (mode === 'rpc-error') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }) + '\n');
      return;
    }
    const userText = (params?.prompt || []).map((p) => p.text || '').join('');

    notify('session/update', { sessionId: SESSION_ID, update: { sessionUpdate: 'usage_update', used: 100, size: 1048576 } });
    notify('session/update', { sessionId: SESSION_ID, update: { sessionUpdate: 'session_info_update', title: '拉面的定义' } });
    notify('session/update', { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想一想…' } } });

    if (mode === 'location') {
      notify('session/update', {
        sessionId: SESSION_ID,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n' } }
      });
      return reply(id, { stopReason: 'end_turn' });
    }

    if (mode === 'quota') {
      notify('session/update', {
        sessionId: SESSION_ID,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ RESOURCE_EXHAUSTED: Individual quota reached.' } }
      });
      return reply(id, { stopReason: 'end_turn' });
    }

    // 正常：分两块推，验证拼接与 thought 分流
    notify('session/update', { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到：' } } });
    notify('session/update', { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: userText } } });
    return reply(id, {
      stopReason: 'end_turn',
      usage: { inputTokens: 10018, outputTokens: 210, thoughtTokens: 169, totalTokens: 10228 }
    });
  }

  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } }) + '\n');
});
`;

const tmp = mkdtempSync(path.join(tmpdir(), 'fake-agy-'));
const fakePath = path.join(tmp, 'fake-agy.mjs');
writeFileSync(fakePath, FAKE_SOURCE, 'utf8');

function makeClient(mode, extra = {}) {
  return createAgyAcpClient({
    exe: process.execPath,
    args: [fakePath, 'acp', '--stdio'],
    env: { FAKE_AGY_MODE: mode },
    requestTimeoutMs: extra.requestTimeoutMs ?? 8000,
    log: extra.log ?? (() => {})
  });
}

// ────────────────────────────────────────────────────────────
// 1. 失败识别（这是整个模块存在的理由：错误伪装成正文）
// ────────────────────────────────────────────────────────────
{
  eq('地区错误归为 location', classifyAcpFailure('\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n')?.kind, 'location');
  eq('额度错误归为 quota', classifyAcpFailure('⚠ RESOURCE_EXHAUSTED: Individual quota reached.')?.kind, 'quota');
  eq('鉴权错误归为 auth', classifyAcpFailure('⚠ UNAUTHENTICATED: invalid_grant')?.kind, 'auth');
  eq('其余 PRECONDITION 归为 precondition', classifyAcpFailure('⚠ FAILED_PRECONDITION: sandbox')?.kind, 'precondition');
  eq('普通正文不算失败', classifyAcpFailure('今天好累啊，想睡觉'), null);
  eq('空串不算失败', classifyAcpFailure(''), null);
  eq('提到 quota 的普通句子也算（宁可误判不放过）', classifyAcpFailure('⚠ quota').kind, 'quota');
}

// ────────────────────────────────────────────────────────────
// 2. looksLikeFailureReply：有 usage 就是真回答
// ────────────────────────────────────────────────────────────
{
  const withUsage = looksLikeFailureReply({ text: '⚠ 我警告你别这样', usage: { inputTokens: 100 } });
  eq('有 usage 时不算失败（正文里的感叹号不当错误）', withUsage, null);
  const noUsage = looksLikeFailureReply({ text: '⚠ FAILED_PRECONDITION (code 400): User location is not supported', usage: null });
  eq('无 usage 且命中样式才算失败', noUsage?.kind, 'location');
  const zeroInput = looksLikeFailureReply({ text: '⚠ FAILED_PRECONDITION', usage: { inputTokens: 0 } });
  eq('usage.inputTokens 为 0 仍算失败', zeroInput !== null, true);
  const normal = looksLikeFailureReply({ text: '嗯，我在。', usage: null });
  eq('无 usage 但正文正常不算失败', normal, null);
}

// ────────────────────────────────────────────────────────────
// 3. describeSessionModels
// ────────────────────────────────────────────────────────────
{
  const d = describeSessionModels({
    models: { availableModels: [{ modelId: 'gemini-3.8-flash-medium', name: 'A' }] },
    configOptions: [
      { category: 'model', currentValue: 'gemini-3.8-flash', options: [{ value: 'gemini-3.8-flash' }, { value: 'gemini-4-neon' }] },
      { category: 'thought_level', currentValue: 'medium', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
      { category: 'mode', currentValue: 'default', options: [{ value: 'default' }] }
    ],
    _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } }
  });
  eq('抽出 modelId', d.modelId, 'gemini-3.8-flash');
  eq('抽出档位', d.thoughtLevel, 'medium');
  eq('抽出档位候选', d.thoughtChoices.length, 3);
  eq('抽出 tier', d.tier?.name, 'Google AI Pro');
  eq('抽出 availableModels', d.models.length, 1);
  eq('空输入不炸', describeSessionModels(undefined).modelId, '');
}

// ────────────────────────────────────────────────────────────
// 4. 真管道：initialize → newSession → setModel → prompt
// ────────────────────────────────────────────────────────────
{
  const client = makeClient('ok');
  const init = await client.initialize();
  eq('initialize 拿到 agentInfo', init.agentInfo?.version, '0.0.1');
  eq('initialize 带 sessionCapabilities', init.agentCapabilities?.sessionCapabilities?.resume, true);

  const session = await client.newSession({ cwd: HERE, mcpServers: [] });
  eq('session/new 返回 sessionId', session.sessionId, 'sess-fake-1');
  const desc = describeSessionModels(session);
  eq('configOptions 里的当前模型', desc.modelId, 'gemini-4-neon');

  const setRes = await client.setModel('sess-fake-1', 'gemini-3.8-flash', 'medium');
  eq('session/set_model 返回空对象', Object.keys(setRes).length, 0);

  const turn = await runAcpTurn(client, 'sess-fake-1', '你好');
  eq('流式正文拼接', turn.text, '收到：你好');
  eq('thinking 单独分流', turn.thought, '想一想…');
  eq('stopReason', turn.stopReason, 'end_turn');
  eq('usage 带回来', turn.usage.inputTokens, 10018);
  eq('正常回合不算失败', turn.failure, null);
  eq('自动标题', turn.title, '拉面的定义');
  ok('updates 记录了 usage_update', turn.updates.includes('usage_update'));

  await client.closeSession('sess-fake-1');
  client.kill();
}

// ────────────────────────────────────────────────────────────
// 5. 失败伪装成正文：必须在 turn 结果里被识别
// ────────────────────────────────────────────────────────────
{
  const client = makeClient('location');
  await client.initialize();
  await client.newSession({ cwd: HERE });
  const turn = await runAcpTurn(client, 'sess-fake-1', '在吗');
  eq('地区失败被识别', turn.failure?.kind, 'location');
  eq('失败那时没有 usage', turn.usage, null);
  ok('失败正文仍能被看到（便于日志取证）', turn.text.includes('User location is not supported'));
  client.kill();
}

{
  const client = makeClient('quota');
  await client.initialize();
  await client.newSession({ cwd: HERE });
  const turn = await runAcpTurn(client, 'sess-fake-1', '在吗');
  eq('额度耗尽被识别', turn.failure?.kind, 'quota');
  client.kill();
}

// ────────────────────────────────────────────────────────────
// 6. RPC error 与超时
// ────────────────────────────────────────────────────────────
{
  const client = makeClient('rpc-error');
  await client.initialize();
  await client.newSession({ cwd: HERE });
  let code = null;
  try {
    await client.prompt('sess-fake-1', '在吗');
  } catch (error) {
    code = error?.rpc?.code ?? null;
  }
  eq('RPC error 带出原始 code', code, -32601);
  client.kill();
}

{
  const client = makeClient('slow', { requestTimeoutMs: 300 });
  await client.initialize();
  let timedOut = false;
  try {
    await runAcpTurn(client, 'sess-fake-1', '在吗');
  } catch (error) {
    timedOut = /超时/.test(String(error?.message));
  }
  eq('不响应会超时', timedOut, true);
  client.kill();
}

// ────────────────────────────────────────────────────────────
// 7. 额度解析（用 2026-11-28 的真实输出）
// ────────────────────────────────────────────────────────────
const REAL_USAGE = [
  'Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-04T03:15:40Z',
  'Gemini Models\tFive Hour Limit Remaining\t97%\t2026-11-28T04:01:48Z',
  'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z'
].join('\n');

{
  const parsed = parseUsageOutput(REAL_USAGE);
  const g = geminiQuota(parsed);
  eq('解析出两组', Object.keys(parsed.groups).length, 2);
  eq('Gemini 周额度 98', g.weekly.remaining, 98);
  eq('Gemini 5 小时 97', g.fiveHour.remaining, 97);
  eq('Gemini 周重置时间', g.weekly.resetsAt, '2026-12-04T03:15:40Z');
  const claude = parsed.groups['Claude and GPT models'];
  eq('1970 零值视为未开启', claude.weekly.unopened, true);
  eq('1970 零值的重置时间清空', claude.weekly.resetsAt, '');
}

{
  const parsed = parseUsageOutput('');
  eq('空输出解析出空组', Object.keys(parsed.groups).length, 0);
  const parsed2 = parseUsageOutput('随便一行\n没有百分号');
  eq('无百分号的行被忽略', Object.keys(parsed2.groups).length, 0);
}

{
  const credits = parseCreditsOutput('Remaining credits\t0\nUpgrade\thttps://antigravity.google/g1-upgrade');
  eq('credits 解析', credits.remaining, 0);
  eq('credits 升级链接', credits.upgradeUri, 'https://antigravity.google/g1-upgrade');
  eq('credits 空输入', parseCreditsOutput('').remaining, null);
}

// ────────────────────────────────────────────────────────────
// 8. 降级判定
// ────────────────────────────────────────────────────────────
{
  const q = evaluateQuota({ parsed: parseUsageOutput(REAL_USAGE) });
  eq('98/97 判为 ok', q.level, 'ok');
  eq('ok 时 ok=true', q.ok, true);
  eq('带上重置时间', q.resetWeekly, '2026-12-04T03:15:40Z');

  const low = evaluateQuota({
    parsed: parseUsageOutput('Gemini Models\tWeekly Limit Remaining\t80%\t2026-12-04T03:15:40Z\nGemini Models\tFive Hour Limit Remaining\t15%\t2026-11-28T04:01:48Z')
  });
  eq('5 小时 15% 判为 exhausted', low.level, 'exhausted');
  eq('exhausted 时 ok=false', low.ok, false);
  ok('原因点名 5 小时', low.reason.includes('5 小时'));

  const lowWeek = evaluateQuota({
    parsed: parseUsageOutput('Gemini Models\tWeekly Limit Remaining\t5%\t2026-12-04T03:15:40Z\nGemini Models\tFive Hour Limit Remaining\t90%\t2026-11-28T04:01:48Z')
  });
  eq('周额度 5% 判为 exhausted', lowWeek.level, 'exhausted');
  ok('原因点名本周', lowWeek.reason.includes('本周'));

  const zero = evaluateQuota({
    parsed: parseUsageOutput('Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-04T03:15:40Z\nGemini Models\tFive Hour Limit Remaining\t0%\t2026-11-28T04:01:48Z')
  });
  eq('0% 判为 exhausted', zero.level, 'exhausted');

  const warn = evaluateQuota({
    parsed: parseUsageOutput('Gemini Models\tWeekly Limit Remaining\t15%\t2026-12-04T03:15:40Z\nGemini Models\tFive Hour Limit Remaining\t35%\t2026-11-28T04:01:48Z')
  });
  eq('接近阈值判为 warn 但 ok', warn.level, 'warn');
  eq('warn 时 ok=true', warn.ok, true);

  const empty = evaluateQuota({ parsed: parseUsageOutput('') });
  eq('解析不到额度时 ok=true（不因取不到就停工）', empty.ok, true);
  eq('解析不到时 level=warn', empty.level, 'warn');

  const custom = evaluateQuota({
    parsed: parseUsageOutput('Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-04T03:15:40Z\nGemini Models\tFive Hour Limit Remaining\t50%\t2026-11-28T04:01:48Z'),
    thresholds: { fiveHour: 60, weekly: 60 }
  });
  eq('自定义阈值生效', custom.level, 'exhausted');

  eq('默认阈值 5h=20', DEFAULT_QUOTA_THRESHOLDS.fiveHour, 20);
  eq('默认阈值 周=10', DEFAULT_QUOTA_THRESHOLDS.weekly, 10);
}

eq('上下文窗口提示值 1M', ACP_CONTEXT_SIZE_HINT, 1048576);

rmSync(tmp, { recursive: true, force: true });

console.log(`\nagy-acp 测试：${passed} 通过，${failed} 失败`);
if (failed > 0) process.exit(1);
