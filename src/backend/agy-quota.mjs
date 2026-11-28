// [qqbot-patch:p10-agy-acp] begin
// Antigravity 额度：官方只有 `agy -p "/usage"` 和 `agy -p "/credits"` 两个出口
// （本地文件不记 quota/credit，token 计数是未公开二进制格式）。
//
// 实测输出（2026-11-28，Google AI Pro）：
//   Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-04T03:15:40Z
//   Gemini Models\tFive Hour Limit Remaining\t97%\t2026-11-28T04:01:48Z
//   Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z
//   Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z
//   ---
//   Remaining credits\t0
//   Upgrade\thttps://antigravity.google/g1-upgrade
//
// 注意 "Claude and GPT models" 在没被用过时重置时间是 1970-01-01（零值），
// 不能当成「已过期要重算」，它只说明这组窗口还没开始计。

/** 低于这个百分比就降级：5 小时窗口烧得快（实测 11 次短调用掉 3%），留足缓冲。 */
export const DEFAULT_QUOTA_THRESHOLDS = {
  fiveHour: 20,
  weekly: 10
};

const ZERO_RESET = '1970-01-01T00:00:00Z';

/**
 * 解析 `/usage` 的表格输出。
 * @param {string} text
 * @returns {{groups: Record<string, {weekly?: object, fiveHour?: object}>, raw: string[]}}
 */
export function parseUsageOutput(text) {
  const groups = {};
  const raw = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cells = trimmed.split('\t').map((c) => c.trim());
    if (cells.length < 3) continue;
    const [groupName, windowName, pctRaw] = cells;
    const resetsAt = cells[3] ?? '';
    const m = pctRaw.match(/(-?\d+(?:\.\d+)?)\s*%/);
    if (!m) continue;
    raw.push(trimmed);
    const bucket = (groups[groupName] ??= {});
    const entry = {
      group: groupName,
      window: windowName,
      remaining: Number(m[1]),
      resetsAt: resetsAt && resetsAt !== ZERO_RESET ? resetsAt : '',
      unopened: !resetsAt || resetsAt === ZERO_RESET
    };
    if (/five\s*hour/i.test(windowName)) bucket.fiveHour = entry;
    else if (/week/i.test(windowName)) bucket.weekly = entry;
    else bucket[windowName] = entry;
  }
  return { groups, raw };
}

/** 解析 `/credits` 输出。 */
export function parseCreditsOutput(text) {
  const out = { remaining: null, upgradeUri: '', raw: [] };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    out.raw.push(trimmed);
    const m = trimmed.match(/Remaining credits\s*\t?\s*(-?\d+(?:\.\d+)?)/i);
    if (m) out.remaining = Number(m[1]);
    const u = trimmed.match(/https?:\/\/\S+/);
    if (u && !out.upgradeUri) out.upgradeUri = u[0];
  }
  return out;
}

/** Gemini 那一组（机器人只用 Gemini 模型）。 */
export function geminiQuota(parsed) {
  const key = Object.keys(parsed?.groups ?? {}).find((k) => /gemini/i.test(k));
  return key ? parsed.groups[key] : null;
}

/**
 * 判定是否该降级。
 * @param {{parsed: object, credits?: object, now?: number, thresholds?: object}} input
 * @returns {{ok: boolean, level: 'ok'|'warn'|'exhausted', reason: string,
 *   fiveHour: number|null, weekly: number|null, resetFiveHour: string, resetWeekly: string}}
 */
export function evaluateQuota({ parsed, credits, now = Date.now(), thresholds = DEFAULT_QUOTA_THRESHOLDS } = {}) {
  const g = geminiQuota(parsed);
  const five = g?.fiveHour?.remaining ?? null;
  const week = g?.weekly?.remaining ?? null;
  const resetFive = g?.fiveHour?.resetsAt ?? '';
  const resetWeek = g?.weekly?.resetsAt ?? '';
  const limit = { ...DEFAULT_QUOTA_THRESHOLDS, ...(thresholds ?? {}) };

  if (five === null && week === null) {
    return {
      ok: true,
      level: 'warn',
      reason: '额度未取到（/usage 输出无法解析），先按可用处理',
      fiveHour: five,
      weekly: week,
      resetFiveHour: resetFive,
      resetWeekly: resetWeek
    };
  }

  const worstFive = five !== null && five <= 0;
  const worstWeek = week !== null && week <= 0;
  if (worstFive || worstWeek) {
    return {
      ok: false,
      level: 'exhausted',
      reason: worstFive ? '5 小时额度已用尽' : '本周额度已用尽',
      fiveHour: five,
      weekly: week,
      resetFiveHour: resetFive,
      resetWeekly: resetWeek
    };
  }

  if (five !== null && five < limit.fiveHour) {
    return {
      ok: false,
      level: 'exhausted',
      reason: `5 小时额度只剩 ${five}%（阈值 ${limit.fiveHour}%）`,
      fiveHour: five,
      weekly: week,
      resetFiveHour: resetFive,
      resetWeekly: resetWeek
    };
  }

  if (week !== null && week < limit.weekly) {
    return {
      ok: false,
      level: 'exhausted',
      reason: `本周额度只剩 ${week}%（阈值 ${limit.weekly}%）`,
      fiveHour: five,
      weekly: week,
      resetFiveHour: resetFive,
      resetWeekly: resetWeek
    };
  }

  const near = (five !== null && five < limit.fiveHour * 2) || (week !== null && week < limit.weekly * 2);
  return {
    ok: true,
    level: near ? 'warn' : 'ok',
    reason: near ? `额度偏低（5h ${five ?? '?'}% / 周 ${week ?? '?'}%）` : '额度充足',
    fiveHour: five,
    weekly: week,
    resetFiveHour: resetFive,
    resetWeekly: resetWeek,
    credits: credits?.remaining ?? null,
    now
  };
}
// [qqbot-patch:p10-agy-acp] end
