// 分层自检：把「探端口」升级成一张断言清单。
//
// 动机（P5）：面板以前只会探端口，探不到就红一片，却不告诉你为什么。
// 2026-11-18 那次 SnowLuma 起不来的典型：WebUI 端口 5099 落在 Windows 保留段
// 5093-5192，只有网关日志里那行 `No available TCP port found near 5099` 能看出来。
//
// 这里只做**判定**，所有外部事实（端口通不通、目录能不能写、有没有保留段）都由
// 调用方探好传进来，所以这张清单能脱离真实机器做单元测试。
//
// 每项固定四段：level（ok/warn/fail）、detail（现在是什么）、why（这层没了会怎样）、
// fix（下一步怎么做）。`why` 是这张清单存在的理由 —— 没有它，红灯仍然只是红灯。

/** 心跳多久算过期。桥接侧每分钟写一次，给两分钟余量。 */
export const HEARTBEAT_STALE_MS = 120_000;

const LEVEL_ORDER = { fail: 0, warn: 1, ok: 2 };

function check(id, label, level, detail, why, fix = '') {
  return { id, label, level, detail, why, fix };
}

/**
 * 端口是否落在 Windows 的动态保留段里。这些段由 Hyper-V / WSL / winnat 每次开机重新划，
 * 落在里面的端口 bind 时报 EACCES —— 表现就是「网关一直显示启动中、登入页面拒绝连接」。
 */
export function portInExcluded(port, ranges = []) {
  const p = Number(port) || 0;
  if (!p) return null;
  return ranges.find((r) => p >= Number(r.from) && p <= Number(r.to)) ?? null;
}

/** 在保留段外找一个能用的端口，给「改 webuiPort」的建议值。 */
export function suggestPortOutside(ranges = [], start = 5200) {
  const taken = (ranges || []).map((r) => [Number(r.from), Number(r.to)]);
  for (let p = Math.max(1024, Number(start) || 5200); p < 65535; p += 1) {
    if (!taken.some(([a, b]) => p >= a && p <= b)) return p;
  }
  return null;
}

/**
 * 生成完整清单。
 *
 * @param ctx {
 *   now, platform,
 *   gateway: { kind, installed, running, webui, webuiPort, onebotHttp, onebotWs },
 *   bot: { running, heartbeatAt },
 *   lock: { present, verdict: {stale, note}, desc },
 *   config: { hasKey, model, baseUrl },
 *   fs: { stateWritable, auditWritable },   // null = 没探/探不了
 *   excluded: [{from,to}]
 * }
 */
export function buildChecks(ctx = {}) {
  const now = Number(ctx.now) || Date.now();
  const gw = ctx.gateway || {};
  const bot = ctx.bot || {};
  const cfg = ctx.config || {};
  const lock = ctx.lock || {};
  const fsState = ctx.fs || {};
  const excluded = Array.isArray(ctx.excluded) ? ctx.excluded : [];
  const checks = [];

  // 1) 网关装没装。没装的话后面所有链路项都无意义，所以排最前。
  if (!gw.installed) {
    checks.push(check('gateway-installed', '网关安装', 'fail',
      '没找到网关目录',
      '网关是登录 QQ 的唯一通道，缺了它消息进不来、也发不出去。',
      '点「帮我下载并装好」，或按页面上的清单手动解压到程序目录。'));
  } else if (!gw.running) {
    checks.push(check('gateway-process', '网关进程', 'fail',
      `${gw.label || gw.kind || '网关'} 三个端口都不通`,
      '网关没起，OneBot 接口和长连接都不存在，机器人收不到任何消息。',
      '点「启动网关」，等「QQ 网关页面」那一栏变绿。'));
  } else {
    checks.push(check('gateway-process', '网关进程', 'ok',
      `${gw.label || gw.kind || '网关'} 已启动`,
      '网关没了，QQ 与机器人之间就没有链路。'));
  }

  // 2) WebUI 端口是否被 Windows 保留段吃掉 —— 5099 那次的根因就在这里。
  if (gw.installed && Number(gw.webuiPort)) {
    const hit = portInExcluded(gw.webuiPort, excluded);
    if (hit) {
      const suggestion = suggestPortOutside(excluded, Number(gw.webuiPort) + 1);
      checks.push(check('gateway-webui-port', '网关页面端口', 'warn',
        `端口 ${gw.webuiPort} 落在 Windows 保留段 ${hit.from}-${hit.to} 里`,
        '落在保留段里的端口 bind 会报 EACCES，网关的 WebUI 起不来：面板只能一直显示「启动中」，登入页面点了是「拒绝连接」。',
        suggestion
          ? `把 snowluma/config/runtime.json 的 "webuiPort" 改成 ${suggestion}（保留段外）；或用管理员执行 net stop winnat → 启动网关 → net start winnat。`
          : '把 snowluma/config/runtime.json 的 "webuiPort" 改到 5000 以上、保留段外的端口。'));
    }
    checks.push(gw.webui
      ? check('gateway-webui-port', '网关页面端口', 'ok',
        `端口 ${gw.webuiPort} 在监听`,
        'WebUI 打不开时没法扫码登录。')
      : check('gateway-webui-port', '网关页面端口', 'warn',
        `端口 ${gw.webuiPort} 没在监听`,
        'WebUI 只用来扫码登录，打不开不影响收发消息，但换号/重新登录时会卡住。',
        '看 state/gateway.log 里 WebUI 那段有没有报错；不影响聊天可以先放着。'));
  }

  // 3) OneBot 两条腿。HTTP 收不到 = 发不出去；WS 收不到 = 收不到消息。
  //
  // 网关整体没起时这两项必然不通，再报就是三条同一个根因的噪音 —— 只报网关那一条，
  // 让人一眼看到该按哪个按钮。网关起来了但 OneBot 没开（WebUI 通、38000/38001 不通）
  // 才是这两项真正要抓的情形，那时它们照常出现。
  if (gw.running) {
    checks.push(gw.onebotHttp
      ? check('onebot-http', '网关接口（38000）', 'ok', '可连接', '发消息、查群列表都走这个接口。')
      : check('onebot-http', '网关接口（38000）', 'fail', '连不上',
        '接口不通时机器人发不出任何消息，只会不吭声。',
        '确认网关已启动、QQ 已登录；再看 onebot 配置里 HTTP 端口是不是 38000。'));
    checks.push(gw.onebotWs
      ? check('onebot-ws', 'QQ 长连接（38001）', 'ok', '已连接', '群消息、私聊消息都从这个长连接进来。')
      : check('onebot-ws', 'QQ 长连接（38001）', 'fail', '连不上',
        '长连接不通时机器人收不到消息，只会一直「待命」。',
        '确认网关已启动、QQ 已登录；再看 onebot 配置里 WS 端口是不是 38001。'));
  }

  // 4) 桥接本体。
  if (!bot.running) {
    checks.push(check('bot-running', '桥接进程', 'fail', '控制台端口不通',
      '桥接是处理消息的那一端，它不在，网关收到的东西没人接。',
      '点「启动机器人」，或双击程序目录里的 start.bat。'));
  } else {
    checks.push(check('bot-running', '桥接进程', 'ok', '控制台端口可连接', '桥接不在时消息只会堆在网关那里。'));
    const at = Number(bot.heartbeatAt) || 0;
    if (!at) {
      checks.push(check('bot-heartbeat', '桥接心跳', 'warn', '没有心跳文件（旧版本桥接不会写）',
        '心跳是判断「桥接还活着」最可靠的信号：端口通但进程卡死时，只有心跳会停。',
        '重启一次桥接即可生成心跳文件，之后这一项会变成精确判定。'));
    } else {
      const age = Math.max(0, now - at);
      if (age > HEARTBEAT_STALE_MS) {
        checks.push(check('bot-heartbeat', '桥接心跳', 'warn', `心跳停在 ${Math.round(age / 1000)} 秒前`,
          '端口还通但心跳不走，通常意味着事件循环被卡住（同步大文件读写、死循环）。这时消息会进来却没回复。',
          '看 state/bridge.log 最后几行；必要时重启桥接。'));
      } else {
        checks.push(check('bot-heartbeat', '桥接心跳', 'ok', `${Math.round(age / 1000)} 秒前还在跳`, '心跳停了说明桥接卡住了。'));
      }
    }
  }

  // 5) 单实例锁。复用 P4 的判定结果，直接把人话打出来。
  if (!lock.present) {
    checks.push(check('instance-lock', '单实例锁', 'ok', '没有锁文件（当前没有桥接在跑）', '锁用来防止两个桥接同时抢消息。'));
  } else if (lock.verdict && lock.verdict.stale) {
    checks.push(check('instance-lock', '单实例锁', 'warn', `残留锁：${lock.verdict.note}`,
      '残留锁不影响运行，但手动删错文件就会变成双实例、两个桥接抢同一批消息。',
      '不用管：下次启动会自动接管。要手动处理就删掉 state/bridge.lock。'));
  } else if (bot.running) {
    checks.push(check('instance-lock', '单实例锁', 'ok', `归属正确：${lock.verdict?.note || ''}`, '锁不对时会出现双实例。'));
  } else {
    checks.push(check('instance-lock', '单实例锁', 'warn', `锁被占着但桥接没在跑：${lock.verdict?.note || lock.desc || ''}`,
      '这种情况多半是上一个桥接异常退出留下的，或者锁里记的 PID 被系统回收给了别的程序。',
      '删掉 state/bridge.lock 再启动；启动日志会说明它判定成了过期锁还是活锁。'));
  }

  // 6) 模型配置。直连模式下密钥为空是硬阻塞；Antigravity 模式下重点查 agy.exe，直连 Key 降为降级备用提醒。
  const backend = String(cfg.backend || 'standalone');
  if (backend === 'antigravity') {
    if (cfg.agExeFound === false) {
      checks.push(check('antigravity-exe', 'Antigravity 程序', 'fail', `找不到 agy.exe（${cfg.agExe || '默认路径'}）`,
        'Antigravity 后端靠本机 agy 进程与 Google 订阅通信，找不到可执行文件时机器人无法回复。',
        '先安装 Antigravity CLI，或在「模型与密钥 → 后端」里填正确的 agy.exe 路径。'));
    } else if (cfg.agExeFound === true) {
      checks.push(check('antigravity-exe', 'Antigravity 程序', 'ok', `${cfg.agModel || 'gemini-3.8-flash-medium'}`,
        'Antigravity 后端靠本机 agy 进程运行。'));
    }
    if (!cfg.hasKey) {
      checks.push(check('llm-key', '降级备用密钥', 'warn', '未填直连 API Key',
        'Antigravity 订阅额度见底或地区受限时会尝试自动降级到直连模型 API；没配备用 Key 时降级会失败。',
        '建议在「模型与密钥 → 语言模型」保留一个直连 API Key 作为兜底。'));
    } else {
      checks.push(check('llm-key', '降级备用密钥', 'ok', `备用：${cfg.model || '已配置'}`,
        'Antigravity 额度不足时自动降级到这里的直连模型。'));
    }
  } else if (!cfg.hasKey) {
    checks.push(check('llm-key', '模型密钥', 'fail', '没有填 API Key',
      '没有密钥就不会产生任何回复，消息进来也只是被标记已读。',
      '在「设置」里填语言模型的 API Key。'));
  } else if (!cfg.model || !cfg.baseUrl) {
    checks.push(check('llm-key', '模型密钥', 'warn', '有密钥，但模型名或接口地址是空的',
      '缺这两项时请求会打到默认地址，报错信息通常很难懂。',
      '在「设置」里补上模型名和 baseUrl。'));
  } else {
    checks.push(check('llm-key', '模型密钥', 'ok', `${cfg.model}`, '密钥失效时任务会静默失败。'));
  }

  // 7) 落盘能力。状态写不进去 = 重启就丢上下文；留档写不进去 = 审核被拒后无法恢复。
  if (fsState.stateWritable === false) {
    checks.push(check('state-writable', '会话状态', 'fail', 'state 目录写不进去',
      '会话映射、已读水位、唤醒配置都写在 state 里；写不进去时重启会丢上下文，也可能卡在启动。',
      '检查 state 是否被其它程序占着、磁盘是否已满、杀软是否拦了写入。'));
  } else if (fsState.stateWritable === true) {
    checks.push(check('state-writable', '会话状态', 'ok', '可写', '写不进去时重启会丢上下文。'));
  }
  if (fsState.auditWritable === false) {
    checks.push(check('audit-writable', '审核留档', 'warn', 'state/audit-recovery 写不进去',
      '被内容审核拦下时，桥接要把失败的现场先留档才敢清历史；留档写不进去就会暂停这一轮，等人工处理。',
      '检查 state/audit-recovery 目录权限与磁盘空间。'));
  } else if (fsState.auditWritable === true) {
    checks.push(check('audit-writable', '审核留档', 'ok', '可写', '留档失败会导致审核被拒后无法自动恢复。'));
  }
  // Antigravity 额度：只有用这个后端、而且面板查过额度时才判。
  // 查不到（节点挂了之类）不在这里报——那是网络问题，不是额度问题。
  const quota = ctx.quota || null;
  if (quota && (quota.degraded || quota.level === 'warn' || quota.level === 'exhausted')) {
    const pct = (v) => (v === null || v === undefined ? '?' : `${Math.round(v)}%`);
    checks.push(check('antigravity-quota', 'Antigravity 额度', 'warn',
      quota.degraded ? `已降级到备用后端（${quota.reason || '额度不足'}）` : `周 ${pct(quota.weekly)} · 5 小时 ${pct(quota.fiveHour)}`,
      '额度见底后机器人会转到备用后端，语气会变；降级期内不会自己切回 ACP，要等 30 分钟。',
      '等 5 小时窗口刷新，或在面板「后端」里把额度阈值调低。'));
  }

  checks.sort((a, b) => (LEVEL_ORDER[a.level] ?? 9) - (LEVEL_ORDER[b.level] ?? 9));
  const fail = checks.filter((c) => c.level === 'fail');
  const warn = checks.filter((c) => c.level === 'warn');
  const ok = checks.filter((c) => c.level === 'ok');
  let headline;
  if (fail.length) headline = `有 ${fail.length} 项阻塞，先看「${fail[0].label}」：${fail[0].detail}`;
  else if (warn.length) headline = `能跑，但有 ${warn.length} 处隐患，先看「${warn[0].label}」：${warn[0].detail}`;
  else headline = `自检全部通过（${ok.length} 项）`;
  return { checks, summary: { ok: ok.length, warn: warn.length, fail: fail.length, headline } };
}
