#!/usr/bin/env node
// P8 补丁台帐的测试。
//
// 三件事分开测，全部在临时目录里造 fixture，不碰真实源码：
//   1. snapshot：标记能不能正确配对、坏标记会不会当场报错、人工写的 title/why 会不会被覆盖
//   2. check：四种坏情况（缺台帐 / 标记消失 / 内容被改 / 无法唯一定位）各报一条
//   3. revert：定位必须恰好一次、删完不许留下不成对的标记、备份要留、不能把文件改坏
//
// 这套机制的失败模式是「悄悄失效」：标记还在、内容早被改了，台帐却仍然显示 ok。
// 所以负面用例比正面用例更重要。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectBlocks, buildLedger } from './patch-snapshot.mjs';
import { checkLedger } from './patch-check.mjs';
import { planRevert, applyRevert } from './patch-revert.mjs';

let pass = 0;
const fails = [];
function check(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fails.push(name + (extra ? ` — ${extra}` : ''));
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}
function throwsWith(fn, needle) {
  try {
    fn();
    return false;
  } catch (error) {
    return String(error.message).includes(needle);
  }
}

/** 在临时目录里搭一个最小的项目骨架：src/ + work/patches/ */
function sandbox(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-patch-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'patches'), { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return root;
}
const write = (root, rel, body) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body, 'utf8');
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ── 1. snapshot ────────────────────────────────────────────────────────────
console.log('\n[snapshot]');
{
  const root = sandbox({
    'src/a.js': [
      'const keep = 1;',
      '// [qqbot-patch:demo] begin',
      'const added = 2;',
      '// [qqbot-patch:demo] end',
      'const tail = 3;',
      '',
    ].join('\n'),
  });
  const blocks = collectBlocks({ root });
  const demo = blocks.get('demo') ?? [];
  check('一对标记圈出一块', demo.length === 1);
  check('行号含标记行本身（2-4）', demo[0]?.start === 2 && demo[0]?.end === 4, JSON.stringify(demo[0]));
  check('块原文含 begin/end 行', demo[0]?.text.startsWith('// [qqbot-patch:demo] begin') && demo[0]?.text.endsWith('end'));
  check('块原文不含块外的行', !demo[0]?.text.includes('const keep'));
}
{
  const root = sandbox({
    'src/a.js': '// [qqbot-patch:x] begin\n1\n// [qqbot-patch:x] end\n',
    'src/b.js': '// [qqbot-patch:x] begin\n2\n// [qqbot-patch:x] end\n',
  });
  const blocks = collectBlocks({ root });
  check('同一 id 跨文件收集成两块', (blocks.get('x') ?? []).length === 2);
}
{
  const root = sandbox({ 'src/a.js': '// [qqbot-patch:dup] begin\n// [qqbot-patch:dup] begin\n// [qqbot-patch:dup] end\n' });
  check('begin 重复当场报错', throwsWith(() => collectBlocks({ root }), 'begin 重复'));
}
{
  const root = sandbox({ 'src/a.js': '// [qqbot-patch:orphan] end\n' });
  check('end 没有 begin 当场报错', throwsWith(() => collectBlocks({ root }), '没有对应的 begin'));
}
{
  const root = sandbox({ 'src/a.js': '// [qqbot-patch:half] begin\nlet a = 1;\n' });
  check('begin 没有 end 当场报错', throwsWith(() => collectBlocks({ root }), '没有对应的 end'));
}
{
  const root = sandbox({
    'src/a.txt': '// [qqbot-patch:txt] begin\n1\n// [qqbot-patch:txt] end\n',
    'app/ui.html': '<!-- [qqbot-patch:html] begin -->\n<div></div>\n<!-- [qqbot-patch:html] end -->\n',
  });
  const blocks = collectBlocks({ root, dirs: ['src', 'app'] });
  check('.txt 不参与扫描', !blocks.has('txt'));
  check('HTML 注释形式能识别', (blocks.get('html') ?? []).length === 1);
}
{
  const root = sandbox({
    'src/a.js': '// [qqbot-patch:demo] begin\nconst added = 2;\n// [qqbot-patch:demo] end\n',
    'work/patches/demo.json': JSON.stringify({ id: 'demo', title: '旧标题', why: '旧理由', replaces: ['某处'], files: [] }),
  });
  const ledger = buildLedger({ root });
  const demo = ledger.find((x) => x.id === 'demo');
  check('刷新台帐保留 title', demo?.title === '旧标题');
  check('刷新台帐保留 why', demo?.why === '旧理由');
  check('刷新台帐保留 replaces', Array.isArray(demo?.replaces) && demo.replaces[0] === '某处');
  check('刷新台帐更新块', demo?.files?.[0]?.blocks?.length === 1);
}

// ── 2. check ───────────────────────────────────────────────────────────────
console.log('\n[check]');
function goodSandbox() {
  const body = '// [qqbot-patch:demo] begin\nconst added = 2;\n// [qqbot-patch:demo] end\n';
  const root = sandbox({ 'src/a.js': body });
  const ledger = buildLedger({ root });
  for (const item of ledger) write(root, `work/patches/${item.id}.json`, JSON.stringify(item, null, 2));
  return root;
}
{
  const root = goodSandbox();
  const { rows, problems } = checkLedger({ root });
  check('全对时没有问题', problems.length === 0, problems.join(' | '));
  check('全对时状态 ok', rows.every((r) => r.status === 'ok'));
  check('全对时逐字一致计数正确', rows[0]?.ok === 1 && rows[0]?.bad === 0);
}
{
  const root = sandbox({ 'src/a.js': '// [qqbot-patch:demo] begin\n1\n// [qqbot-patch:demo] end\n' });
  const { problems } = checkLedger({ root });
  check('代码有新标记但没台帐 → 报缺台帐', problems.some((p) => p.includes('不存在')));
}
{
  const root = goodSandbox();
  write(root, 'src/a.js', '// 标记被上游覆盖了\n');
  const { problems, rows } = checkLedger({ root });
  check('台帐有但标记消失 → 报标记消失', problems.some((p) => p.includes('找不到这个标记')));
  check('标记消失时状态是「标记消失」', rows[0]?.status === '标记消失');
}
{
  const root = goodSandbox();
  // 标记还在，块内被改了一个字符——这正是这套机制要抓的情况
  write(root, 'src/a.js', '// [qqbot-patch:demo] begin\nconst added = 2 ;\n// [qqbot-patch:demo] end\n');
  const { problems, rows } = checkLedger({ root });
  check('块内改一个字符 → 报对不上', problems.some((p) => p.includes('对不上了')));
  check('内容变了时状态是「内容变了」', rows[0]?.status === '内容变了');
}
{
  const root = goodSandbox();
  const dup = '// [qqbot-patch:demo] begin\nconst added = 2;\n// [qqbot-patch:demo] end\n';
  // 第二份完全相同的块放在注释里：标记不重复，但原文重复 → 无法唯一定位
  write(root, 'src/a.js', `${dup}/*\n${dup}*/\n`);
  const { problems } = checkLedger({ root });
  check('原文出现两次 → 报无法唯一定位', problems.some((p) => p.includes('无法唯一定位')));
}

// ── 3. revert ──────────────────────────────────────────────────────────────
console.log('\n[revert]');
{
  const root = goodSandbox();
  const { plan, failures, notes } = planRevert({ root, ids: ['demo'] });
  check('正常定位时没有 failures', failures.length === 0, failures.join(' | '));
  check('计划包含被标记的文件', plan.has('src/a.js'));
  check('删除行数等于块行数', plan.get('src/a.js')?.del.size === 3);
  check('notes 里有行号说明', notes[0]?.includes('第 1-3 行'));
}
{
  const root = goodSandbox();
  write(root, 'src/a.js', '// [qqbot-patch:demo] begin\nconst added = 3;\n// [qqbot-patch:demo] end\n');
  const { failures } = planRevert({ root, ids: ['demo'] });
  check('原文被改过 → 命中 0 次并放弃', failures.some((f) => f.includes('命中 0 次')));
}
{
  // 台帐里的块只覆盖 begin 行：删掉后会留下孤立的 end，必须拒绝
  const root = sandbox({
    'src/a.js': '// [qqbot-patch:demo] begin\nconst added = 2;\n// [qqbot-patch:demo] end\n',
    'work/patches/demo.json': JSON.stringify({
      id: 'demo',
      files: [{ path: 'src/a.js', blocks: [{ start: 1, end: 1, text: '// [qqbot-patch:demo] begin' }] }],
    }),
  });
  const { failures } = planRevert({ root, ids: ['demo'] });
  check('删完标记不成对 → 拒绝', failures.some((f) => f.includes('不成对')), failures.join(' | '));
}
{
  const root = sandbox({
    'src/a.js': [
      'const a = 1;',
      '// [qqbot-patch:demo] begin',
      'const added = 2;',
      '// [qqbot-patch:demo] end',
      '',
      '',
      'const b = 3;',
      '',
    ].join('\n'),
  });
  const ledger = buildLedger({ root });
  write(root, 'work/patches/demo.json', JSON.stringify(ledger[0], null, 2));
  const backupDir = path.join(root, 'work', 'backups', 'test-run');
  const { plan } = planRevert({ root, ids: ['demo'] });
  const before = read(root, 'src/a.js');
  const { written } = applyRevert({ root, plan, backupDir });
  const after = read(root, 'src/a.js');
  check('applyRevert 返回被写的文件', written.includes('src/a.js'));
  check('删除后文件里不再有该补丁标记', !after.includes('qqbot-patch:demo'));
  check('删除后保留块外的代码', after.includes('const a = 1;') && after.includes('const b = 3;'));
  check('删块留下的连续空行被压成一个', !/\n\n\n/.test(after), JSON.stringify(after));
  check('备份文件内容等于原文', read(root, 'work/backups/test-run/src__a.js') === before);
}

// ── 汇总 ───────────────────────────────────────────────────────────────────
console.log('');
if (fails.length) {
  console.log(`✗ ${fails.length} 项失败 / 共 ${pass + fails.length} 项`);
  for (const f of fails) console.log(`  · ${f}`);
  process.exit(1);
}
console.log(`✓ 全部通过：${pass} 项`);
