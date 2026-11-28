// 单实例锁的判定逻辑，独立成模块是为了能测。
//
// 背景：锁文件旧格式是裸 PID，Windows 会回收 PID，`process.kill(pid,0)` 成功
// 只证明「有进程占着这个号」，不能证明那就是桥接。误判的代价是双实例抢消息。
// 新格式存 `{pid, born, host, startedAt}`，`born` 是进程出生时间：
// 一致才说明锁里记的就是那个桥接，不一致说明 PID 被复用了。
//
// 这里只做判断，不碰文件系统：所有外部事实（端口是否被占、进程出生时间、主机名）
// 都由调用方以函数/值注入，测试里可以自由构造。
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

/** 出生时间容忍度：uptime 反推与系统 StartTime 之间有几百毫秒的正常偏差。 */
export const LOCK_BORN_TOLERANCE_MS = 3000;

/** 本进程的出生时间（epoch ms）。uptime 是浮点秒，误差在容忍度之内。 */
export function selfBornTime(now = Date.now(), uptimeSec = process.uptime()) {
  return now - Math.round(uptimeSec * 1000);
}

/**
 * 查某个 PID 的出生时间，拿不到返回 null。
 *
 * Windows 走 PowerShell 的 `StartTime`：输出是 .NET 的 "o" 格式（7 位小数，
 * 例如 2026-11-19T14:41:06.7724478Z），Date.parse 能直接吃（已实测）。
 * 别自作聪明去截断小数位 —— 截断后丢掉 Z 会被当成本地时间，差出一个时区。
 * Linux 读 /proc/<pid>/stat 的 starttime 再配 /proc/stat 的 btime 换算。
 * 其它平台（含 macOS）返回 null，调用方退回端口判定。
 */
export function processStartTime(pid) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
        { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      const first = String(out).trim().split(/\r?\n/)[0].trim();
      const t = Date.parse(first);
      return Number.isFinite(t) ? t : null;
    }
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm 字段可能含空格和括号，从最后一个 ')' 之后开始切才是稳定的字段序。
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const startTicks = Number(fields[19]); // 第 22 字段 starttime，减去前三个字段的偏移
    const btime = Number((fs.readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)/m) ?? [])[1]);
    if (!Number.isFinite(startTicks) || !Number.isFinite(btime)) return null;
    return (btime + startTicks / 100) * 1000; // CONFIG_HZ 通常是 100，误差远小于容忍度
  } catch {
    return null;
  }
}

/** 锁文件内容 → 结构化。`kind` 是 none / empty / legacy / v2 / invalid / unreadable。 */
export function parseLock(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { kind: 'empty' };
  if (/^\d+$/.test(text)) return { kind: 'legacy', pid: Number(text) };
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { kind: 'invalid' };
    return {
      kind: 'v2',
      pid: Number(data.pid) || 0,
      born: Number(data.born) || 0,
      host: String(data.host || ''),
      startedAt: String(data.startedAt || '')
    };
  } catch {
    return { kind: 'invalid' };
  }
}

export function serializeLock({ pid, born, host, startedAt }) {
  return JSON.stringify({ pid, born, host, startedAt });
}

export function describeLock(lock) {
  if (lock?.kind === 'v2') {
    const when = lock.startedAt || (lock.born > 0 ? new Date(lock.born).toISOString() : '未知时间');
    return `PID ${lock.pid}，生于 ${when}${lock.host ? `，主机 ${lock.host}` : ''}`;
  }
  if (lock?.kind === 'legacy') return `PID ${lock.pid}（旧格式锁文件）`;
  return '锁文件无有效内容';
}

/**
 * 判断锁是否过期。只有 `stale: true` 才允许删除并接管；
 * 其余一律当「已有实例」——宁可让用户手动删锁，也不冒双实例的风险。
 *
 * @param lock  parseLock() 的返回值
 * @param deps  { portInUse(): boolean, startTimeOf(pid): number|null, host: string }
 *              startTimeOf 返回 null 表示「拿不到」（旧格式 / EPERM / 平台不支持）
 */
export function judgeLock(lock, deps = {}) {
  const portInUse = typeof deps.portInUse === 'function' ? deps.portInUse : () => true;
  const startTimeOf = typeof deps.startTimeOf === 'function' ? deps.startTimeOf : () => null;
  const host = String(deps.host || '');
  // 进程是否存活由调用方用 process.kill(pid,0) 探好，通过 lock.alive 传进来；
  // 未传时按「活着」处理，逼调用方显式表达，避免默认值悄悄改判定。
  const alive = lock?.alive !== false;

  if (!lock || lock.kind === 'none') return { stale: true, note: '锁文件已消失' };
  if (lock.kind === 'empty' || lock.kind === 'invalid') return { stale: true, note: '锁文件为空或格式无法识别（旧版本遗留）' };

  const pid = Number(lock.pid);
  if (!Number.isInteger(pid) || pid <= 0) return { stale: true, note: '锁文件里的 PID 不合法' };
  if (!alive) return { stale: true, note: `锁里的 PID ${pid} 已不存在` };

  // 跨机共享 state 目录：锁是另一台机器写的，绝不能删。
  if (lock.kind === 'v2' && lock.host && host && lock.host !== host) {
    return { stale: false, note: `锁文件由另一台机器写入（${lock.host}），当前是 ${host}；请确认 state 目录没被共享` };
  }

  if (lock.kind === 'v2' && Number(lock.born) > 0) {
    const startAt = startTimeOf(pid);
    if (Number.isFinite(startAt)) {
      if (Math.abs(startAt - Number(lock.born)) <= LOCK_BORN_TOLERANCE_MS) {
        return { stale: false, note: 'PID 与出生时间都对得上，确认是本机正在运行的桥接' };
      }
      // 出生时间不符 = 原进程已死、PID 被回收给别人。是否接管取决于端口。
      return portInUse()
        ? { stale: false, note: `PID ${pid} 已被复用，但控制台端口仍被占用，按已有实例处理` }
        : { stale: true, note: `PID ${pid} 已被其它进程复用（出生时间不符），且控制台端口空闲` };
    }
  }

  // 拿不到出生时间（旧格式 / EPERM / 平台不支持）：退回端口判定。
  return portInUse()
    ? { stale: false, note: `无法确认 PID ${pid} 的出生时间，但控制台端口被占用` }
    : { stale: true, note: `无法确认 PID ${pid} 的出生时间（旧格式或权限不足），且控制台端口空闲` };
}
