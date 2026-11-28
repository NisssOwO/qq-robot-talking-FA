// P7 · 插话与队列顺序。
//
// 两件事要证明：
//   1. 合并补发时「同优先级取最早」而不是最新 —— 用户连说两句，先说的才是主句。
//   2. 每一次暂存 / 升级 / 补发 / 跳过都留一条可见记录（面板 /api/live 的 wakeLedger），
//      不再只写日志。
//
// 桥接不启动：replayPendingWakeReasonsV2 从源码里抽出来跑桩（同 work/test-wake-replay-order.mjs
// 的做法），其余用静态断言挡住「改了函数忘了接线」。
//
// 跑：node scripts/test-wake-queue.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`  ✗ ${name}`);
    console.log(`    ${String(error?.message ?? error).split('\n').join('\n    ')}`);
  }
}

const SRC = readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
const UI = readFileSync(new URL('../app/ui.html', import.meta.url), 'utf8');

// ── 从源码里切出 replayPendingWakeReasonsV2 的函数体 ──────────────────────────
function sliceFunction(name, nextName) {
  const start = SRC.indexOf(`function ${name}(`);
  assert.ok(start > 0, `找不到 ${name}`);
  const next = SRC.indexOf(`function ${nextName}(`, start);
  assert.ok(next > start, `找不到 ${nextName}`);
  let depth = 0;
  let end = start;
  for (let i = SRC.indexOf('{', start); i < SRC.length; i += 1) {
    if (SRC[i] === '{') depth += 1;
    else if (SRC[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  return SRC.slice(start, end);
}

const REPLAY_BODY = sliceFunction('replayPendingWakeReasonsV2', 'setupSleepTimerV2');

// 和 src/bridge.js 里那张表保持一致（这份是测试用的副本，改表时两边一起改）。
const WAKE_PRIORITY = {
  private: 100, atMention: 90, question: 80, speaker: 75, nameMention: 70,
  keyword: 60, anyMessage: 50, replyCheck: 40, timeout: 30, proactiveCheck: 20,
};
const TIMER_REASONS = new Set(['timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin']);

/** 跑一次真实函数，返回它做了什么。 */
function runReplay({ pendingReasons, state }) {
  const logs = [];
  const ledger = [];
  const called = { wake: [], replyCheck: 0, sleep: 0 };
  const st = { unread: [], ...state };
  st.pendingWakeReasons = pendingReasons;
  const holder = {
    log: (m) => logs.push(String(m)),
    scheduleWakeV2: (_k, r) => called.wake.push(r),
    scheduleReplyCheckV2: () => { called.replyCheck += 1; },
    setupSleepTimerV2: () => { called.sleep += 1; },
    getSocialV2State: () => st,
    isTimerWakeReason: (r) => TIMER_REASONS.has(String(r ?? '').split(':')[0]),
    wakePriorityV2: (r) => WAKE_PRIORITY[String(r ?? '').split(':')[0]] ?? 0,
    noteWakeEvent: (key, kind, detail) => ledger.push({ key, kind, ...(detail || {}) }),
  };
  const fn = new Function('holder', `
    const { log, scheduleWakeV2, scheduleReplyCheckV2, setupSleepTimerV2, getSocialV2State, isTimerWakeReason, wakePriorityV2, noteWakeEvent } = holder;
    ${REPLAY_BODY}
    return replayPendingWakeReasonsV2('private:1');
  `);
  const ret = fn(holder);
  return { ret, logs, ledger, called, st };
}

console.log('合并补发：同优先级取最早');
ok('两条 question 都在，取 seq 小的那条当代表', () => {
  const r = runReplay({
    pendingReasons: [
      { reason: 'question', seq: 42 },
      { reason: 'question', seq: 45 },
    ],
    state: { unread: [{ seq: 42 }, { seq: 45 }] },
  });
  assert.equal(r.called.wake.length, 1, '合并成一次补发');
  assert.equal(r.ret.action, 'replayed');
  assert.equal(r.ret.merged, 2);
  // 关键：代表是 42（先说的那句），不是 45
  assert.match(r.logs.join('\n'), /question@seq42/);
  assert.equal(r.ledger.find((e) => e.kind === 'replay').seq, 42);
});
ok('seq 顺序颠倒着入队时，仍然取最早的那条', () => {
  const r = runReplay({
    pendingReasons: [
      { reason: 'question', seq: 51 },
      { reason: 'question', seq: 48 },
    ],
    state: { unread: [{ seq: 48 }, { seq: 51 }] },
  });
  assert.equal(r.ledger.find((e) => e.kind === 'replay').seq, 48);
  assert.equal(r.ledger.find((e) => e.kind === 'replay').oldestSeq, 48);
});
ok('多条合并时记下最早 seq，便于和未读对齐', () => {
  const r = runReplay({
    pendingReasons: [
      { reason: 'anyMessage', seq: 60 },
      { reason: 'anyMessage', seq: 63 },
      { reason: 'anyMessage', seq: 66 },
    ],
    state: { unread: [{ seq: 60 }] },
  });
  const e = r.ledger.find((x) => x.kind === 'replay');
  assert.equal(e.merged, 3);
  assert.equal(e.oldestSeq, 60);
});

console.log('合并补发：跨优先级');
ok('高优先级的更晚也仍然代表（被 @ 比普通新消息要紧）', () => {
  const r = runReplay({
    pendingReasons: [
      { reason: 'anyMessage', seq: 30 },
      { reason: 'atMention', seq: 33 },
    ],
    state: { unread: [{ seq: 30 }, { seq: 33 }] },
  });
  assert.equal(r.called.wake.join(','), 'atMention');
  assert.equal(r.ledger.find((e) => e.kind === 'replay').seq, 33);
  // oldestSeq 仍是 30：判断「还要不要补发」用的是最早那条，保守且正确
  assert.equal(r.ledger.find((e) => e.kind === 'replay').oldestSeq, 30);
});
ok('private 优先级最高，压过 question', () => {
  const r = runReplay({
    pendingReasons: [
      { reason: 'question', seq: 10 },
      { reason: 'private', seq: 12 },
    ],
    state: { unread: [{ seq: 10 }] },
  });
  assert.equal(r.called.wake.join(','), 'private');
});

console.log('未读已被读完时跳过补发，但要留痕');
ok('unread 里没有 >= 最早 seq 的消息 → skipped', () => {
  const r = runReplay({
    pendingReasons: [
      { reason: 'question', seq: 5 },
      { reason: 'question', seq: 7 },
    ],
    state: { unread: [] },
  });
  assert.equal(r.ret.action, 'skipped');
  assert.equal(r.called.wake.length, 0, '不该再开一个回合');
  const e = r.ledger.find((x) => x.kind === 'skip');
  assert.ok(e, '跳过也要留一条可见记录');
  assert.equal(e.merged, 2);
});
ok('unread 里还有那条最早的 → 照常补发', () => {
  const r = runReplay({
    pendingReasons: [{ reason: 'question', seq: 9 }],
    state: { unread: [{ seq: 12 }] }, // 12 >= 9
  });
  assert.equal(r.ret.action, 'replayed');
  assert.equal(r.ledger.filter((x) => x.kind === 'replay').length, 1);
});

console.log('定时器类');
ok('timer 补排记一条，把补了哪几种写下来', () => {
  const r = runReplay({
    pendingReasons: [
      { reason: 'timeout', seq: 0 },
      { reason: 'replyCheck', seq: 0 },
      { reason: 'timeout', seq: 0 },
    ],
    state: {},
  });
  const e = r.ledger.find((x) => x.kind === 'timer');
  assert.ok(e);
  assert.deepEqual(e.reasons.sort(), ['replyCheck', 'timeout'], '同一类只补一次');
  assert.equal(r.called.sleep, 1);
  assert.equal(r.called.replyCheck, 1);
});
ok('只有定时器时也记一条', () => {
  const r = runReplay({ pendingReasons: [{ reason: 'proactiveCheck', seq: 0 }], state: {} });
  assert.ok(r.ledger.find((x) => x.kind === 'timer'));
  assert.equal(r.ret.action, 'timer');
});

console.log('接线（防止改了函数忘了接）');
ok('ledger 是内存环形队列，不写 state', () => {
  assert.match(SRC, /const WAKE_LEDGER_MAX = 60;/);
  assert.match(SRC, /const wakeLedger = \[\];/);
  assert.match(SRC, /function noteWakeEvent\(key, kind, detail = \{\}\)/);
  assert.match(SRC, /if \(wakeLedger\.length > WAKE_LEDGER_MAX\) wakeLedger\.splice\(/);
  // 不该出现 saveState 里带 wakeLedger 的写法（那等于把瞬时事实存成历史）
  assert.ok(!/wakeLedger\s*[:,]\s*[^;]{0,40}saveState/.test(SRC));
});
ok('四个事件点都接上了 noteWakeEvent', () => {
  assert.match(SRC, /noteWakeEvent\(key, 'stash', \{ reason, seq, busy, queued: st\.pendingWakeReasons\.length \}\)/);
  assert.match(SRC, /noteWakeEvent\(key, 'upgrade', \{ from: cur, to: reason \}\)/);
  assert.match(SRC, /noteWakeEvent\(key, 'replay', \{ reason: best\.reason, seq: Number\(best\.seq\) \|\| 0, merged: msgItems\.length, oldestSeq \}\)/);
  assert.match(SRC, /noteWakeEvent\(key, 'skip', \{ reason: best\.reason, merged: msgItems\.length, oldestSeq \}\)/);
  assert.match(SRC, /noteWakeEvent\(key, 'timer', \{ reasons: Array\.from\(seenTimer\) \}\)/);
});
ok('每一处暂存都紧跟一条可见记录（去重命中时不刷屏）', () => {
  const pushes = [...SRC.matchAll(/st\.pendingWakeReasons\.push\(/g)].map((m) => m.index);
  assert.ok(pushes.length >= 2, `push 处数=${pushes.length}`);
  pushes.forEach((iPush, n) => {
    const after = SRC.slice(iPush, iPush + 400);
    assert.ok(
      after.includes("noteWakeEvent(key, 'stash'"),
      `第 ${n + 1} 处 push 之后 400 字符内没有 noteWakeEvent：${after.slice(0, 120)}`
    );
    // 只在「真的入队了」的分支里写：note 必须出现在 push 之后而不是之前
    assert.ok(after.indexOf('push(') < after.indexOf("noteWakeEvent(key, 'stash'"), `第 ${n + 1} 处顺序反了`);
  });
});
ok('/api/live 下发最近 30 条', () => {
  assert.match(SRC, /wakeLedger: wakeLedger\.slice\(-30\)/);
});
ok('面板有渲染函数并接进 loadLive', () => {
  assert.match(UI, /id="live-ledger"/);
  assert.match(UI, /function renderWakeLedger\(rows\)/);
  assert.match(UI, /renderWakeLedger\(d && d\.ok !== false \? d\.wakeLedger : \[\]\);/);
  assert.match(UI, /function wakeReasonLabel\(reason\)/);
});
ok('面板把五类事件都翻成人话', () => {
  for (const kind of ['stash', 'upgrade', 'replay', 'skip', 'timer']) {
    assert.ok(UI.includes(`e.kind === '${kind}'`), `缺 ${kind} 的文案`);
  }
});

console.log('');
console.log(`${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
