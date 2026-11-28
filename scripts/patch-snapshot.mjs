#!/usr/bin/env node
// 补丁台帐生成器（P8）
//
// 源码里的每个手工改动块用一对标记圈起来：
//   // [qqbot-patch:<id>] begin
//   ...（本项目相对上游新增的代码）
//   // [qqbot-patch:<id>] end
// HTML 里用 <!-- [qqbot-patch:<id>] begin -->。
//
// 本脚本扫描这些标记，把**标记行连同块内的原文**抄进 work/patches/<id>.json。
// 台帐是给两个用途的：patch-check 对账（哪块被上游覆盖了）、patch-revert 删块还原
// （上游发了新版，不想要某个补丁了）。
//
// 只覆盖「整块新增」。改写现有行为的地方（例如把某个函数的判定换成另一套）不在这里
// 表达 —— 那种回退要连着上下文一起看，写进台帐的 replaces 字段做说明，实际回退靠 git。
//
// 用法：node scripts/patch-snapshot.mjs [--write]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PATCH_DIR = path.join(ROOT, 'work', 'patches');
const SCAN_DIRS = ['src', 'app'];
const EXTS = new Set(['.js', '.mjs', '.cjs', '.html']);
const MARKER = /\[qqbot-patch:([a-z0-9][a-z0-9-]*)\]\s*(begin|end)/;

function walk(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      walk(full, out);
    } else if (EXTS.has(path.extname(e.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 扫描所有源文件，按 id 收集块。
 * @param {{root?: string, dirs?: string[]}} [options] root/dirs 可注入，测试用临时目录
 * @returns {Map<string, Array<{path: string, start: number, end: number, text: string}>>}
 *   start/end 是 1-based 行号（含标记行本身）
 */
export function collectBlocks(options = {}) {
  const root = options.root ?? ROOT;
  const dirs = options.dirs ?? SCAN_DIRS;
  const result = new Map();
  const files = dirs.flatMap((d) => walk(path.isAbsolute(d) ? d : path.join(root, d)));
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    const open = new Map(); // id -> 起始行号（1-based）
    lines.forEach((line, i) => {
      const m = MARKER.exec(line);
      if (!m) return;
      const id = m[1];
      const kind = m[2];
      const lineNo = i + 1;
      if (kind === 'begin') {
        if (open.has(id)) {
          throw new Error(`${rel}:${lineNo} 补丁 ${id} 的 begin 重复（上一个在 ${open.get(id)} 行）`);
        }
        open.set(id, lineNo);
        return;
      }
      // end
      if (!open.has(id)) {
        throw new Error(`${rel}:${lineNo} 补丁 ${id} 的 end 没有对应的 begin`);
      }
      const start = open.get(id);
      open.delete(id);
      if (!result.has(id)) result.set(id, []);
      result.get(id).push({
        path: rel,
        start,
        end: lineNo,
        text: lines.slice(start - 1, lineNo).join('\n')
      });
    });
    for (const [id, start] of open) {
      throw new Error(`${rel}:${start} 补丁 ${id} 的 begin 没有对应的 end`);
    }
  }
  return result;
}

/** 已有的台帐（保留人工写的 title/why/replaces，只更新块） */
function readExisting(patchDir) {
  const map = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync(patchDir);
  } catch {
    return map;
  }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(patchDir, name), 'utf8'));
      if (data?.id) map.set(data.id, data);
    } catch { /* 坏文件让 patch-check 去报 */ }
  }
  return map;
}

export function buildLedger(options = {}) {
  const root = options.root ?? ROOT;
  const patchDir = options.patchDir ?? path.join(root, 'work', 'patches');
  const blocks = collectBlocks(options);
  const existing = readExisting(patchDir);
  const ids = new Set([...blocks.keys(), ...existing.keys()]);
  const ledger = [];
  for (const id of [...ids].sort()) {
    const old = existing.get(id) ?? {};
    const list = blocks.get(id) ?? [];
    const byFile = new Map();
    for (const b of list) {
      if (!byFile.has(b.path)) byFile.set(b.path, []);
      byFile.get(b.path).push({ start: b.start, end: b.end, text: b.text });
    }
    ledger.push({
      id,
      title: old.title ?? '',
      why: old.why ?? '',
      createdAt: old.createdAt ?? '',
      files: [...byFile.entries()].map(([p, items]) => ({ path: p, blocks: items })),
      replaces: Array.isArray(old.replaces) ? old.replaces : []
    });
  }
  return ledger;
}

function main() {
  const write = process.argv.includes('--write');
  let ledger;
  try {
    ledger = buildLedger();
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  }
  if (!ledger.length) {
    console.log('没有找到任何 [qqbot-patch:...] 标记。');
    return;
  }
  for (const item of ledger) {
    const total = item.files.reduce((n, f) => n + f.blocks.length, 0);
    const lines = item.files.reduce((n, f) => n + f.blocks.reduce((k, b) => k + b.text.split('\n').length, 0), 0);
    console.log(`${item.id}  ${total} 块 / ${item.files.length} 文件 / ${lines} 行`);
  }
  if (!write) {
    console.log('\n（只打印，加 --write 写入 work/patches/）');
    return;
  }
  fs.mkdirSync(PATCH_DIR, { recursive: true });
  for (const item of ledger) {
    const file = path.join(PATCH_DIR, `${item.id}.json`);
    fs.writeFileSync(file, JSON.stringify(item, null, 2) + '\n', 'utf8');
  }
  console.log(`\n已写入 ${ledger.length} 份台帐 → ${path.relative(ROOT, PATCH_DIR)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
