// 分层自检的判定测试（P5）。
//
// 被测对象是 src/selfcheck.mjs 的纯函数：外部事实全部由 ctx 注入，
// 所以「网关没装」「5099 落在保留段」这些场景不需要真的坏掉一台机器才能测。
//
// 每个用例都要断言两件事：level 对不对，以及**为什么**（why）和**下一步**（fix）有没有话说。
// 只有红点的清单等于没做 —— 那是 P5 要解决的问题本身。
//
// 运行： node scripts/test-selfcheck.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildChecks, portInExcluded, suggestPortOutside, HEARTBEAT_STALE_MS } from '../src/selfcheck.mjs';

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

const NOW = Date.parse('2026-11-20T08:00:00.000Z');

/** 一份「全部正常」的基线，用例只改自己关心的那几项。 */
function healthy(over = {}) {
  return {
    now: NOW,
    platform: 'win32',
    gateway: { kind: 'snowluma', label: 'SnowLuma', installed: true, running: true, webui: true, webuiPort: 5099, onebotHttp: true, onebotWs: true, ...(over.gateway || {}) },
    bot: { running: true, heartbeatAt: NOW - 5000, ...(over.bot || {}) },
    lock: { present: true, verdict: { stale: false, note: 'PID 与出生时间都对得上' }, desc: 'PID 4242', ...(over.lock || {}) },
    config: { hasKey: true, model: 'deepseek-chat', baseUrl: 'https://api.example.com', ...(over.config || {}) },
    fs: { stateWritable: true, auditWritable: true, ...(over.fs || {}) },
    excluded: over.excluded ?? [],
    ...(over.quota ? { quota: over.quota } : {})
  };
}

const byId = (r, id) => r.checks.find((c) => c.id === id);
const levelOf = (r, id) => byId(r, id)?.level;

console.log('\nP5 · 分层自检\n');

console.log('基线');
it('全部正常时没有 fail/warn，headline 说通过', () => {
  const r = buildChecks(healthy());
  assert.equal(r.summary.fail, 0);
  assert.equal(r.summary.warn, 0);
  assert.match(r.summary.headline, /全部通过/);
});
it('每一条都带 why（没有 why 的自检等于红点）', () => {
  const r = buildChecks(healthy({ gateway: { webui: false }, bot: { running: false } }));
  for (const c of r.checks) {
    assert.ok(c.why && c.why.length >= 8, `${c.id} 缺 why`);
  }
});
it('fail 排在最前面，方便一眼看到根因', () => {
  const r = buildChecks(healthy({ config: { hasKey: false } }));
  assert.equal(r.checks[0].level, 'fail');
  assert.equal(r.checks[0].id, 'llm-key');
});

console.log('\n网关');
it('网关没装 → fail，且 fix 指向安装动作', () => {
  const r = buildChecks(healthy({ gateway: { installed: false, running: false, webui: false, onebotHttp: false, onebotWs: false } }));
  assert.equal(levelOf(r, 'gateway-installed'), 'fail');
  assert.match(byId(r, 'gateway-installed').fix, /下载|解压/);
});
it('网关没跑 → fail，不重复报「装了没」', () => {
  const r = buildChecks(healthy({ gateway: { running: false, webui: false, onebotHttp: false, onebotWs: false } }));
  assert.equal(levelOf(r, 'gateway-process'), 'fail');
  assert.equal(byId(r, 'gateway-installed'), undefined);
});
it('WebUI 端口落在保留段 → warn，给出改哪个文件、改成哪个端口', () => {
  const excluded = [{ from: 5093, to: 5192 }];
  const r = buildChecks(healthy({ excluded, gateway: { webui: false } }));
  const c = byId(r, 'gateway-webui-port');
  assert.equal(c.level, 'warn');
  assert.match(c.detail, /5093-5192/);
  assert.match(c.fix, /runtime\.json/);
  assert.ok(c.fix.includes(String(suggestPortOutside(excluded, 5100))), 'fix 里要有具体端口建议');
});
it('网关整体没起 → 不重复报 38000/38001（同一个根因只报一条）', () => {
  const r = buildChecks(healthy({ gateway: { running: false, webui: false, onebotHttp: false, onebotWs: false } }));
  assert.equal(r.summary.fail, 1, '只剩网关那一条阻塞');
  assert.equal(byId(r, 'onebot-http'), undefined);
  assert.equal(byId(r, 'onebot-ws'), undefined);
});
it('网关起了但 OneBot 没开 → 38000/38001 照常各报一条（这才是它们要抓的情形）', () => {
  const r = buildChecks(healthy({ gateway: { onebotHttp: false, onebotWs: false } }));
  assert.equal(levelOf(r, 'onebot-http'), 'fail');
  assert.equal(levelOf(r, 'onebot-ws'), 'fail');
});
it('端口不在保留段、但 WebUI 没监听 → warn，并说明不影响聊天', () => {
  // 5099 在保留段之外（保留段挪到 5200-5300），所以走的是「单纯没监听」这条分支。
  const r = buildChecks(healthy({ gateway: { webui: false }, excluded: [{ from: 5200, to: 5300 }] }));
  const c = byId(r, 'gateway-webui-port');
  assert.equal(c.level, 'warn');
  assert.match(c.why, /不影响|扫码/);
});
it('WebUI 正常 → ok', () => {
  assert.equal(levelOf(buildChecks(healthy()), 'gateway-webui-port'), 'ok');
});

console.log('\n链路');
it('38000 不通 → fail，提示查端口配置', () => {
  const r = buildChecks(healthy({ gateway: { onebotHttp: false } }));
  assert.equal(levelOf(r, 'onebot-http'), 'fail');
  assert.match(byId(r, 'onebot-http').fix, /38000/);
});
it('38001 不通 → fail，说明「收不到消息」', () => {
  const r = buildChecks(healthy({ gateway: { onebotWs: false } }));
  assert.equal(levelOf(r, 'onebot-ws'), 'fail');
  assert.match(byId(r, 'onebot-ws').why, /收不到消息/);
});

console.log('\n桥接与心跳');
it('桥接没跑 → fail', () => {
  const r = buildChecks(healthy({ bot: { running: false } }));
  assert.equal(levelOf(r, 'bot-running'), 'fail');
  assert.equal(byId(r, 'bot-heartbeat'), undefined, '没跑就不该再判心跳');
});
it('心跳新鲜 → ok', () => {
  assert.equal(levelOf(buildChecks(healthy()), 'bot-heartbeat'), 'ok');
});
it('心跳过期 → warn，指向「事件循环卡住」', () => {
  const r = buildChecks(healthy({ bot: { heartbeatAt: NOW - HEARTBEAT_STALE_MS - 1000 } }));
  assert.equal(levelOf(r, 'bot-heartbeat'), 'warn');
  assert.match(byId(r, 'bot-heartbeat').why, /卡/);
});
it('没有心跳文件（旧版本桥接）→ warn，不谎报正常也不谎报故障', () => {
  const r = buildChecks(healthy({ bot: { heartbeatAt: 0 } }));
  const c = byId(r, 'bot-heartbeat');
  assert.equal(c.level, 'warn');
  assert.match(c.detail, /旧版本/);
});

console.log('\n单实例锁（复用 P4 判定）');
it('没有锁文件 → ok', () => {
  const r = buildChecks(healthy({ lock: { present: false } }));
  assert.equal(levelOf(r, 'instance-lock'), 'ok');
});
it('残留锁 → 只是 warn，并说明「下次启动会自动接管」', () => {
  const r = buildChecks(healthy({ lock: { verdict: { stale: true, note: '锁里的 PID 4242 已不存在' } } }));
  const c = byId(r, 'instance-lock');
  assert.equal(c.level, 'warn');
  assert.match(c.fix, /自动接管/);
});
it('锁归属正确且桥接在跑 → ok', () => {
  assert.equal(levelOf(buildChecks(healthy()), 'instance-lock'), 'ok');
});
it('锁被占着但桥接没跑 → warn（双实例的典型前兆）', () => {
  const r = buildChecks(healthy({ bot: { running: false }, lock: { verdict: { stale: false, note: 'PID 已被复用，但控制台端口仍被占用' } } }));
  const c = byId(r, 'instance-lock');
  assert.equal(c.level, 'warn');
  assert.match(c.detail, /桥接没在跑/);
});

console.log('\n配置与落盘');
it('没有模型密钥 → fail', () => {
  const r = buildChecks(healthy({ config: { hasKey: false } }));
  assert.equal(levelOf(r, 'llm-key'), 'fail');
});
it('有密钥但缺模型名 → warn', () => {
  const r = buildChecks(healthy({ config: { model: '' } }));
  assert.equal(levelOf(r, 'llm-key'), 'warn');
});
it('state 写不进去 → fail（重启会丢上下文）', () => {
  const r = buildChecks(healthy({ fs: { stateWritable: false } }));
  assert.equal(levelOf(r, 'state-writable'), 'fail');
  assert.match(byId(r, 'state-writable').why, /丢上下文/);
});
it('审核留档写不进去 → warn（会阻断审核被拒后的自动恢复）', () => {
  const r = buildChecks(healthy({ fs: { auditWritable: false } }));
  assert.equal(levelOf(r, 'audit-writable'), 'warn');
  assert.match(byId(r, 'audit-writable').why, /留档/);
});
it('探不了写权限时（null）不出现假红灯', () => {
  const r = buildChecks(healthy({ fs: { stateWritable: null, auditWritable: null } }));
  assert.equal(byId(r, 'state-writable'), undefined);
  assert.equal(byId(r, 'audit-writable'), undefined);
});

console.log('\n摘要');
it('headline 优先报 fail，其次 warn', () => {
  const bad = buildChecks(healthy({ config: { hasKey: false }, gateway: { webui: false } }));
  assert.match(bad.summary.headline, /阻塞/);
  const soft = buildChecks(healthy({ gateway: { webui: false } }));
  assert.match(soft.summary.headline, /隐患/);
});
it('headline 带上第一条的现状，光有名字等于没说清', () => {
  const r = buildChecks(healthy({ config: { hasKey: false, model: '' } }));
  assert.match(r.summary.headline, /模型密钥/);
  assert.match(r.summary.headline, /没有填 API Key/);
});
it('计数与清单一致', () => {
  const r = buildChecks(healthy({ config: { hasKey: false }, gateway: { onebotHttp: false } }));
  assert.equal(r.summary.fail, r.checks.filter((c) => c.level === 'fail').length);
  assert.equal(r.summary.warn + r.summary.fail + r.summary.ok, r.checks.length);
});

console.log('\n保留段工具');
it('portInExcluded 命中区间端点', () => {
  const ranges = [{ from: 5093, to: 5192 }];
  assert.ok(portInExcluded(5093, ranges));
  assert.ok(portInExcluded(5192, ranges));
  assert.equal(portInExcluded(5193, ranges), null);
  assert.equal(portInExcluded(0, ranges), null);
});
it('suggestPortOutside 跳过所有保留段', () => {
  const ranges = [{ from: 5093, to: 5192 }, { from: 5200, to: 5300 }];
  const p = suggestPortOutside(ranges, 5099);
  assert.equal(p, 5193);
  assert.equal(portInExcluded(p, ranges), null);
});

console.log('\n面板接线（折叠卡片）');
it('折叠所需的三个钩子都在面板 HTML 里', () => {
  const html = readFileSync(new URL('../app/ui.html', import.meta.url), 'utf8');
  for (const id of ['selfcheck-head', 'selfcheck-caret', 'selfcheck-count', 'selfcheck-list']) {
    assert.ok(html.includes(`id="${id}"`), `缺 #${id}`);
  }
});
it('折叠状态存在变量里，不是靠 DOM 或 CSS 类', () => {
  const html = readFileSync(new URL('../app/ui.html', import.meta.url), 'utf8');
  // refreshStatus 每 2.5 秒重绘列表：状态要是挂在 DOM 上就会被冲掉
  assert.ok(/let scOpen = /.test(html), '缺 scOpen 变量');
  assert.ok(html.includes("localStorage.getItem(SC_OPEN_KEY)"), '没读回上次的选择');
  assert.ok(html.includes("localStorage.setItem(SC_OPEN_KEY"), '没记住这次的选择');
  assert.ok(html.includes('qqbot.selfcheck.open'), 'localStorage 键名变了，要和文档对上');
});
it('每次重绘都重新应用折叠状态（两个出口都要）', () => {
  const html = readFileSync(new URL('../app/ui.html', import.meta.url), 'utf8');
  const body = html.slice(html.indexOf('function ovRenderSelfCheck'), html.indexOf('const OV_REASON'));
  const calls = body.match(/scApplyOpen\(\);/g) || [];
  assert.ok(calls.length >= 2, `重绘出口（空结果 / 正常结果）都要调用，实际 ${calls.length} 处`);
  assert.ok(body.includes('headEl.onclick = scToggleOpen'), '标题栏没绑点击');
});
it('收起时标题栏仍显示计数（不用点开就知道有没有事）', () => {
  const html = readFileSync(new URL('../app/ui.html', import.meta.url), 'utf8');
  const body = html.slice(html.indexOf('const paintCount'), html.indexOf('const checks = sc'));
  assert.ok(body.includes('n.fail') && body.includes('阻塞'), '计数里要有阻塞数');
  assert.ok(body.includes('#b3261e'), '有阻塞时计数要变红');
});

// 把面板里的两个折叠函数原样抠出来跑，而不是只看源码里有没有这几个字。
function sliceFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`找不到 ${name}`);
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`${name} 没有闭合`);
}
function buildFold(initialOpen) {
  const html = readFileSync(new URL('../app/ui.html', import.meta.url), 'utf8');
  const source = `
    const SC_OPEN_KEY = 'qqbot.selfcheck.open';
    let scOpen = ${initialOpen ? 'true' : 'false'};
    ${sliceFunction(html, 'scApplyOpen')}
    ${sliceFunction(html, 'scToggleOpen')}
    return { scApplyOpen, scToggleOpen, get open() { return scOpen; } };`;
  const els = {
    'selfcheck-card': { dataset: {} },
    'selfcheck-list': { style: {} },
    'selfcheck-caret': { textContent: '' },
  };
  const wrote = {};
  const store = { getItem: () => null, setItem: (k, v) => { wrote[k] = v; } };
  const api = new Function('$', 'localStorage', source)((id) => els[id], store);
  return { api, els, wrote };
}
it('收起：列表隐藏、箭头朝右', () => {
  const { api, els } = buildFold(false);
  api.scApplyOpen();
  assert.equal(els['selfcheck-list'].style.display, 'none');
  assert.equal(els['selfcheck-caret'].textContent, '▸');
  assert.equal(els['selfcheck-card'].dataset.open, '0');
});
it('展开：列表恢复、箭头朝下', () => {
  const { api, els } = buildFold(true);
  api.scApplyOpen();
  assert.equal(els['selfcheck-list'].style.display, '');
  assert.equal(els['selfcheck-caret'].textContent, '▾');
});
it('点一下翻转，并把选择写进 localStorage', () => {
  const { api, els, wrote } = buildFold(false);
  api.scToggleOpen();
  assert.equal(api.open, true);
  assert.equal(els['selfcheck-list'].style.display, '');
  assert.equal(wrote['qqbot.selfcheck.open'], '1');
  api.scToggleOpen();
  assert.equal(api.open, false);
  assert.equal(wrote['qqbot.selfcheck.open'], '0');
});

it('额度渲染读的是 verdict 里的数字，不是 gemini 里的对象', () => {
  // 2026-11-28 的 bug：d.gemini.weekly 是 {group,window,remaining,resetsAt}，
  // 直接 fmtPct(对象) → Math.round(NaN)，面板上显示「周 NaN%」。
  const html = readFileSync(new URL('../app/ui.html', import.meta.url), 'utf8');
  assert.ok(html.includes('const v = d.verdict || {}'), '额度渲染应取 d.verdict');
  assert.ok(!/fmtPct\(g\.weekly\)/.test(html), '不能把 gemini.weekly 对象直接喂给 fmtPct');
});

it('额度低时多一条「Antigravity 额度」告警', () => {
  const r = buildChecks({ now: 1_700_000_000_000, quota: { level: 'warn', weekly: 9, fiveHour: 12, reason: '周额度见底' } });
  const row = r.checks.find((c) => c.id === 'antigravity-quota');
  assert.equal(row?.level, 'warn');
  assert.ok(String(row?.detail || '').includes('周 9%'), `detail 实际是 ${row?.detail}`);
  assert.ok(String(row?.fix || '').length > 0);
});

it('没查过额度就不加这一项（不拿网络问题当额度问题）', () => {
  const r = buildChecks({ now: 1_700_000_000_000 });
  assert.equal(r.checks.some((c) => c.id === 'antigravity-quota'), false);
});

it('Antigravity 模式下没填直连 Key 为 warn 而非 fail，且检查 agy.exe', () => {
  const r = buildChecks(healthy({
    config: { backend: 'antigravity', hasKey: false, agExeFound: true, agModel: 'gemini-3.8-flash-medium' }
  }));
  assert.equal(levelOf(r, 'antigravity-exe'), 'ok');
  assert.equal(levelOf(r, 'llm-key'), 'warn');
  assert.match(byId(r, 'llm-key').why, /降级/);
});

it('Antigravity 模式下找不到 agy.exe → fail，并指明修复方向', () => {
  const r = buildChecks(healthy({
    config: { backend: 'antigravity', hasKey: true, agExeFound: false, agExe: 'C:\\missing\\agy.exe' }
  }));
  assert.equal(levelOf(r, 'antigravity-exe'), 'fail');
  assert.match(byId(r, 'antigravity-exe').fix, /Antigravity|agy\.exe/);
});

it('Antigravity 降级中 → antigravity-quota 告警写明已降级', () => {
  const r = buildChecks(healthy({
    config: { backend: 'antigravity', hasKey: true, agExeFound: true },
    quota: { degraded: true, level: 'exhausted', reason: '周额度见底' }
  }));
  const row = byId(r, 'antigravity-quota');
  assert.equal(row?.level, 'warn');
  assert.match(row.detail, /已降级/);
});

it('ui.mjs 的 mergeConfig 保留 antigravity 后端与字段，且 ui.html 脚本语法合法', () => {
  const uiMjs = readFileSync(new URL('../app/ui.mjs', import.meta.url), 'utf8');
  assert.ok(uiMjs.includes("backendIn === 'antigravity' ? 'antigravity'"), 'mergeConfig 应支持保留 antigravity');
  assert.ok(uiMjs.includes('input.antigravity'), 'mergeConfig 应支持写入 antigravity 字段');
  const html = readFileSync(new URL('../app/ui.html', import.meta.url), 'utf8');
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m && m[1], 'ui.html 应包含主脚本块');
  new Function(m[1]);
  assert.ok(html.includes('id="toast3"'), '模型与密钥页应有 toast3 提示元素');
  assert.ok(html.includes('id="ag-panel"') && html.includes('id="btn-save-restart"'), '模型与密钥页应有 Antigravity 配置与保存并重启按钮');
  assert.ok(html.includes('id="btn-fetch-ag-models"') && uiMjs.includes("sub === 'antigravity/models'"), '应提供 Antigravity 获取可用模型按钮与接口');
});

console.log('');
if (failures.length) {
  console.error(`P5 分层自检：${passed} 项通过，${failures.length} 项失败`);
  for (const f of failures) console.error(`- ${f.name}\n  ${f.error?.stack ?? f.error}`);
  process.exit(1);
}
console.log(`P5 分层自检：全部 ${passed} 项通过`);
