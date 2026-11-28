#!/usr/bin/env node
// 补丁还原（P8）—— 只做「整块删除」这一件事。
//
// 场景：上游发了新版，你想把某个补丁整个丢掉，或者想看清某块改动到底做了什么。
// 默认 dry-run，只打印会删掉哪几段；加 --write 才落地，并且先备份原文件。
//
// 纪律（抄自 hooks-deny.js 的反向替换）：
//   · 每段原文必须**逐字**命中，且只能命中一次；命中不到或命中多处就整批放弃，不做半截操作。
//   · 删完检查标记是否还成对：不把源码改成「有 begin 没 end」的半坏状态。
//
// 用法：
//   node scripts/patch-revert.mjs --id p7-wake-ledger            # 看看会删什么
//   node scripts/patch-revert.mjs --id p7-wake-ledger --write    # 真的删
//   node scripts/patch-revert.mjs --all                          # 所有补丁（仍然 dry-run）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const norm = (s) => String(s ?? '').replace(/\r\n/g, '\n');
const BEGIN_RE = /\[qqbot-patch:[a-z0-9-]+\]\s*begin/;
const END_RE = /\[qqbot-patch:[a-z0-9-]+\]\s*end/;

/**
 * 找出每段要删的行。任一失败则整个 plan 作废（failures 非空时调用方必须放弃）。
 * @param {{root?: string, patchDir?: string, ids: string[]}} options
 * @returns {{plan: Map<string, {lines: string[], del: Set<number>}>, failures: string[], notes: string[]}}
 */
export function planRevert(options = {}) {
  const root = options.root ?? ROOT;
  const patchDir = options.patchDir ?? path.join(root, 'work', 'patches');
  const plan = new Map();
  const failures = [];
  const notes = [];

  for (const id of options.ids ?? []) {
    const file = path.join(patchDir, `${id}.json`);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      failures.push(`${id}：读不到台帐（${error.message}）`);
      continue;
    }
    const blocks = (data.files ?? []).flatMap((f) => (f.blocks ?? []).map((b) => ({ path: String(f.path), text: norm(b.text) })));
    if (!blocks.length) {
      failures.push(`${id}：台帐里没有块`);
      continue;
    }
    for (const b of blocks) {
      const full = path.join(root, b.path);
      let raw;
      try {
        raw = fs.readFileSync(full, 'utf8');
      } catch (error) {
        failures.push(`${id}：读不到 ${b.path}（${error.message}）`);
        continue;
      }
      if (!plan.has(b.path)) plan.set(b.path, { lines: norm(raw).split('\n'), del: new Set() });
      const slot = plan.get(b.path);
      const blockLines = b.text.split('\n');
      const hits = [];
      for (let i = 0; i + blockLines.length <= slot.lines.length; i += 1) {
        let same = true;
        for (let k = 0; k < blockLines.length; k += 1) {
          if (slot.lines[i + k] !== blockLines[k]) { same = false; break; }
        }
        if (same) hits.push(i);
      }
      if (hits.length !== 1) {
        failures.push(`${id}：${b.path} 那段原文命中 ${hits.length} 次（必须恰好 1 次，可能已被改过）`);
        continue;
      }
      for (let k = 0; k < blockLines.length; k += 1) slot.del.add(hits[0] + k);
      notes.push(`将删除 ${b.path} 第 ${hits[0] + 1}-${hits[0] + blockLines.length} 行（${id}，${blockLines.length} 行）`);
    }
  }

  // 删完不能留下孤立的 begin / end
  for (const [rel, slot] of plan) {
    const keep = slot.lines.filter((_, i) => !slot.del.has(i));
    const begins = keep.filter((l) => BEGIN_RE.test(l)).length;
    const ends = keep.filter((l) => END_RE.test(l)).length;
    if (begins !== ends) {
      failures.push(`${rel}：删完标记不成对（begin=${begins} end=${ends}），不写半坏的文件`);
    }
  }
  return { plan, failures, notes };
}

/** 记账 + 压缩因删块留下的连续空行，然后落盘。 */
export function applyRevert(options = {}) {
  const root = options.root ?? ROOT;
  const backupDir = options.backupDir ?? path.join(root, 'work', 'backups', `patch-revert-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(backupDir, { recursive: true });
  const written = [];
  for (const [rel, slot] of options.plan) {
    const full = path.join(root, rel);
    const raw = fs.readFileSync(full, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    fs.writeFileSync(path.join(backupDir, rel.replace(/[\\/]/g, '__')), raw, 'utf8');
    const keep = slot.lines.filter((_, i) => !slot.del.has(i));
    const squeezed = [];
    for (const line of keep) {
      if (line.trim() === '' && squeezed.length && squeezed[squeezed.length - 1].trim() === '') continue;
      squeezed.push(line);
    }
    fs.writeFileSync(full, squeezed.join(eol), 'utf8');
    written.push(rel);
  }
  return { backupDir, written };
}

function parseArgs(argv) {
  const out = { id: '', all: false, write: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--write') out.write = true;
    else if (a === '--all') out.all = true;
    else if (a === '--id') out.id = String(argv[++i] ?? '').trim();
    else if (a.startsWith('--id=')) out.id = a.slice(5).trim();
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.id && !args.all) {
    console.error('用法：node scripts/patch-revert.mjs --id <补丁id> [--write]  或  --all');
    process.exit(2);
  }
  const ids = args.all
    ? fs.readdirSync(path.join(ROOT, 'work', 'patches')).filter((n) => n.endsWith('.json')).map((n) => n.replace(/\.json$/, '')).sort()
    : [args.id];

  const { plan, failures, notes } = planRevert({ ids });
  if (failures.length) {
    console.error('✗ 有块定位失败，整批放弃（没有改动任何文件）：');
    for (const f of failures) console.error(`  · ${f}`);
    process.exit(1);
  }
  if (!plan.size) {
    console.log('没有可删除的块。');
    return;
  }
  for (const n of notes) console.log(n);
  for (const [rel, slot] of plan) {
    console.log(`${rel}：${slot.lines.length} 行 → ${slot.lines.length - slot.del.size} 行（删 ${slot.del.size}）`);
  }
  if (!args.write) {
    console.log('\n（dry-run，没有改动文件；加 --write 执行）');
    return;
  }
  const { backupDir, written } = applyRevert({ plan });
  for (const rel of written) console.log(`已还原 ${rel}`);
  console.log(`\n备份在 ${path.relative(ROOT, backupDir)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
