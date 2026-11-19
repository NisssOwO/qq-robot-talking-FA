import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStandaloneBackend } from '../src/backend/standalone.mjs';
import { planAuditIsolation } from '../src/audit-recovery-v2.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audit-recovery-'));
const originalFetch = globalThis.fetch;
const requests = [];
const responses = [];
let actions = 0;
const tools = {
  list: async () => [{ name: 'send' }],
  toOpenAiTool: () => ({ type: 'function', function: { name: 'send', parameters: { type: 'object', properties: {} } } }),
  call: async () => { actions++; return { text: 'already sent', images: [] }; },
  close: async () => {}
};
const cfg = (name) => ({ stateDir: path.join(root, name), llm: { apiKey: 'test', baseUrl: 'http://test.invalid/v1', model: 'test' } });
const ok = (content = 'done') => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const audit = () => new Response(JSON.stringify({ error: { code: 'data_inspection_failed', message: 'Input text data may contain inappropriate content' } }), { status: 400 });
globalThis.fetch = async (_url, init) => {
  requests.push(JSON.parse(init.body));
  assert.ok(responses.length, 'unexpected request / automatic replay');
  return responses.shift()();
};
const value = (res) => { assert.equal(res.result.ok, true); return res.result.value; };
const sessionPath = (config, id) => path.join(config.stateDir, 'standalone', 'sessions', `${id}.json`);
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
function follower(backend, id) {
  const controller = new AbortController();
  const stream = backend.events.mux({ signal: controller.signal });
  backend.events.follow(id);
  return {
    controller,
    async next(type) {
      for (;;) {
        let timer;
        const item = await Promise.race([
          stream.next(),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`event timeout: ${type}`)), 3000); })
        ]).finally(() => clearTimeout(timer));
        assert.ok(!item.done, `stream ended before ${type}`);
        const frame = item.value.payload;
        if (type === 'snapshot' && frame.type === 'session/snapshot') return frame.snapshot;
        if (frame.event?.type === type) return frame.event.data;
      }
    }
  };
}
async function prompt(backend, id, text, system = 'ROLE-KEEP') {
  value(await backend.sessions.prompt({ sessionId: id, system, content: [{ type: 'text', text }] }));
}
let checks = 0;
function check(name) { checks++; console.log(`ok ${checks} - ${name}`); }
try {
  const config = cfg('normal');
  let backend = createStandaloneBackend(config, { toolRegistry: tools });
  const id = value(await backend.sessions.create({})).sessionId;
  let events = follower(backend, id);
  await events.next('snapshot');
  responses.push(() => ok('OLD-REPLY'));
  await prompt(backend, id, 'OLD-HISTORY');
  assert.equal((await events.next('turn/end')).reason.kind, 'completed');
  responses.push(audit);
  const before = requests.length;
  await prompt(backend, id, 'FAILED-INPUT');
  const end = await events.next('turn/end');
  assert.equal(end.reason.audit, true);
  assert.equal(end.reason.recovered, true);
  assert.equal(end.reason.blocked, false);
  assert.equal(end.reason.notify, false);
  assert.equal(requests.length, before + 1);
  let disk = read(sessionPath(config, id));
  assert.deepEqual(disk.messages, []);
  assert.equal(disk.summary, '');
  assert.equal(disk.auditBlocked, null);
  const archived = read(path.join(config.stateDir, 'standalone', disk.auditRecovery.archive));
  assert.match(JSON.stringify(archived), /FAILED-INPUT/);
  assert.match(JSON.stringify(archived), /OLD-HISTORY/);
  check('审核只调用一次，先留档再清空历史与摘要，解除暂停');

  responses.push(() => ok());
  await prompt(backend, id, 'NEW-INPUT');
  await events.next('turn/end');
  const fresh = JSON.stringify(requests.at(-1).messages);
  assert.match(fresh, /ROLE-KEEP/);
  assert.match(fresh, /NEW-INPUT/);
  assert.doesNotMatch(fresh, /OLD-HISTORY|FAILED-INPUT|OLD-REPLY/);
  check('下一条新消息保留角色卡且不重带失败历史');

  events.controller.abort();
  backend = createStandaloneBackend(config, { toolRegistry: tools });
  events = follower(backend, id);
  const snapshot = await events.next('snapshot');
  assert.equal(snapshot.auditRecovery.id, disk.auditRecovery.id);
  responses.push(() => ok());
  await prompt(backend, id, 'AFTER-RESTART');
  await events.next('turn/end');
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /FAILED-INPUT|OLD-HISTORY/);
  check('重启后恢复标记持久化、旧上下文不复活');

  responses.push(() => new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'original', type: 'function', function: { name: 'send', arguments: '{}' } }] } }] }), { status: 200 }), audit);
  await prompt(backend, id, 'ACTION-THEN-FAIL');
  const actionEnd = await events.next('turn/end');
  assert.equal(actionEnd.reason.recovered, true);
  assert.equal(actions, 1);
  disk = read(sessionPath(config, id));
  assert.match(JSON.stringify(read(path.join(config.stateDir, 'standalone', disk.auditRecovery.archive))), /already sent/);
  responses.push(() => ok());
  await prompt(backend, id, 'NEXT-TOPIC');
  await events.next('turn/end');
  assert.equal(actions, 1);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /ACTION-THEN-FAIL|already sent/);
  check('工具已执行后失败：执行记录留档且不重放动作');
  events.controller.abort();

  const legacyConfig = cfg('legacy');
  const legacyFile = sessionPath(legacyConfig, 'legacy');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, JSON.stringify({ id: 'legacy', messages: [{ role: 'user', content: 'LEGACY-FAIL' }], summary: 'LEGACY-SUMMARY', auditBlocked: { at: new Date().toISOString(), lastError: { apiCode: 'data_inspection_failed' } } }));
  const legacy = createStandaloneBackend(legacyConfig, { toolRegistry: tools });
  const legacyEvents = follower(legacy, 'legacy');
  const legacySnapshot = await legacyEvents.next('snapshot');
  assert.equal(legacySnapshot.auditRecovery.legacy, true);
  assert.deepEqual(legacySnapshot.messages, []);
  responses.push(() => ok());
  await prompt(legacy, 'legacy', 'FRESH');
  await legacyEvents.next('turn/end');
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /LEGACY-FAIL|LEGACY-SUMMARY/);
  legacyEvents.controller.abort();
  check('旧版本永久暂停会话自动留档迁移并继续新消息');

  const failureConfig = cfg('archive-failure');
  const broken = createStandaloneBackend(failureConfig, { toolRegistry: tools });
  const brokenId = value(await broken.sessions.create({})).sessionId;
  const brokenEvents = follower(broken, brokenId);
  await brokenEvents.next('snapshot');
  fs.writeFileSync(path.join(failureConfig.stateDir, 'standalone', 'audit-recovery'), 'force ENOTDIR');
  responses.push(audit);
  await prompt(broken, brokenId, 'DO-NOT-LOSE');
  const brokenEnd = await brokenEvents.next('turn/end');
  assert.equal(brokenEnd.reason.recovered, false);
  assert.equal(brokenEnd.reason.blocked, true);
  assert.match(JSON.stringify(read(sessionPath(failureConfig, brokenId)).messages), /DO-NOT-LOSE/);
  brokenEvents.controller.abort();
  check('现场留档失败时保留上下文，不误报恢复成功');
  const beforeLocalRecovery = requests.length;
  assert.equal(broken.sessions.auditStatus({ sessionId: brokenId }).blocked, true);
  const archivePath = path.join(failureConfig.stateDir, 'standalone', 'audit-recovery');
  fs.renameSync(archivePath, `${archivePath}.blocked-file`);
  const recoveredStatus = broken.sessions.auditStatus({ sessionId: brokenId });
  assert.equal(recoveredStatus.blocked, false);
  assert.ok(recoveredStatus.recovery?.id);
  assert.equal(requests.length, beforeLocalRecovery);
  assert.deepEqual(read(sessionPath(failureConfig, brokenId)).messages, []);
  assert.match(JSON.stringify(read(path.join(failureConfig.stateDir, 'standalone', recoveredStatus.recovery.archive))), /DO-NOT-LOSE/);
  check('留档恢复后先在本地完成隔离，再允许桥接构造新请求，不调用模型重试');

  const st = {
    recentMessages: [{ seq: 10, time: 10 }, { sender: 'self', time: 20 }, { seq: 11, time: 30 }],
    unread: [{ seq: 10, time: 10 }, { seq: 11, time: 30 }],
    modelSeenSeqs: new Set([10]), auditLastSubmittedSeq: 10, lastReadThroughSeq: 9,
    activeTopics: ['old topic'], pendingThoughts: ['old thought'], memberImpressions: { owner: 'old' },
    pendingWakeReasons: [{ reason: 'at', seq: 10 }, { reason: 'at', seq: 11 }, { reason: 'replyCheck', seq: 11 }]
  };
  const plan = planAuditIsolation(st, { id: 'audit-1', at: 40 });
  assert.deepEqual(plan.patch.unread.map(m => m.seq), [11]);
  assert.deepEqual(plan.patch.recentMessages.map(m => m.seq), [11]);
  assert.deepEqual(plan.patch.pendingWakeReasons, [{ reason: 'at', seq: 11 }]);
  assert.equal(st.lastReadThroughSeq, 9);
  assert.equal('lastReadThroughSeq' in plan.patch, false);
  assert.equal(plan.archive.recentMessages.length, 2);
  assert.deepEqual(plan.patch.activeTopics, []);
  assert.deepEqual(plan.patch.memberImpressions, {});
  check('桥接保留未展示的并发新消息，旧记忆与旧定时唤醒隔离，不推进已读水位');
  Object.assign(st, plan.patch);
  st.unread.push({ seq: 12, time: 50 });
  assert.equal(planAuditIsolation(st, { id: 'audit-1', at: 40 }), null);
  check('相同恢复标记重复到达不清除后续新消息');

  const legacyPlan = planAuditIsolation({
    recentMessages: [{ seq: 1, time: 90 }, { seq: 2, time: 110 }],
    unread: [{ seq: 1, time: 90 }, { seq: 2, time: 110 }]
  }, { id: 'legacy-audit', at: 100, legacy: true });
  assert.equal(legacyPlan.cutoff, 1);
  assert.deepEqual(legacyPlan.patch.unread.map(m => m.seq), [2]);
  check('无投递水位的旧会话按原故障时间迁移，保留故障后的新消息');
  const toolPlan = planAuditIsolation({
    auditLastSubmittedSeq: 12, modelSeenSeqs: new Set(),
    recentMessages: [{ seq: 12, time: 1 }, { seq: 13, time: 2 }], unread: [{ seq: 13, time: 2 }]
  }, { id: 'tool-read', at: 3 });
  assert.equal(toolPlan.cutoff, 12);
  assert.deepEqual(toolPlan.patch.recentMessages.map(m => m.seq), [13]);
  check('已通过工具展示且移出未读的消息仍按持久化水位隔离');
  assert.equal(responses.length, 0);
  console.log(`Passed ${checks} audit recovery integration scenarios.`);
} finally {
  globalThis.fetch = originalFetch;
  // root 是本脚本 mkdtemp 创建的唯一临时目录。
  assert.ok(root.startsWith(path.join(os.tmpdir(), 'qq-audit-recovery-')));
  fs.rmSync(root, { recursive: true, force: true });
}
