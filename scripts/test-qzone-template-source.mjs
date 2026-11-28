// 说说模板「谁在生效」的判定测试（P6）。
//
// 这一层只测纯函数：来源优先级、指纹、被压住的提醒。真正读盘的接线（bridge.js 的
// readQzonePromptFile 的 mtime 缓存）不在这里造，靠面板上那行指纹人工对照。
//
// 跑：node scripts/test-qzone-template-source.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_QZONE_PROMPT,
  QZONE_PROMPT_FILE_REL,
  QZONE_PROMPT_MAX,
  describeSource,
  normalizeTemplate,
  resolveTemplate,
  templateFingerprint,
} from '../src/qzone-prompt.mjs';

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`  ✗ ${name}`);
    console.log(`    ${String(error?.message ?? error).split('\n').join('\n    ')}`);
  }
}
const sha8 = (s) => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 8);

console.log('指纹');
ok('空串没有指纹，字数行数都是 0', () => {
  assert.deepEqual(templateFingerprint(''), { hash: '', chars: 0, lines: 0 });
});
ok('非字符串按空串处理，不抛', () => {
  assert.deepEqual(templateFingerprint(null), { hash: '', chars: 0, lines: 0 });
  assert.deepEqual(templateFingerprint(undefined), { hash: '', chars: 0, lines: 0 });
});
ok('hash 是 sha256 前 8 位小写十六进制', () => {
  assert.equal(templateFingerprint('abc').hash, 'ba7816bf');
  assert.equal(templateFingerprint('abc').hash, sha8('abc'));
  assert.match(templateFingerprint('abc').hash, /^[0-9a-f]{8}$/);
});
ok('字数与行数按原样算', () => {
  const f = templateFingerprint('第一行\n第二行\n');
  assert.equal(f.chars, '第一行\n第二行\n'.length);
  assert.equal(f.lines, 3);
});
ok('默认模板能算出确定的指纹', () => {
  const f = templateFingerprint(DEFAULT_QZONE_PROMPT);
  assert.equal(f.hash, sha8(DEFAULT_QZONE_PROMPT));
  assert.equal(f.chars, DEFAULT_QZONE_PROMPT.length);
  assert.ok(f.chars > 300, '默认模板不该是空壳');
});

console.log('来源优先级');
ok('什么都不给就是默认', () => {
  const r = resolveTemplate();
  assert.equal(r.source, 'default');
  assert.equal(r.text, DEFAULT_QZONE_PROMPT);
  assert.equal(r.isDefault, true);
  assert.equal(r.panel.present, false);
  assert.equal(r.file.present, false);
  assert.equal(r.shadowed, false);
  assert.equal(r.shadowedBy, '');
});
ok('面板、文件都空也是默认', () => {
  const r = resolveTemplate({ panel: '   \n  ', file: '\n\n', filePath: 'x.md' });
  assert.equal(r.source, 'default');
  assert.equal(r.text, DEFAULT_QZONE_PROMPT);
});
ok('只有面板：用面板', () => {
  const r = resolveTemplate({ panel: '面板这份' });
  assert.equal(r.source, 'panel');
  assert.equal(r.text, '面板这份');
  assert.equal(r.hash, sha8('面板这份'));
  assert.equal(r.chars, 4);
  assert.equal(r.isDefault, false);
  assert.equal(r.panel.present, true);
  assert.equal(r.file.present, false);
});
ok('只有文件：用文件', () => {
  const r = resolveTemplate({ file: '文件这份', filePath: 'prompts/qzone-prompt.md' });
  assert.equal(r.source, 'file');
  assert.equal(r.text, '文件这份');
  assert.equal(r.file.present, true);
  assert.equal(r.file.path, 'prompts/qzone-prompt.md');
});
ok('两份都有：面板赢（显式动作优先于隐性文件）', () => {
  const r = resolveTemplate({ panel: '面板这份', file: '文件这份', filePath: 'p.md' });
  assert.equal(r.source, 'panel');
  assert.equal(r.text, '面板这份');
  assert.equal(r.shadowed, true);
  assert.equal(r.shadowedBy, 'file');
  // 两份的指纹都要留着，面板才能显示「被压住的是哪一份」
  assert.equal(r.panel.hash, sha8('面板这份'));
  assert.equal(r.file.hash, sha8('文件这份'));
});
ok('两份内容一样：不算冲突', () => {
  const r = resolveTemplate({ panel: '同一份', file: '同一份', filePath: 'p.md' });
  assert.equal(r.shadowed, false);
  assert.equal(r.shadowedBy, '');
  assert.equal(r.panel.hash, r.file.hash);
});
ok('面板内容与默认逐字相同：来源是面板，但 isDefault 为真', () => {
  const r = resolveTemplate({ panel: DEFAULT_QZONE_PROMPT });
  assert.equal(r.source, 'panel');
  assert.equal(r.isDefault, true);
  assert.equal(describeSource(r), '面板（与默认一致）');
});
ok('文件内容与默认逐字相同：来源是文件，isDefault 也为真', () => {
  const r = resolveTemplate({ file: DEFAULT_QZONE_PROMPT, filePath: 'p.md' });
  assert.equal(r.source, 'file');
  assert.equal(r.isDefault, true);
});
ok('默认那一档的指纹始终给出来，方便对照', () => {
  const r = resolveTemplate({ panel: 'x' });
  assert.equal(r.default.present, true);
  assert.equal(r.default.hash, sha8(DEFAULT_QZONE_PROMPT));
});
ok('两边都有且面板为空时不算 shadowed', () => {
  const r = resolveTemplate({ panel: '', file: '文件这份', filePath: 'p.md' });
  assert.equal(r.source, 'file');
  assert.equal(r.shadowed, false);
});

console.log('来源文案');
ok('四档各有说法', () => {
  assert.equal(describeSource(resolveTemplate()), '默认');
  assert.equal(describeSource(resolveTemplate({ panel: '自定义的' })), '面板自定义');
  assert.equal(describeSource(resolveTemplate({ panel: DEFAULT_QZONE_PROMPT })), '面板（与默认一致）');
  assert.equal(describeSource(resolveTemplate({ file: 'x', filePath: 'p.md' })), '文件覆盖');
});
ok('传空也不抛', () => {
  assert.equal(describeSource(), '默认');
  assert.equal(describeSource(null), '默认');
});

console.log('与归一化一致');
ok('超长模板先被截到上限，指纹也按截断后算', () => {
  const long = 'あ'.repeat(QZONE_PROMPT_MAX + 200);
  const r = resolveTemplate({ panel: long });
  assert.equal(r.chars, QZONE_PROMPT_MAX);
  assert.equal(r.hash, sha8(normalizeTemplate(long)));
  assert.equal(r.text.length, QZONE_PROMPT_MAX);
});
ok('首尾空白被去掉，所以只差空白的两份算同一份', () => {
  const a = resolveTemplate({ panel: 'abc' });
  const b = resolveTemplate({ panel: '\n  abc  \n' });
  assert.equal(a.hash, b.hash);
  assert.equal(a.text, b.text);
});
ok('文件覆盖位置是 prompts/qzone-prompt.md', () => {
  assert.equal(QZONE_PROMPT_FILE_REL, 'prompts/qzone-prompt.md');
});

console.log('接线（防止改了模块忘了接）');
// bridge.js 是个巨型启动脚本，没法 import 来测；这里只断言「胶水还在」，
// 真正的行为由上面那些纯函数测试保证。
const bridgeSrc = readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
const uiSrc = readFileSync(new URL('../app/ui.html', import.meta.url), 'utf8');
ok('bridge 引入了文件覆盖常量与解析函数', () => {
  assert.match(bridgeSrc, /QZONE_PROMPT_FILE_REL/);
  assert.match(bridgeSrc, /resolveTemplate\s*\}/);
  assert.match(bridgeSrc, /function readQzonePromptFile\(/);
  assert.match(bridgeSrc, /function qzonePromptResolved\(/);
});
ok('qzoneConf 用解析结果当生效模板', () => {
  assert.match(bridgeSrc, /const promptResolved = qzonePromptResolved\(\);/);
  assert.match(bridgeSrc, /prompt: promptResolved\.text,/);
  assert.match(bridgeSrc, /promptMeta: \{/);
});
ok('status 把来源与指纹一起给面板', () => {
  assert.match(bridgeSrc, /promptActive: conf\.prompt,/);
  assert.match(bridgeSrc, /promptMeta: conf\.promptMeta,/);
  // textarea 仍然只显示面板那一档，避免把文件内容误存进 config
  assert.match(bridgeSrc, /promptEffective: effectiveTemplate\(normalizeTemplate\(cfg\.socialV2\?\.qzone\?\.prompt\)\)/);
});
ok('面板有指纹那一行并在渲染时读 promptMeta', () => {
  assert.match(uiSrc, /id="qz-prompt-source"/);
  assert.match(uiSrc, /const pm = st\.promptMeta \|\| null;/);
  assert.match(uiSrc, /sha256 \$\{pm\.hash\}/);
});

console.log('');
console.log(`${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
