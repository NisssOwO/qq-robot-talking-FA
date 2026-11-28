// 演练：把所有补丁块从一份**副本**里删掉，然后对副本跑 node --check。
// 目的：确认 21 块删完以后，源码仍然是合法语法（删块不会截断函数、不会留下半个表达式）。
// 不碰真实源码：副本放临时目录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planRevert, applyRevert } from '../scripts/patch-revert.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-revert-drill-'));
for (const dir of ['src', 'app']) {
  fs.cpSync(path.join(ROOT, dir), path.join(tmp, dir), { recursive: true });
}

const ids = fs.readdirSync(path.join(ROOT, 'work', 'patches'))
  .filter((n) => n.endsWith('.json'))
  .map((n) => n.replace(/\.json$/, ''))
  .sort();
const { plan, failures, notes } = planRevert({ root: tmp, patchDir: path.join(ROOT, 'work', 'patches'), ids });
if (failures.length) {
  console.error('✗ 演练定位失败：');
  for (const f of failures) console.error('  · ' + f);
  process.exit(1);
}
console.log(`定位 ${plan.size} 个文件，共删 ${[...plan.values()].reduce((n, s) => n + s.del.size, 0)} 行`);
const { backupDir } = applyRevert({ root: tmp, plan, backupDir: path.join(tmp, '_backup') });
console.log(`备份 → ${path.relative(tmp, backupDir)}`);

let bad = 0;
for (const [rel] of plan) {
  if (!/\.(mjs|js|cjs)$/.test(rel)) continue;
  try {
    execFileSync(NODE, ['--check', path.join(tmp, rel)], { stdio: 'pipe' });
    console.log(`  ✓ ${rel} 语法正常`);
  } catch (error) {
    bad += 1;
    console.log(`  ✗ ${rel} 语法坏了：${String(error.stderr || error.message).slice(0, 400)}`);
  }
}
// 全副本再扫一遍有没有残留标记
const MARKER = /\[qqbot-patch:[a-z0-9][a-z0-9-]*\]/;
const leftover = [];
for (const dir of ['src', 'app']) {
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (!/\.(mjs|js|cjs|html)$/.test(e.name)) continue;
      const text = fs.readFileSync(full, 'utf8');
      text.split('\n').forEach((line, i) => {
        if (MARKER.test(line)) leftover.push(`${path.relative(tmp, full)}:${i + 1}`);
      });
    }
  };
  walk(path.join(tmp, dir));
}
if (leftover.length) {
  bad += 1;
  console.log(`  ✗ 还有 ${leftover.length} 处标记没删掉：${leftover.slice(0, 5).join(', ')}`);
} else {
  console.log('  ✓ 副本里没有残留标记');
}
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
