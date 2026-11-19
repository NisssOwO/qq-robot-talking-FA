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
