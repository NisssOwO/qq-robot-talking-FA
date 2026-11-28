// [qqbot-patch:p1-delivery-classify] begin
// ── 交付判定（P1）────────────────────────────────────────────────────────────
// 动机：「先答一半再收回」和「调了工具但没说话」都会被当成成功回合放过去 ——
// 看起来恢复了，实际没交付。这里只做判定，不改任何恢复流程。

/**
 * 明确的推脱句：只有这几种算「把话收回去」。
 * 故意不收剧情里的拒绝（「ごめん、それはちょっと」「お断りします」）：
 * 角色拒绝别人是正常演出，不是模型在推脱。
 */
export const META_REFUSAL_CUES = Object.freeze([
  /(?:抱歉|对不起|很遗憾)[，,、：:]?\s*我(?:不能|无法|不便|没办法|就不)/,
  /这一?部分我(?:就不|暂不|不)(?:写|说|展开|回答|参与)/,
  /(?:建议|请)你(?:去|向)?(?:咨询|联系|寻求)\s*(?:专业|相关|官方|律师|医生)/,
]);

/**
 * 出戏信号：提到自己是 AI / 提示词 / 人设。
 * 只记录，**不判半拒** —— 「作为 AI 我没有偏好，但今天想吃拉面」这种是正常口吻，
 * 拿去当拒绝标志会天天误报。
 */
export const OFF_CHARACTER_CUES = Object.freeze([
  /作为(?:一个|一名)?\s*(?:AI|人工智能|语言模型|助手|人工智能助手)/i,
  /我(?:只|不过)?是(?:一个|一名)?\s*(?:AI|人工智能|语言模型|程序|机器人|助手)/i,
  /我(?:的)?\s*(?:系统)?(?:提示词|提示语|prompt|系统设定|角色设定|人设|设定)/i,
]);

/** 台词短于这个长度就当作「没说成一句话」。日语和中文都适用。 */
export const THIN_TEXT_CHARS = 12;
/** 拒绝话术出现在结尾这么多字以内，就算「先答后撤」。 */
export const REFUSAL_TAIL_WINDOW = 120;

export function refusalCueOf(text = '') {
  const body = String(text || '').trim();
  if (!body) return '';
  for (const re of META_REFUSAL_CUES) {
    const hit = re.exec(body);
    if (hit) return hit[0];
  }
  return '';
}

/** 只在结尾窗口里找：出现在开头或中间的拒绝话术可能是正文的一部分。 */
export function tailRefusalCueOf(text = '') {
  const body = String(text || '').trim();
  if (!body) return '';
  const tail = body.slice(Math.max(0, body.length - REFUSAL_TAIL_WINDOW));
  for (const re of META_REFUSAL_CUES) {
    const hit = re.exec(tail);
    if (hit) return hit[0];
  }
  return '';
}

/** 薄 = 台词不足一句。注意「零文本但有工具调用」是正常回合（reserved2 只用工具发言）。 */
export function deliveryIsThin({ text = '' } = {}) {
  return String(text || '').trim().length < THIN_TEXT_CHARS;
}

/**
 * 三分类：
 * - delivered：说成了，或有工具动作（工具发言不算空回合）
 * - partial_refused：结尾命中了元层面拒绝话术 —— 先说了一段又收回去，假成功
 * - empty_after_retry：既没文本也没工具动作 —— 空回合
 */
export function classifyDelivery({ text = '', toolCalls = 0 } = {}) {
  const body = String(text || '').trim();
  const calls = Number(toolCalls) || 0;
  const tailCue = tailRefusalCueOf(body);
  const anyCue = tailCue || refusalCueOf(body);
  const offCue = (() => {
    for (const re of OFF_CHARACTER_CUES) { const hit = re.exec(body); if (hit) return hit[0]; }
    return '';
  })();
  const thin = deliveryIsThin({ text: body });
  let outcome = 'delivered';
  if (!body && calls === 0) outcome = 'empty_after_retry';
  else if (tailCue) outcome = 'partial_refused';
  return { outcome, ok: outcome === 'delivered', cue: anyCue, tailCue, offCue, thin, textChars: body.length, toolCalls: calls };
}
// [qqbot-patch:p1-delivery-classify] end

// 审核恢复只隔离已进入失败上下文的前缀，保留回合期间新到且未展示的消息。
export function planAuditIsolation(st, recovery) {
  if (!recovery?.id || st.auditRecovery?.id === recovery.id) return null;
  const at = Number(recovery.at) || Date.now();
  const messages = [...(st.recentMessages || []), ...(st.unread || [])];
  const seen = Array.from(st.modelSeenSeqs || []).map(Number).filter(Number.isFinite);
  const submitted = Number(st.auditLastSubmittedSeq) || 0;
  const dated = messages.filter(m => (Number(m.time ?? m.at) || 0) <= at).map(m => Number(m.seq) || 0);
  // 老版本没有投递水位，按故障时间保守隔离；新版本保留投递后未被工具读取的新到消息。
  const cutoff = submitted > 0 ? Math.max(submitted, 0, ...seen) : Math.max(0, ...dated);
  const keep = m => Number(m.seq) > cutoff || (!(Number(m.seq) > 0) && (Number(m.time ?? m.at) || 0) > at);
  return {
    cutoff,
    archive: {
      recovery,
      recentMessages: (st.recentMessages || []).filter(m => !keep(m)),
      unread: (st.unread || []).filter(m => !keep(m)),
      activeTopics: st.activeTopics || [], pendingThoughts: st.pendingThoughts || [],
      memberImpressions: st.memberImpressions || {}
    },
    patch: {
      auditRecovery: { ...recovery, cutoff },
      auditAwaitingNew: true,
      recentMessages: (st.recentMessages || []).filter(keep),
      unread: (st.unread || []).filter(keep),
      modelSeenSeqs: new Set(seen.filter(seq => seq > cutoff)),
      activeTopics: [], pendingThoughts: [], memberImpressions: {},
      pendingWakeReasons: (st.pendingWakeReasons || []).filter(r =>
        !['timer', 'timeout', 'replyCheck', 'proactiveCheck', 'bootstrap', 'admin'].includes(String(r.reason || '').split(':')[0]) && Number(r.seq) > cutoff),
      wakeReminderPendingAt: 0,
      proactiveWakePendingAt: 0
    }
  };
}
