#!/usr/bin/env node
// 补丁台帐对账（P8）
//
// 回答三个问题：
//   1. 代码里的标记，台帐里有没有？（新增了补丁却忘了归档）
//   2. 台帐里的补丁，代码里还在不在？（上游覆盖 / 被误删）
//   3. 台帐记的那段原文，是否还**逐字**在文件里？（标记还在但内容被改过 —— 这才是最阴的一种）
//
// 第 3 条是这套机制真正的价值：只有标记没有内容校验，标记会变成一句自我安慰的注释。
//
// 用法：node scripts/patch-check.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectBlocks } from './patch-snapshot.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const norm = (s) => String(s ?? '').replace(/\r\n/g, '\n');

function readLedger(patchDir) {
  const map = new Map();
  let names = [];
  try {
    names = fs.readdirSync(patchDir).filter((n) => n.endsWith('.json'));
  } catch {
    return map;
  }
  for (const name of names) {
    const full = path.join(patchDir, name);
    try {
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (!data?.id) {
        map.set(`?${name}`, { error: '缺少 id 字段' });
        continue;
      }
      map.set(data.id, data);
    } catch (error) {
      map.set(`?${name}`, { error: `JSON 解析失败：${error.message}` });
    }
  }
  return map;
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let n = 0;
  let i = 0;
  for (;;) {
    const at = haystack.indexOf(needle, i);
    if (at < 0) return n;
    n += 1;
    i = at + needle.length;
  }
}

function main() {
  const { rows, problems } = checkLedger();
  const pad = (s, n) => String(s).padEnd(n);
  console.log(`${pad('补丁', 30)}${pad('代码块', 8)}${pad('台帐块', 8)}${pad('逐字一致', 10)}${pad('有问题', 8)}状态`);
  for (const r of rows) {
    console.log(`${pad(r.id, 30)}${pad(r.code, 8)}${pad(r.ledger, 8)}${pad(r.ok, 10)}${pad(r.bad, 8)}${r.status}`);
  }
  console.log('');
  if (!rows.length) {
    console.log('没有补丁标记，也没有台帐。');
    return;
  }
  if (problems.length) {
    console.log(`✗ ${problems.length} 个问题：`);
    for (const p of problems) console.log(`  · ${p}`);
    process.exit(1);
  }
  const totalBlocks = rows.reduce((n, r) => n + r.ledger, 0);
  console.log(`✓ 全部对上：${rows.length} 个补丁 / ${totalBlocks} 块，逐字一致。`);
}

/** 对账本体。root 可注入，测试可以指向临时目录造各种坏情况。 */
export function checkLedger(options = {}) {
  const root = options.root ?? ROOT;
  const patchDir = options.patchDir ?? path.join(root, 'work', 'patches');
  let codeBlocks;
  try {
    codeBlocks = collectBlocks(options);
  } catch (error) {
    throw new Error(`源码标记有问题：${error.message}`);
  }
  const ledger = readLedger(patchDir);
  const fileCache = new Map();
  const readFile = (rel) => {
    if (!fileCache.has(rel)) {
      try {
        fileCache.set(rel, norm(fs.readFileSync(path.join(root, rel), 'utf8')));
      } catch {
        fileCache.set(rel, null);
      }
    }
    return fileCache.get(rel);
  };

  const rows = [];
  const problems = [];
  const ids = new Set([...codeBlocks.keys(), ...ledger.keys()]);

  for (const id of [...ids].sort()) {
    if (id.startsWith('?')) {
      problems.push(`${id.slice(1)}：${ledger.get(id).error}`);
      continue;
    }
    const inCode = codeBlocks.get(id) ?? [];
    const entry = ledger.get(id);
    if (!entry) {
      problems.push(`${id}：代码里有标记，但 work/patches/${id}.json 不存在（先跑 patch-snapshot --write）`);
      rows.push({ id, code: inCode.length, ledger: 0, ok: 0, bad: 0, status: '缺台帐' });
      continue;
    }
    const blocks = (entry.files ?? []).flatMap((f) => (f.blocks ?? []).map((b) => ({ ...b, path: f.path })));
    if (!inCode.length) {
      problems.push(`${id}：台帐里有，但代码里已经找不到这个标记（被上游覆盖或被误删？）`);
      rows.push({ id, code: 0, ledger: blocks.length, ok: 0, bad: blocks.length, status: '标记消失' });
      continue;
    }
    let ok = 0;
    let bad = 0;
    for (const b of blocks) {
      const content = readFile(b.path);
      if (content == null) {
        bad += 1;
        problems.push(`${id}：台帐里的文件 ${b.path} 读不到`);
        continue;
      }
      const hits = countOccurrences(content, norm(b.text));
      if (hits === 1) ok += 1;
      else if (hits === 0) {
        bad += 1;
        problems.push(`${id}：${b.path} 第 ${b.start}-${b.end} 行那段原文已经对不上了（被改过？跑 patch-snapshot --write 刷新台帐）`);
      } else {
        bad += 1;
        problems.push(`${id}：${b.path} 那段原文出现了 ${hits} 次，无法唯一定位`);
      }
    }
    rows.push({ id, code: inCode.length, ledger: blocks.length, ok, bad, status: bad ? '内容变了' : 'ok' });
  }
  return { rows, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
