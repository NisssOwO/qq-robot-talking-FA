// 单实例锁判定逻辑的单元测试（P4）。
//
// 被测对象是 src/bridge-lock.mjs 的纯函数：所有外部事实（端口是否被占、
// 进程出生时间、主机名）都由参数注入，所以不需要真的起进程、不需要真的探端口。
//
// 重点覆盖「PID 被复用」这条主线上每个分支，以及两个必须守住的不变量：
//   1. 出生时间对得上 = 一定是活锁，**不许**因为端口探测失败就判过期（否则双实例）；
//   2. 进程已死 = 一定过期，且不许再付出额外探测（netstat / PowerShell）的代价。
//
// 运行： node scripts/test-bridge-lock.mjs
import assert from 'node:assert/strict';
import { LOCK_BORN_TOLERANCE_MS, selfBornTime, processStartTime, parseLock, serializeLock, describeLock, judgeLock } from '../src/bridge-lock.mjs';

let passed = 0;
const failures = [];
function it(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✗ ${name}`);
    console.log(`    ${error?.message ?? error}`);
  }
}

/** 计数探针：既能断言返回的被用上，也能断言某分支**没有**去探测。 */
function probes({ port = false, born = null } = {}) {
  const calls = { port: 0, born: 0 };
  return {
    calls,
    portInUse: () => { calls.port += 1; return port; },
    startTimeOf: () => { calls.born += 1; return born; },
    host: 'TESTBOX'
  };
}

const LOCKED_AT = Date.parse('2026-11-19T14:00:00.000Z');

function v2Lock(extra = {}) {
  return { kind: 'v2', pid: 4242, born: LOCKED_AT, host: 'TESTBOX', startedAt: '2026-11-19T22:00:00.000+08:00', alive: true, ...extra };
}

console.log('\nP4 · 单实例锁判定\n');

console.log('格式解析');
it('裸 PID 识别为 legacy，升级不需要手删锁', () => {
  assert.deepEqual(parseLock('4242'), { kind: 'legacy', pid: 4242 });
});
it('JSON 锁识别为 v2 并保留四个字段', () => {
  const lock = parseLock(serializeLock({ pid: 9, born: LOCKED_AT, host: 'BOX', startedAt: 'x' }));
  assert.equal(lock.kind, 'v2');
  assert.equal(lock.pid, 9);
  assert.equal(lock.born, LOCKED_AT);
  assert.equal(lock.host, 'BOX');
});
it('空内容 / 乱码 / JSON 数组都判 invalid 或 empty，而不是崩溃', () => {
  assert.equal(parseLock('').kind, 'empty');
  assert.equal(parseLock('   ').kind, 'empty');
  assert.equal(parseLock('{not json').kind, 'invalid');
  assert.equal(parseLock('[1,2]').kind, 'invalid');
});
it('serializeLock → parseLock 无损往返', () => {
  const body = { pid: 1234, born: 1763550000000, host: 'MY-PC', startedAt: '2026-11-19T22:00:00.000Z' };
  assert.deepEqual(parseLock(serializeLock(body)), { kind: 'v2', ...body });
});
it('selfBornTime 由 uptime 反推', () => {
  assert.equal(selfBornTime(1_000_000, 120), 880_000);
});
it('describeLock 对旧格式给出可读提示', () => {
  assert.match(describeLock({ kind: 'legacy', pid: 7 }), /PID 7.*旧格式/);
  assert.match(describeLock(v2Lock()), /PID 4242/);
});

console.log('\n真实进程（端到端，不做注入）');
it('本进程的 selfBornTime 与系统 StartTime 落在容差内', () => {
  // 这条是整个方案的地基：写入端用 uptime 反推，读取端用系统 StartTime，
  // 两者一旦系统性偏差超过容差，正常重启也会被误判成「PID 被复用」。
  const byUptime = selfBornTime();
  const bySystem = processStartTime(process.pid);
  if (bySystem == null) {
    console.log('    （本平台拿不到进程出生时间，跳过）');
    return;
  }
  const diff = Math.abs(bySystem - byUptime);
  assert.ok(diff <= LOCK_BORN_TOLERANCE_MS, `差值 ${diff}ms 超出容差 ${LOCK_BORN_TOLERANCE_MS}ms`);
});
it('查询不存在的 PID 返回 null，不抛异常', () => {
  assert.equal(processStartTime(0x7ffffffe), null);
});

console.log('\n接管（stale: true）');
it('锁文件消失 → 过期', () => {
  assert.equal(judgeLock({ kind: 'none' }).stale, true);
});
it('空锁 / 乱码锁 → 过期（旧版本遗留）', () => {
  assert.equal(judgeLock({ kind: 'empty' }).stale, true);
  assert.equal(judgeLock({ kind: 'invalid' }).stale, true);
});
it('PID 不合法 → 过期', () => {
  assert.equal(judgeLock({ kind: 'v2', pid: 0, born: LOCKED_AT }).stale, true);
  assert.equal(judgeLock({ kind: 'legacy', pid: -3 }).stale, true);
});
it('PID 已不存在 → 过期，且不再探测端口/出生时间', () => {
  const p = probes({ port: true, born: LOCKED_AT });
  const verdict = judgeLock(v2Lock({ alive: false }), p);
  assert.equal(verdict.stale, true);
  assert.match(verdict.note, /已不存在/);
  assert.equal(p.calls.born, 0);
  assert.equal(p.calls.port, 0);
});
it('PID 被复用（出生时间不符）且端口空闲 → 过期接管', () => {
  const p = probes({ port: false, born: LOCKED_AT + 60_000 });
  const verdict = judgeLock(v2Lock(), p);
  assert.equal(verdict.stale, true);
  assert.match(verdict.note, /复用/);
});
it('拿不到出生时间且端口空闲 → 过期（旧格式/EPERM 兜底）', () => {
  const p = probes({ port: false, born: null });
  assert.equal(judgeLock(v2Lock(), p).stale, true);
  const legacy = probes({ port: false, born: null });
  assert.equal(judgeLock({ kind: 'legacy', pid: 4242, alive: true }, legacy).stale, true);
});
it('旧格式锁 + 进程存活 + 端口空闲 → 过期（保持原有升级行为）', () => {
  const p = probes({ port: false });
  const verdict = judgeLock({ kind: 'legacy', pid: 4242, alive: true }, p);
  assert.equal(verdict.stale, true);
  assert.match(verdict.note, /旧格式|无法确认/);
});

console.log('\n拒绝接管（stale: false）');
it('出生时间对得上 → 活锁，端口空闲也不放手', () => {
  // 这条是不变量 1：控制台端口可能因为配置改动/探测失败而空闲，
  // 但进程出生时间一致就说明那确实是桥接，放手就是双实例。
  const p = probes({ port: false, born: LOCKED_AT + 800 });
  const verdict = judgeLock(v2Lock(), p);
  assert.equal(verdict.stale, false);
  assert.match(verdict.note, /对得上/);
  assert.equal(p.calls.port, 0, '出生时间能确认时不该再花一次 netstat');
});
it('出生时间容差内（±3s）仍算同一个进程', () => {
  const near = probes({ port: false, born: LOCKED_AT + LOCK_BORN_TOLERANCE_MS - 100 });
  assert.equal(judgeLock(v2Lock(), near).stale, false);
});
it('出生时间超出容差（>3s）→ 认定 PID 复用，走端口判定', () => {
  const far = probes({ port: false, born: LOCKED_AT + LOCK_BORN_TOLERANCE_MS + 100 });
  assert.equal(judgeLock(v2Lock(), far).stale, true);
  const farBusy = probes({ port: true, born: LOCKED_AT + LOCK_BORN_TOLERANCE_MS + 100 });
  assert.equal(judgeLock(v2Lock(), farBusy).stale, false);
});
it('PID 被复用但端口仍被占用 → 不接管', () => {
  const p = probes({ port: true, born: LOCKED_AT + 90_000 });
  const verdict = judgeLock(v2Lock(), p);
  assert.equal(verdict.stale, false);
  assert.match(verdict.note, /端口仍被占用/);
});
it('拿不到出生时间但端口被占 → 不接管', () => {
  const p = probes({ port: true, born: null });
  assert.equal(judgeLock(v2Lock(), p).stale, false);
});
it('锁来自另一台机器 → 不接管（state 目录被共享时绝不删锁）', () => {
  const p = probes({ port: false, born: LOCKED_AT });
  const verdict = judgeLock(v2Lock({ host: 'OTHER-PC' }), p);
  assert.equal(verdict.stale, false);
  assert.match(verdict.note, /另一台机器/);
  assert.equal(p.calls.born, 0);
});
it('EPERM（无法证伪存活）交给出生时间继续判，不被当成已死', () => {
  const p = probes({ port: false, born: LOCKED_AT });
  assert.equal(judgeLock(v2Lock({ alive: true }), p).stale, false);
});

console.log('');
if (failures.length) {
  console.error(`P4 单实例锁：${passed} 项通过，${failures.length} 项失败`);
  for (const f of failures) console.error(`- ${f.name}\n  ${f.error?.stack ?? f.error}`);
  process.exit(1);
}
console.log(`P4 单实例锁：全部 ${passed} 项通过`);
