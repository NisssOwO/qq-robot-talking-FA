#!/usr/bin/env node
// 发版（P9）：把一个版本从本地推到 GitHub Release，每一步都能单独重跑、失败能说清哪一步。
//
// 为什么要这个脚本：v1.2.0 是手工发出去的——`git credential fill` 取令牌、PowerShell 拼 curl、
// 手动加代理、手动改资产名，中间任何一步失败都只剩一屏输出，重试时还得猜「哪些已经做过了」。
//
// 七个阶段，顺序有讲究：
//   preflight  本地体检（版本号一致、工作区干净、资产存在、算 SHA256）——不联网
//   token      取令牌（git credential fill）——不联网
//   tag        打 tag 并推上去
//   draft      先建 **draft** release（此时对外不可见）
//   upload     逐个传资产（可续：已传过的按 SHA256 跳过）
//   verify     把资产**下载回来**算 SHA256 跟本地比
//   publish     全部校验通过才把 draft 转正
//
// 跟原 TODO 的顺序差异：原写法是「传资产 → 建 release」，但 GitHub 的资产必须挂在 release 上。
// 用 draft 就同时满足「先传后发」和「出错不对外」：draft 阶段怎么崩，外面都看不到。
//
// 用法：
//   node scripts/release.mjs                          # 从 preflight 跑到 publish 之前（不发出去）
//   node scripts/release.mjs --dry-run                # 只打印会做什么，一个请求都不发
//   node scripts/release.mjs --only upload            # 只跑某一步
//   node scripts/release.mjs --from draft             # 从某一步开始跑到底
//   node scripts/release.mjs --publish                # 真的转正（默认不转正）
//   node scripts/release.mjs --version 1.2.1          # 覆盖版本号（默认读 package.json）
//   node scripts/release.mjs --proxy http://127.0.0.1:7897
//   node scripts/release.mjs --assets a.zip,b.exe     # 覆盖要传的文件（默认 setup.exe + zip）
//   node scripts/release.mjs --note "这一版改了什么"   # 不填就从 CHANGELOG.md 里找

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const STAGES = ['preflight', 'token', 'tag', 'draft', 'upload', 'verify', 'publish'];

/** 资产名的硬规则：GitHub 在 release 资产名里遇到中文会弄坏文件名（v1.2.0 踩过）。 */
export function isAsciiAssetName(name) {
  return /^[A-Za-z0-9._+-]+$/.test(String(name ?? ''));
}

/**
 * 默认两个资产。
 * 本地是打包器产出的中文名（`dist\QQ聊天机器人-1.2.0-setup.exe`），
 * 远端必须是 ASCII（`qq-robot-talking-FA-1.2.0-setup.exe`）—— v1.2.0 那次就是
 * 中文名传上去被 GitHub 弄坏了。这个映射是脚本存在的主要理由之一。
 */
export function defaultAssetSpecs(version) {
  return [
    { kind: 'installer', localPath: path.join(ROOT, 'dist', `QQ聊天机器人-${version}-setup.exe`), name: `qq-robot-talking-FA-${version}-setup.exe` },
    { kind: 'zip', localPath: path.join(ROOT, 'dist', `QQ聊天机器人-${version}.zip`), name: `qq-robot-talking-FA-v${version}.zip` },
  ];
}

/** 人看的大小：小文件别显示成 0 MB。 */
export function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round((n / 1024 / 1024) * 10) / 10} MB`;
}

export function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/** 版本号三处要一致：package.json、dist 里的 VERSION、tag。 */
export function checkVersions({ pkgVersion, distVersion, tagName }) {
  const problems = [];
  if (!pkgVersion) problems.push('package.json 里没有 version');
  if (!distVersion) problems.push('dist/qq-bot/VERSION 不存在或为空（先跑一次打包）');
  else if (pkgVersion && distVersion !== pkgVersion) {
    problems.push(`版本号不一致：package.json=${pkgVersion}，dist/qq-bot/VERSION=${distVersion}`);
  }
  const expected = pkgVersion ? `v${pkgVersion}` : '';
  if (tagName && expected && tagName !== expected) {
    problems.push(`tag 名对不上：给的是 ${tagName}，按版本应该是 ${expected}`);
  }
  return { ok: problems.length === 0, problems };
}

/** 预检资产：是否存在、名字是否 ASCII、多大、SHA256。缺文件是**阻塞**问题，不是警告。 */
export function planAssets(specs) {
  return specs.map((s) => {
    const exists = fs.existsSync(s.localPath);
    const size = exists ? fs.statSync(s.localPath).size : 0;
    return {
      kind: s.kind,
      localPath: s.localPath,
      name: s.name,
      exists,
      size,
      sizeMb: Math.round((size / 1024 / 1024) * 10) / 10,
      sizeText: formatSize(size),
      ascii: isAsciiAssetName(s.name),
      sha256: exists ? sha256File(s.localPath) : '',
    };
  });
}

/** 从 CHANGELOG.md 里抠某个版本的段落；抠不到返回空串（不编内容）。 */
export function changelogSection(text, version) {
  const lines = String(text ?? '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,3}\s/.test(l) && l.includes(version));
  if (start < 0) return '';
  const level = (lines[start].match(/^#+/) || ['#'])[0].length;
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = lines[i].match(/^(#+)\s/);
    if (m && m[1].length <= level) break;
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

/** 每个阶段失败时该告诉人什么：哪一步、什么原因、下一步做什么。 */
export function failureHint(stage, error) {
  const msg = String(error?.message ?? error ?? '');
  const status = Number(error?.status ?? 0);
  if (stage === 'preflight') {
    if (/不一致/.test(msg)) return '先把 package.json 和 dist/qq-bot/VERSION 改成同一个版本，再重跑打包。';
    if (/不存在|为空/.test(msg)) return '先跑 node scripts/build-installer.mjs 生成安装包和 zip。';
    if (/未提交改动/.test(msg)) return '先 commit（或确认这次改动不随发布走，加 --allow-dirty 跳过这项检查）。';
    return '本地体检没过，按上面每条改完重跑 --only preflight。';
  }
  if (stage === 'token') return '跑 git credential approve 或手动配一次 https://github.com 的 PAT（scope 要 repo）。';
  if (stage === 'tag') return '检查 tag 是否已存在（git tag -l）、远程是否可写；本地 tag 建好了但推失败可以只重跑 --only tag。';
  if (stage === 'draft') {
    if (status === 401) return '令牌无效或过期，重跑 --only token。';
    if (status === 422) return 'GitHub 拒绝了这次建 release：多半是 tag 已经挂了一个 release，去网页确认。';
    return '建 draft 失败，重跑 --only draft。';
  }
  if (stage === 'upload') {
    if (status === 404) return 'release id 不对或令牌没有该仓库权限，先跑 --only draft 拿到新 id。';
    if (status === 422) return '同名资产已存在：脚本会先删旧的再传，若删失败去网页手动删掉那个资产。';
    return '重跑 --only upload 即可续传（已传过的按 SHA256 跳过）。';
  }
  if (stage === 'verify') return '下载回来的 SHA256 跟本地不一样：先确认本地文件没被改（重跑 preflight），再重传那个资产。';
  if (stage === 'publish') return 'draft 还在，检查完可以在网页点发布，或者修好后重跑 --only publish。';
  return '看上面的原始报错。';
}

// ── HTTP ───────────────────────────────────────────────────────────────────
// 本机 Node 的 fetch 出不了网（ENOTFOUND），所以默认走系统 curl.exe。
// 统一在这里做：超时、重试、把 HTTP 状态翻成 error.status（4xx 不重试——401/422 重试没有意义）。

export function makeCurlRunner({ proxy = '', timeoutSec = 300 } = {}) {
  return function run({ method, url, headers = {}, bodyFile = '', dataFile = '', extraArgs = [], expectJson = true }) {
    const args = ['-sS', '--max-time', String(timeoutSec), '-X', method];
    if (proxy) args.push('--proxy', proxy);
    for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
    if (dataFile) args.push('--data-binary', `@${dataFile}`);
    else if (bodyFile) args.push('--data-binary', `@${bodyFile}`);
    for (const a of extraArgs) args.push(a);
    args.push('-w', '\n%{http_code}', url);
    let out;
    try {
      out = execFileSync('curl.exe', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
      const e = new Error(`curl 调用失败：${String(error.message).slice(0, 300)}`);
      e.stageHint = '检查网络、代理（--proxy）和 curl.exe 是否可用。';
      throw e;
    }
    const cut = out.lastIndexOf('\n');
    const status = Number(out.slice(cut + 1).trim() || 0);
    const text = out.slice(0, cut).trim();
    let json = null;
    if (expectJson && text) {
      try { json = JSON.parse(text); } catch { /* 非 JSON 响应留给下面报错 */ }
    }
    if (status < 200 || status >= 300) {
      const e = new Error(`HTTP ${status}：${(json?.message || text || '(空响应)').slice(0, 300)}`);
      e.status = status;
      e.body = json ?? text;
      throw e;
    }
    return { status, text, json };
  };
}

/** 有限重试：只重试网络错和 5xx。4xx 直接抛（重试只会把同一个错误刷三遍）。 */
export async function withRetry(fn, { retries = 3, delayMs = 1500, onRetry = () => {} } = {}) {
  let last;
  for (let i = 0; i <= retries; i += 1) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      const status = Number(error?.status ?? 0);
      if (status >= 400 && status < 500) throw error;
      if (i === retries) break;
      onRetry(i + 1, error);
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  throw last;
}

function writeTempJson(data) {
  const file = path.join(os.tmpdir(), `qqbot-release-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(data), 'utf8');
  return file;
}

export function makeApi({ token, runner, apiBase = 'https://api.github.com', uploadBase = 'https://uploads.github.com' }) {
  const auth = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const json = (method, url, body) => {
    const headers = { ...auth, 'Content-Type': 'application/json' };
    if (body === undefined) return runner({ method, url, headers });
    const file = writeTempJson(body);
    try {
      return runner({ method, url, headers, bodyFile: file });
    } finally {
      fs.rmSync(file, { force: true });
    }
  };
  return {
    repoInfo: (repo) => json('GET', `${apiBase}/repos/${repo}`),
    getReleaseByTag: (repo, tag) => json('GET', `${apiBase}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`),
    createDraft: (repo, body) => json('POST', `${apiBase}/repos/${repo}/releases`, { draft: true, ...body }),
    updateRelease: (repo, id, body) => json('PATCH', `${apiBase}/repos/${repo}/releases/${id}`, body),
    listAssets: (repo, id) => json('GET', `${apiBase}/repos/${repo}/releases/${id}/assets?per_page=100`),
    deleteAsset: (repo, assetId) => json('DELETE', `${apiBase}/repos/${repo}/releases/assets/${assetId}`),
    uploadAsset: (repo, id, name, filePath) => runner({
      method: 'POST',
      url: `${uploadBase}/repos/${repo}/releases/${id}/assets?name=${encodeURIComponent(name)}`,
      headers: { ...auth, 'Content-Type': 'application/octet-stream' },
      dataFile: filePath,
      expectJson: true,
    }),
    downloadAsset: (repo, assetId, outPath) => runner({
      method: 'GET',
      url: `${apiBase}/repos/${repo}/releases/assets/${assetId}`,
      headers: { ...auth, Accept: 'application/octet-stream' },
      extraArgs: ['-L', '-o', outPath],
      expectJson: false,
    }),
  };
}

// ── 状态文件：让每一步都能续跑 ──────────────────────────────────────────────

export function stateFile(version, root = ROOT) {
  return path.join(root, 'work', 'release', `${version}.json`);
}
export function readState(version, root = ROOT) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(version, root), 'utf8'));
  } catch {
    return { version, stages: {}, assets: [] };
  }
}
export function writeState(version, state, root = ROOT) {
  const file = stateFile(version, root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return file;
}

// ── CLI ────────────────────────────────────────────────────────────────────

export function parseArgs(argv) {
  const out = { only: '', from: '', version: '', proxy: '', note: '', assets: '', publish: false, dryRun: false, allowDirty: false, help: false, repo: 'NisssOwO/qq-robot-talking-FA' };
  const take = (i) => String(argv[i + 1] ?? '').trim();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--publish') out.publish = true;
    else if (a === '--allow-dirty') out.allowDirty = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--only') { out.only = take(i); i += 1; }
    else if (a === '--from') { out.from = take(i); i += 1; }
    else if (a === '--version') { out.version = take(i); i += 1; }
    else if (a === '--proxy') { out.proxy = take(i); i += 1; }
    else if (a === '--note') { out.note = take(i); i += 1; }
    else if (a === '--assets') { out.assets = take(i); i += 1; }
    else if (a === '--repo') { out.repo = take(i); i += 1; }
  }
  return out;
}

export const USAGE = `用法：node scripts/release.mjs [选项]

阶段顺序：preflight → token → tag → draft → upload → verify → publish
  （publish 要显式加 --publish 才会跑；不加就停在「草稿已就绪」）

  --dry-run           只体检和打印，一个请求都不发
  --only <阶段>       只跑一个阶段（例如 --only token 查权限）
  --from <阶段>       从该阶段跑到底
  --publish           校验通过后把草稿转正
  --version <v>       默认读 package.json 的 version
  --proxy <url>       例如 http://127.0.0.1:7897（本机 curl 出网要走代理）
  --repo <owner/name> 默认 NisssOwO/qq-robot-talking-FA
  --note <文字>       release 说明；不给就读 CHANGELOG.md 里这一版
  --assets <a,b>      只处理指定资产名
  --allow-dirty       跳过「工作区未提交」检查
  -h, --help          只打印这段说明

进度记在 work/release/<version>.json，中断后用 --from 接着跑。`;

/** 取令牌：git credential fill。绝不打印令牌本体。 */
export function readToken({ repo = 'github.com' } = {}) {
  const input = `protocol=https\nhost=${repo}\n\n`;
  let out;
  try {
    out = execFileSync('git', ['credential', 'fill'], { input, encoding: 'utf8' });
  } catch (error) {
    throw new Error(`git credential fill 失败：${String(error.message).slice(0, 200)}`);
  }
  const lines = String(out).split(/\r?\n/);
  const get = (k) => {
    const line = lines.find((l) => l.startsWith(`${k}=`));
    return line ? line.slice(k.length + 1) : '';
  };
  const user = get('username');
  const password = get('password');
  if (!password) throw new Error('git credential fill 没拿到 password（令牌）');
  return { user, token: password, masked: `${password.slice(0, 4)}…(${password.length} 位)` };
}

function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', ...opts }).trim();
}

function stageOrder(opts) {
  if (opts.only) {
    if (!STAGES.includes(opts.only)) throw new Error(`--only 只能是：${STAGES.join(' / ')}`);
    return [opts.only];
  }
  const start = opts.from ? STAGES.indexOf(opts.from) : 0;
  if (opts.from && start < 0) throw new Error(`--from 只能是：${STAGES.join(' / ')}`);
  let list = STAGES.slice(start);
  if (!opts.publish) list = list.filter((s) => s !== 'publish');
  return list;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = opts.version || pkg.version;
  const tagName = `v${version}`;
  const specs = opts.assets
    ? opts.assets.split(',').map((p) => {
      const localPath = path.resolve(ROOT, p.trim());
      return { kind: 'custom', localPath, name: path.basename(localPath) };
    })
    : defaultAssetSpecs(version);
  const state = readState(version);
  state.repo = opts.repo;
  state.tag = tagName;
  const runner = makeCurlRunner({ proxy: opts.proxy, timeoutSec: 1800 });
  let api = null;
  const needApi = () => {
    if (api) return api;
    const { token } = readToken();
    api = makeApi({ token, runner });
    return api;
  };

  const stages = stageOrder(opts);
  console.log(`发版 ${tagName} → ${opts.repo}`);
  console.log(`阶段：${stages.join(' → ')}${opts.dryRun ? '   （dry-run：不发任何请求）' : ''}`);

  for (const stage of stages) {
    process.stdout.write(`\n▶ ${stage}\n`);
    try {
      if (stage === 'preflight') {
        const distVersion = fs.existsSync(path.join(ROOT, 'dist', 'qq-bot', 'VERSION'))
          ? fs.readFileSync(path.join(ROOT, 'dist', 'qq-bot', 'VERSION'), 'utf8').trim()
          : '';
        const ver = checkVersions({ pkgVersion: version, distVersion, tagName });
        for (const p of ver.problems) console.log(`  · ${p}`);
        const assets = planAssets(specs);
        for (const a of assets) {
          console.log(`  ${a.exists ? '有' : '缺'}  ${a.name}  ${a.sizeText}  sha256=${a.sha256.slice(0, 12) || '—'}${a.ascii ? '' : '  ⚠ 名字含非 ASCII'}`);
        }
        if (!ver.ok) throw new Error(ver.problems.join('；'));
        const missing = assets.filter((a) => !a.exists).map((a) => path.relative(ROOT, a.localPath));
        if (missing.length) throw new Error(`资产不存在：${missing.join('、')}`);
        const notAscii = assets.filter((a) => !a.ascii).map((a) => a.name);
        if (notAscii.length) throw new Error(`资产名必须是 ASCII（GitHub 会把中文名弄坏）：${notAscii.join('、')}`);
        if (!opts.allowDirty) {
          const dirty = git(['status', '--porcelain']);
          if (dirty) {
            const head = dirty.split('\n').slice(0, 5).join('\n');
            throw new Error(`工作区有未提交改动（${dirty.split('\n').length} 项）：\n${head}`);
          }
        }
        let existsTag = '';
        try { existsTag = git(['tag', '-l', tagName]); } catch { /* 没 git 也不阻塞 preflight */ }
        console.log(`  tag ${tagName} ${existsTag ? '已存在（tag 阶段会跳过创建）' : '还不存在'}`);
        state.assets = assets.map(({ kind, name, size, sha256, localPath }) => ({
          kind,
          name,
          size,
          sha256,
          // 本地路径必须存下来：upload 阶段可能是另一次进程（--from upload），
          // 只靠 name 重新拼路径会在版本号或资产名变体上出错。
          localPath: path.relative(ROOT, localPath),
          assetId: null,
        }));
        state.stages.preflight = { at: new Date().toISOString(), ok: true };
        writeState(version, state);
      }

      if (stage === 'token') {
        if (opts.dryRun) {
          console.log('  （dry-run 不取令牌）');
        } else {
          const { user, masked } = readToken();
          console.log(`  账号 ${user || '(未记录)'}  令牌 ${masked}`);
          // 光有令牌不够：v1.2.0 那次大半时间花在猜「到底有没有权限」上。
          // 这里用一次只读请求把权限和配额问清楚，比等到 upload 阶段 404 强。
          const client = needApi();
          try {
            const res = client.repoInfo(opts.repo);
            const perm = res.json?.permissions ?? {};
            console.log(`  仓库 ${res.json?.full_name ?? opts.repo}  private=${!!res.json?.private}  push=${!!perm.push}  admin=${!!perm.admin}`);
            if (!perm.push) {
              throw new Error('令牌对这个仓库没有 push 权限（发版会在建 release 或传资产时被拒）');
            }
          } catch (error) {
            if (error.status === 404) throw new Error('仓库不存在，或令牌看不到它（私有库要给 repo scope）');
            if (error.status === 401) throw new Error('令牌无效或已过期');
            throw error;
          }
          state.stages.token = { at: new Date().toISOString(), ok: true };
          writeState(version, state);
        }
      }

      if (stage === 'tag') {
        const existing = (() => { try { return git(['tag', '-l', tagName]); } catch { return ''; } })();
        if (existing) console.log(`  ${tagName} 已存在，跳过创建`);
        else if (opts.dryRun) console.log(`  （dry-run）会执行：git tag -a ${tagName} -m "..."`);
        else { git(['tag', '-a', tagName, '-m', `release ${tagName}`]); console.log(`  建了本地 tag ${tagName}`); }
        if (opts.dryRun) console.log(`  （dry-run）会执行：git push origin ${tagName}`);
        else {
          try {
            git(['push', 'origin', tagName]);
            console.log(`  推上去了 ${tagName}`);
          } catch (error) {
            const msg = String(error.stderr || error.message || '');
            if (/already exists/i.test(msg)) console.log('  远程已有这个 tag，视为成功');
            else throw new Error(`git push 失败：${msg.slice(0, 300)}`);
          }
        }
        state.stages.tag = { at: new Date().toISOString(), ok: true };
        writeState(version, state);
      }

      if (stage === 'draft') {
        const body = {
          tag_name: tagName,
          name: tagName,
          body: opts.note || (() => {
            const cl = path.join(ROOT, 'CHANGELOG.md');
            return fs.existsSync(cl) ? changelogSection(fs.readFileSync(cl, 'utf8'), version) : '';
          })(),
        };
        if (!body.body) {
          console.log('  ⚠ release 说明是空的：既没有 --note，CHANGELOG.md 里也没找到这一版（不阻塞，但发出去只有个标题）');
        }
        if (opts.dryRun) {
          console.log(`  （dry-run）POST /repos/${opts.repo}/releases  tag=${tagName}  draft=true  body=${body.body ? body.body.length + ' 字' : '空'}`);
        } else {
          const client = needApi();
          let rel = null;
          try {
            rel = client.getReleaseByTag(opts.repo, tagName).json;
          } catch (error) {
            if (error.status !== 404) throw error;
          }
          if (rel) {
            console.log(`  已存在 release id=${rel.id}（draft=${rel.draft}），沿用`);
            if (!rel.draft) {
              console.log('  ⚠ 这个 release 已经发布了；继续传资产会直接挂到线上可见的版本上');
            }
          } else {
            rel = client.createDraft(opts.repo, body).json;
            console.log(`  建了 draft release id=${rel.id}`);
          }
          state.releaseId = rel.id;
          state.draft = !!rel.draft;
          state.stages.draft = { at: new Date().toISOString(), ok: true, id: rel.id };
          writeState(version, state);
        }
      }

      if (stage === 'upload') {
        if (!state.releaseId && !opts.dryRun) throw new Error('没有 releaseId（先跑 --only draft）');
        const client = opts.dryRun ? null : needApi();
        for (const a of state.assets) {
          if (opts.dryRun) {
            console.log(`  （dry-run）上传 ${a.name}  ${formatSize(a.size)}`);
            continue;
          }
          const existing = await withRetry(() => client.listAssets(opts.repo, state.releaseId), { retries: 2 });
          const same = (existing.json ?? []).find((x) => x.name === a.name);
          if (same && a.uploadedSha256 === a.sha256) {
            console.log(`  跳过 ${a.name}（同名资产已传过且 SHA256 一致）`);
            a.assetId = same.id;
            writeState(version, state);
            continue;
          }
          if (same) {
            console.log(`  先删同名资产 id=${same.id}`);
            await withRetry(() => client.deleteAsset(opts.repo, same.id), { retries: 2 });
          }
          // 本地路径优先用 state 里存的（--from upload 续跑时靠它），
          // 老状态文件没有这个字段时按 specs 重算，最后才退到 ROOT 相对路径。
          const spec = specs.find((s) => s.name === a.name);
          const localFile = spec?.localPath || (a.localPath ? path.resolve(ROOT, a.localPath) : '');
          if (!localFile) throw new Error(`找不到资产本地路径：${a.name}（重跑 --only preflight 重建状态）`);
          const res = await withRetry(
            () => client.uploadAsset(opts.repo, state.releaseId, a.name, localFile),
            { retries: 3, onRetry: (n, e) => console.log(`    第 ${n} 次重试：${e.message.slice(0, 120)}`) }
          );
          a.assetId = res.json?.id ?? null;
          a.uploadedSha256 = a.sha256;
          console.log(`  传完 ${a.name}  assetId=${a.assetId}`);
          writeState(version, state);
        }
        state.stages.upload = { at: new Date().toISOString(), ok: true };
        writeState(version, state);
      }

      if (stage === 'verify') {
        if (opts.dryRun) {
          console.log('  （dry-run）会把每个资产下载回来算 SHA256 跟本地比');
        } else {
          const client = needApi();
          const list = (await withRetry(() => client.listAssets(opts.repo, state.releaseId), { retries: 2 })).json ?? [];
          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-release-verify-'));
          let bad = 0;
          for (const a of state.assets) {
            const remote = list.find((x) => x.name === a.name);
            if (!remote) {
              console.log(`  ✗ ${a.name} 远端没有这个资产`);
              bad += 1;
              continue;
            }
            const localSha = a.sha256;
            if (remote.size !== a.size) {
              console.log(`  ✗ ${a.name} 大小不一致：本地 ${a.size}，远端 ${remote.size}`);
              bad += 1;
              continue;
            }
            const out = path.join(tmpDir, a.name.replace(/[^A-Za-z0-9._-]/g, '_'));
            await withRetry(() => client.downloadAsset(opts.repo, remote.id, out), { retries: 2 });
            const got = sha256File(out);
            if (got === localSha) {
              console.log(`  ✓ ${a.name}  ${localSha.slice(0, 12)}… 一致`);
            } else {
              console.log(`  ✗ ${a.name} SHA256 不一致：本地 ${localSha.slice(0, 12)}… 下载 ${got.slice(0, 12)}…`);
              bad += 1;
            }
            fs.rmSync(out, { force: true });
          }
          fs.rmSync(tmpDir, { recursive: true, force: true });
          if (bad) throw new Error(`${bad} 个资产校验没过`);
          state.stages.verify = { at: new Date().toISOString(), ok: true };
          writeState(version, state);
        }
      }

      if (stage === 'publish') {
        if (opts.dryRun) {
          console.log(`  （dry-run）PATCH /releases/${state.releaseId ?? '?'} draft=false`);
        } else {
          if (!state.releaseId) throw new Error('没有 releaseId（先跑 draft）');
          if (!state.stages.verify?.ok) throw new Error('verify 还没通过，不发布');
          const client = needApi();
          const res = await withRetry(() => client.updateRelease(opts.repo, state.releaseId, { draft: false }), { retries: 2 });
          console.log(`  已发布：${res.json?.html_url ?? `release ${state.releaseId}`}`);
          state.stages.publish = { at: new Date().toISOString(), ok: true };
          writeState(version, state);
        }
      }
      console.log(`  ok`);
    } catch (error) {
      console.error(`\n✗ 卡在「${stage}」：${error.message}`);
      console.error(`  下一步：${failureHint(stage, error)}`);
      if (error.stageHint) console.error(`  另外：${error.stageHint}`);
      if (!opts.dryRun) writeState(version, state);
      process.exit(1);
    }
  }
  console.log(`\n完成。状态记在 ${path.relative(ROOT, stateFile(version))}`);
  if (!opts.publish && stages.includes('verify')) {
    console.log('草稿还没转正。确认无误后跑：node scripts/release.mjs --from publish --publish');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
