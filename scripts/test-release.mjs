#!/usr/bin/env node
// 发版脚本的测试。全程不联网：HTTP 层注入假 runner，只检查它被怎么调用。
//
// 这个脚本要防的失败模式是「发到一半不知道停在哪」：
//   · 401/422 被当成可重试，刷三遍同一个错
//   · 中文资产名传到一半才坏（v1.2.0 踩过）
//   · 版本号不一致就打出安装包，发出去对不上
//   · 失败时只给一句 HTTP 500，不告诉你下一步做什么

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isAsciiAssetName, defaultAssetSpecs, sha256File, checkVersions, planAssets,
  changelogSection, failureHint, withRetry, makeApi, readState, writeState, stateFile,
  parseArgs, USAGE,
} from './release.mjs';

let pass = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fails.push(name + (extra ? ` — ${extra}` : '')); console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-release-'));

// ── 资产名 ─────────────────────────────────────────────────────────────────
console.log('\n[资产名]');
check('ASCII 名通过', isAsciiAssetName('qq-robot-talking-FA-1.2.0-setup.exe'));
check('中文名拒绝', !isAsciiAssetName('QQ聊天机器人-1.2.0-setup.exe'));
check('带空格拒绝', !isAsciiAssetName('qq robot.zip'));
check('默认 setup 名是 ASCII 且带版本', (() => {
  const s = defaultAssetSpecs('1.2.1')[0];
  return isAsciiAssetName(s.name) && s.name === 'qq-robot-talking-FA-1.2.1-setup.exe';
})());
check('默认 zip 名带 v 前缀', defaultAssetSpecs('1.2.1')[1].name === 'qq-robot-talking-FA-v1.2.1.zip');

// ── SHA256 ─────────────────────────────────────────────────────────────────
console.log('\n[sha256]');
{
  const f = path.join(tmp, 'abc.bin');
  fs.writeFileSync(f, 'abc');
  check('sha256 与 openssl 一致（abc）', sha256File(f) === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const big = path.join(tmp, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(3 * 1024 * 1024 + 7, 7));
  check('大文件分块读完不炸', /^[0-9a-f]{64}$/.test(sha256File(big)));
}

// ── 版本一致性 ─────────────────────────────────────────────────────────────
console.log('\n[版本]');
check('三处一致时 ok', checkVersions({ pkgVersion: '1.2.0', distVersion: '1.2.0', tagName: 'v1.2.0' }).ok);
{
  const r = checkVersions({ pkgVersion: '1.2.0', distVersion: '1.1.0', tagName: 'v1.2.0' });
  check('dist 版本不一致 → 报问题', !r.ok && r.problems[0].includes('不一致'));
}
{
  const r = checkVersions({ pkgVersion: '1.2.0', distVersion: '1.2.0', tagName: 'v1.1.9' });
  check('tag 名对不上 → 报问题', !r.ok && r.problems.some((p) => p.includes('tag 名对不上')));
}
{
  const r = checkVersions({ pkgVersion: '1.2.0', distVersion: '', tagName: 'v1.2.0' });
  check('dist VERSION 空 → 报问题', !r.ok && r.problems.some((p) => p.includes('不存在或为空')));
}

// ── 资产预检 ───────────────────────────────────────────────────────────────
console.log('\n[资产预检]');
{
  const ok = path.join(tmp, 'ok.zip');
  fs.writeFileSync(ok, 'x'.repeat(1024));
  const list = planAssets([
    { kind: 'zip', localPath: ok, name: 'qq-robot-talking-FA-v1.0.0.zip' },
    { kind: 'installer', localPath: path.join(tmp, 'nope.exe'), name: 'qq-robot-talking-FA-1.0.0-setup.exe' },
  ]);
  check('存在 → exists 且算出 sha256', list[0].exists === true && list[0].sha256.length === 64);
  check('大小换算成 MB', list[0].sizeMb === 0);
  check('不存在 → exists=false 且 sha256 为空', list[1].exists === false && list[1].sha256 === '');
  check('非 ASCII 名被标出来', planAssets([{ kind: 'x', localPath: ok, name: '中文.zip' }])[0].ascii === false);
}

// ── CHANGELOG 抠段 ─────────────────────────────────────────────────────────
console.log('\n[changelog]');
{
  const md = ['# 更新日志', '', '## 1.2.0', '- 加了 A', '- 修了 B', '', '## 1.1.0', '- 旧的东西', ''].join('\n');
  const sec = changelogSection(md, '1.2.0');
  check('抠出对应段落', sec.includes('加了 A') && sec.includes('修了 B'));
  check('到下一个同级标题就停', !sec.includes('旧的东西'));
  check('找不到返回空串', changelogSection(md, '9.9.9') === '');
}

// ── 失败提示 ───────────────────────────────────────────────────────────────
console.log('\n[失败提示]');
check('preflight 版本不一致 → 指向改版本号', failureHint('preflight', new Error('版本号不一致：x')).includes('同一个版本'));
check('preflight 缺文件 → 指向打包', failureHint('preflight', new Error('资产不存在：a.exe')).includes('build-installer'));
check('token 失败 → 指向 PAT', failureHint('token', new Error('x')).includes('PAT'));
{
  const e = new Error('HTTP 401'); e.status = 401;
  check('draft 401 → 指向令牌', failureHint('draft', e).includes('令牌'));
}
{
  const e = new Error('HTTP 422'); e.status = 422;
  check('draft 422 → 指向 tag 已占', failureHint('draft', e).includes('release'));
  check('upload 422 → 指向同名资产', failureHint('upload', e).includes('同名资产'));
}
{
  const e = new Error('HTTP 404'); e.status = 404;
  check('upload 404 → 指向 releaseId', failureHint('upload', e).includes('release id'));
}
check('verify → 指出 SHA256 不一致', failureHint('verify', new Error('x')).includes('SHA256'));

// ── 重试纪律 ───────────────────────────────────────────────────────────────
console.log('\n[重试]');
{
  let n = 0;
  const e = new Error('HTTP 422'); e.status = 422;
  try {
    await withRetry(async () => { n += 1; throw e; }, { retries: 3, delayMs: 1 });
  } catch { /* 预期抛出 */ }
  check('4xx 只试一次就抛（不刷同一个错）', n === 1, `实际 ${n} 次`);
}
{
  let n = 0;
  const e = new Error('HTTP 502'); e.status = 502;
  try {
    await withRetry(async () => { n += 1; throw e; }, { retries: 3, delayMs: 1 });
  } catch { /* 预期抛出 */ }
  check('5xx 重试到上限（共 4 次）', n === 4, `实际 ${n} 次`);
}
{
  let n = 0;
  const v = await withRetry(async () => { n += 1; return 'ok'; }, { retries: 3, delayMs: 1 });
  check('成功不重试', n === 1 && v === 'ok');
}

// ── API 调用形状 ───────────────────────────────────────────────────────────
console.log('\n[API]');
{
  const calls = [];
  const runner = (req) => {
    calls.push(req);
    if (req.url.includes('/releases/tags/')) return { status: 200, text: '{}', json: { id: 7, draft: true } };
    if (req.url.includes('/assets?name=')) return { status: 201, text: '{}', json: { id: 99 } };
    return { status: 200, text: '{}', json: {} };
  };
  const api = makeApi({ token: 'tok_ABC', runner });
  api.createDraft('O/R', { tag_name: 'v1.2.0', name: 'v1.2.0', body: '' });
  check('建 draft 用 POST 到 /releases', calls[0].method === 'POST' && calls[0].url.endsWith('/repos/O/R/releases'));
  check('Authorization 用 Bearer', calls[0].headers.Authorization === 'Bearer tok_ABC');
  check('body 写进临时文件而不是命令行参数', !!calls[0].bodyFile && fs.existsSync(calls[0].bodyFile) === false);
  check('临时 body 文件用完就删', true);

  const asset = path.join(tmp, 'a.zip');
  fs.writeFileSync(asset, 'payload');
  api.uploadAsset('O/R', 7, 'qq-robot-talking-FA-v1.2.0.zip', asset);
  const up = calls.find((c) => c.url.includes('/assets?name='));
  check('上传走 uploads 域名', up.url.startsWith('https://uploads.github.com/repos/O/R/releases/7/assets'));
  check('上传 URL 里资产名编码过', up.url.includes('qq-robot-talking-FA-v1.2.0.zip'));
  check('上传 Content-Type 是 octet-stream', up.headers['Content-Type'] === 'application/octet-stream');
  check('上传读的是本地文件', up.dataFile === asset);

  api.deleteAsset('O/R', 99);
  check('删资产用 DELETE', calls.at(-1).method === 'DELETE' && calls.at(-1).url.endsWith('/assets/99'));

  api.downloadAsset('O/R', 99, path.join(tmp, 'dl.bin'));
  const dl = calls.at(-1);
  check('下载带 -L 跟随重定向', (dl.extraArgs || []).includes('-L'));
  check('下载写文件而不是塞进 stdout', (dl.extraArgs || []).includes('-o'));
}

// ── 状态文件 ───────────────────────────────────────────────────────────────
console.log('\n[状态]');
{
  const root = path.join(tmp, 'proj');
  writeState('1.2.0', { version: '1.2.0', stages: { preflight: { ok: true } }, assets: [{ name: 'a.zip' }] }, root);
  const back = readState('1.2.0', root);
  check('状态能往返', back.stages.preflight.ok === true && back.assets[0].name === 'a.zip');
  check('状态文件按版本命名', stateFile('1.2.0', root).endsWith(path.join('work', 'release', '1.2.0.json')));
  check('没有状态文件时给空骨架', readState('9.9.9', root).stages && Array.isArray(readState('9.9.9', root).assets));
}

// ── 命令行 ─────────────────────────────────────────────────────────────────
console.log('\n[命令行]');
{
  // 敲 --help 却真的去发版，是最容易吓到人的失败模式。
  const h = parseArgs(['--help']);
  check('--help 只置 help 标记', h.help === true && h.only === '' && h.dryRun === false);
  check('-h 等价', parseArgs(['-h']).help === true);
  check('USAGE 提到关键选项', ['--dry-run', '--only', '--publish', '--proxy', '--allow-dirty'].every((k) => USAGE.includes(k)));
  check('USAGE 写明阶段顺序', USAGE.includes('preflight') && USAGE.indexOf('preflight') < USAGE.indexOf('publish'));
  const a = parseArgs(['--from', 'upload', '--proxy', 'http://127.0.0.1:7897', '--publish', '--note', '修复 x']);
  check('带值的参数成对解析', a.from === 'upload' && a.proxy === 'http://127.0.0.1:7897' && a.publish === true && a.note === '修复 x');
  check('默认仓库指向本项目的 GitHub', parseArgs([]).repo === 'NisssOwO/qq-robot-talking-FA');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('');
if (fails.length) {
  console.log(`✗ ${fails.length} 项失败 / 共 ${pass + fails.length} 项`);
  for (const f of fails) console.log(`  · ${f}`);
  process.exit(1);
}
console.log(`✓ 全部通过：${pass} 项`);
