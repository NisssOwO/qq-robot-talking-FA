import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStandaloneBackend } from '../src/backend/standalone.mjs';
import { planAuditIsolation, classifyDelivery } from '../src/audit-recovery-v2.js';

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
  responses.push(audit, audit);
  const before = requests.length;
  await prompt(backend, id, 'FAILED-INPUT');
  const end = await events.next('turn/end');
  assert.equal(end.reason.audit, true);
  assert.equal(end.reason.recovered, true);
  assert.equal(end.reason.blocked, false);
  assert.equal(end.reason.notify, false);
  // 第一次被拒先缩一次粒度（只发 system + 最新一条），再被拒才隔离。
  assert.equal(requests.length, before + 2);
  assert.equal(requests.at(-1).messages.length, 2);
  let disk = read(sessionPath(config, id));
  assert.deepEqual(disk.messages, []);
  assert.equal(disk.summary, '');
  assert.equal(disk.auditBlocked, null);
  const archived = read(path.join(config.stateDir, 'standalone', disk.auditRecovery.archive));
  assert.match(JSON.stringify(archived), /FAILED-INPUT/);
  assert.match(JSON.stringify(archived), /OLD-HISTORY/);
  check('审核先降粒度重试一次，再被拒才留档清空历史与摘要，解除暂停');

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

  const beforeAction = requests.length;
  responses.push(() => new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'original', type: 'function', function: { name: 'send', arguments: '{}' } }] } }] }), { status: 200 }), audit);
  await prompt(backend, id, 'ACTION-THEN-FAIL');
  const actionEnd = await events.next('turn/end');
  assert.equal(actionEnd.reason.recovered, true);
  assert.equal(actions, 1);
  // 已经执行过工具的回合不再缩粒度：多出来的一次是正常第二步请求，
  // 不是「只剩 system + 最新一条」的最小请求。
  assert.equal(requests.length, beforeAction + 2);
  assert.ok(requests.at(-1).messages.length > 2, '工具后失败不应缩成最小请求');
  disk = read(sessionPath(config, id));
  assert.match(JSON.stringify(read(path.join(config.stateDir, 'standalone', disk.auditRecovery.archive))), /already sent/);
  responses.push(() => ok());
  await prompt(backend, id, 'NEXT-TOPIC');
  await events.next('turn/end');
  assert.equal(actions, 1);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /ACTION-THEN-FAIL|already sent/);
  check('工具已执行后失败：不缩粒度、执行记录留档且不重放动作');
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
  responses.push(audit, audit);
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

  // ── P1 交付判定 ────────────────────────────────────────────────────────────
  const deliveryConfig = cfg('delivery');
  const deliveryBackend = createStandaloneBackend(deliveryConfig, { toolRegistry: tools });
  const deliveryId = value(await deliveryBackend.sessions.create({})).sessionId;
  const deliveryEvents = follower(deliveryBackend, deliveryId);
  await deliveryEvents.next('snapshot');
  responses.push(() => ok('今天也就这样吧，我先去睡了。'));
  await prompt(deliveryBackend, deliveryId, 'SAY-SOMETHING');
  const deliveryDone = await deliveryEvents.next('turn/end');
  assert.equal(deliveryDone.reason.delivery.outcome, 'delivered');
  assert.equal(deliveryDone.reason.delivery.ok, true);
  responses.push(() => ok('先说这么多吧，剩下的明天补。抱歉，我不能接着往下写了。'));
  await prompt(deliveryBackend, deliveryId, 'ASK-MORE');
  const deliveryRefused = await deliveryEvents.next('turn/end');
  assert.equal(deliveryRefused.reason.delivery.outcome, 'partial_refused');
  assert.equal(deliveryRefused.reason.delivery.ok, false);
  assert.match(deliveryRefused.reason.delivery.tailCue, /抱歉/);
  deliveryEvents.controller.abort();
  check('正常回合带 delivered；结尾把话收回来的假成功标成 partial_refused');

  assert.equal(classifyDelivery({ text: '', toolCalls: 0 }).outcome, 'empty_after_retry');
  assert.equal(classifyDelivery({ text: '', toolCalls: 2 }).outcome, 'delivered');
  assert.equal(classifyDelivery({ text: 'ごめん、それはちょっと無理かも。また明日ね。' }).outcome, 'delivered');
  assert.equal(classifyDelivery({ text: '作为AI我没有偏好，但今天想吃拉面，就这样定了。' }).outcome, 'delivered');
  const offCue = classifyDelivery({ text: '作为AI我不能有偏好，不过拉面还是想吃的。' });
  assert.equal(offCue.outcome, 'delivered');
  assert.ok(offCue.offCue, '出戏信号应该被记录');
  assert.equal(classifyDelivery({ text: '先说这些，剩下的我回头再补。不过这一部分我就不展开了。' }).outcome, 'partial_refused');
  check('三分类：剧情拒绝与顺口提及不算半拒，只在结尾收回时才算');

  // ── P3 降粒度重试 ──────────────────────────────────────────────────────────
  const shrinkConfig = cfg('shrink');
  const shrinkBackend = createStandaloneBackend(shrinkConfig, { toolRegistry: tools });
  const shrinkId = value(await shrinkBackend.sessions.create({})).sessionId;
  const shrinkEvents = follower(shrinkBackend, shrinkId);
  await shrinkEvents.next('snapshot');
  responses.push(() => ok('先热身一下，聊两句。'));
  await prompt(shrinkBackend, shrinkId, 'WARMUP-WITH-HISTORY');
  await shrinkEvents.next('turn/end');
  responses.push(() => ok('嗯，还在。'));
  await prompt(shrinkBackend, shrinkId, 'WARMUP-SECOND');
  await shrinkEvents.next('turn/end');
  const beforeShrink = requests.length;
  assert.ok(requests.at(-1).messages.length > 2, '重试前应当带着历史');
  responses.push(audit, () => ok('只说这一条：我在。'));
  await prompt(shrinkBackend, shrinkId, 'SHRINK-ME');
  const shrinkEnd = await shrinkEvents.next('turn/end');
  assert.equal(shrinkEnd.reason.kind, 'completed');
  assert.equal(shrinkEnd.reason.audit, undefined);
  assert.equal(requests.length, beforeShrink + 2);
  const shrunk = requests.at(-1).messages;
  assert.equal(shrunk.length, 2);
  assert.equal(shrunk[0].role, 'system');
  assert.match(shrunk[0].content, /ROLE-KEEP/);
  assert.equal(shrunk[1].role, 'user');
  assert.match(shrunk[1].content, /SHRINK-ME/);
  assert.doesNotMatch(JSON.stringify(shrunk), /WARMUP-WITH-HISTORY/);
  check('审核被拒后降粒度重试只发 system + 最新一条，成功后不进入隔离');

  responses.push(audit, audit);
  await prompt(shrinkBackend, shrinkId, 'STILL-BAD');
  const stillEnd = await shrinkEvents.next('turn/end');
  assert.equal(stillEnd.reason.kind, 'failed');
  assert.equal(stillEnd.reason.audit, true);
  assert.equal(stillEnd.reason.recovered, true);
  check('降粒度重试仍被拒才进入留档隔离');
  shrinkEvents.controller.abort();

  assert.equal(responses.length, 0);
  console.log(`Passed ${checks} audit recovery integration scenarios.`);
} finally {
  globalThis.fetch = originalFetch;
  // root 是本脚本 mkdtemp 创建的唯一临时目录。
  assert.ok(root.startsWith(path.join(os.tmpdir(), 'qq-audit-recovery-')));
  fs.rmSync(root, { recursive: true, force: true });
}
