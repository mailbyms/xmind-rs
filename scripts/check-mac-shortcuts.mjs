// macOS 快捷键桥静态一致性校验（跨平台，可在 Windows 上跑）。
//   node scripts/check-mac-shortcuts.mjs
//
// 原生侧 `src-tauri/src/mac_keys.rs` 的 COMBOS 表必须与前端 `src/shell/App.tsx`
// 的 `mod && ...` 快捷键分支一一对应；任何一侧漏改，macOS 上该快捷键就会失效。
// 同时核对 `src/lib/macKeys.ts` 的文本编辑判定与桥的安装接线。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const fail = [];
const ok = [];
const check = (cond, message) => { (cond ? ok : fail).push(message); };

const rust = read('src-tauri/src/mac_keys.rs');
const app = read('src/shell/App.tsx');
const bridge = read('src/lib/macKeys.ts');
const lib = read('src-tauri/src/lib.rs');

// 1. 原生 COMBOS 表
const comboRe = /combo\((\d+),\s*(true|false),\s*(true|false),\s*(FIELD_NATIVE|APP_ACTION),\s*"([^"]+)",\s*"([^"]+)"\)/g;
const combos = new Map();
for (const m of rust.matchAll(comboRe)) {
  const [, keycode, shift, alt, mode, code, key] = m;
  const sig = `${code}|${shift === 'true'}|${alt === 'true'}`;
  check(!combos.has(sig), `COMBOS 无重复项 ${sig}`);
  combos.set(sig, { keycode: Number(keycode), shift: shift === 'true', alt: alt === 'true', mode, code, key });
}
check(combos.size >= 30, `COMBOS 共 ${combos.size} 条`);

// 2. 前端 window keydown 里的 mod（Ctrl/Cmd）分支
const start = app.indexOf('const mod = event.ctrlKey || event.metaKey;');
const end = app.indexOf("window.addEventListener('keydown', handler)", start);
check(start > 0 && end > start, '找到 App.tsx keydown 快捷键表');
const keymap = app.slice(start, end);

const CODE_BY_KEY = {
  '/': 'Slash', ';': 'Semicolon', '0': 'Digit0', '=': 'Equal', '-': 'Minus',
  enter: 'Enter', backspace: 'Backspace',
};
const codeForKey = (k) => CODE_BY_KEY[k] ?? (/^[a-z]$/.test(k) ? `Key${k.toUpperCase()}` : null);

const branches = new Map();
for (const line of keymap.split('\n')) {
  if (!/^\s*(?:else )?if \(mod &&/.test(line)) continue;
  const shift = /\bmod && shift &&/.test(line);
  const alt = /\bmod && alt &&/.test(line);
  let code = null;
  let key = null;
  const codeMatch = line.match(/event\.code === '([^']+)'/);
  const keyMatch = line.match(/(?:key ===|event\.key ===) '([^']+)'/);
  if (codeMatch) code = codeMatch[1];
  if (keyMatch) key = keyMatch[1];
  if (!code && key) code = codeForKey(key.toLowerCase());
  if (!code) { fail.push(`无法解析快捷键分支: ${line.trim()}`); continue; }
  const sig = `${code}|${shift}|${alt}`;
  check(!branches.has(sig), `前端分支无重复项 ${sig}`);
  branches.set(sig, { key, code, shift, alt, line: line.trim() });
}

// 3. 双向核对：前端每个分支都要有原生条目，且 code/key 一致
for (const [sig, b] of branches) {
  const c = combos.get(sig);
  check(!!c, `原生侧覆盖前端快捷键 ${sig} (${b.line})`);
  if (c) {
    if (b.key) check(c.key.toLowerCase() === b.key.toLowerCase(), `键名一致 ${sig}: ${c.key} vs ${b.key}`);
    else check(c.code === b.code, `键码一致 ${sig}: ${c.code}`);
  }
}
// shift+Z 复用 mod+Z 分支里的 run(shift ? 'redo' : 'undo')，属于合法的额外条目
const extraAllowed = new Set(['KeyZ|true|false']);
for (const [sig, c] of combos) {
  if (!branches.has(sig) && !extraAllowed.has(sig)) {
    fail.push(`原生 COMBOS 存在无前端分支的条目 ${sig}`);
  }
}
check(branches.size >= 30, `前端 mod 分支共 ${branches.size} 条`);

// 4. 编辑态判定与接线
const appEditable = app.match(/target\?\.closest\('([^']+)'\)/)?.[1];
const bridgeEditable = bridge.match(/const EDITABLE = '([^']+)'/)?.[1];
check(!!appEditable && appEditable === bridgeEditable,
  `可编辑控件判定一致: ${appEditable} vs ${bridgeEditable}`);
check(/installMacKeyBridge\(\)/.test(app) && /isMacPlatform\(\)/.test(app),
  'App.tsx 仅在 macOS 安装按键桥');
check(/mac_keys::mac_keys_editing/.test(lib) && /mac_keys::install\(app\.handle\(\)\)/.test(lib),
  'lib.rs 注册 mac_keys_editing 命令并在 setup 安装监视器');
check(/addLocalMonitorForEventsMatchingMask_handler/.test(rust) && /request_user_exit\(&handle\)/.test(rust),
  '原生侧使用本地事件监视器并把 ⌘Q 接到未保存检查');

if (fail.length) {
  console.error(`macOS 快捷键一致性校验失败 (${fail.length} 项):`);
  for (const f of fail) console.error('  - ' + f);
  process.exit(1);
}
console.log(`macOS 快捷键一致性校验通过：${combos.size} 条原生 COMBOS 覆盖 ${branches.size} 条前端分支，${ok.length} 项检查全部通过。`);
