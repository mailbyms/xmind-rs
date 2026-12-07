// 跨进程独占打开的回归：文件已被 A 打开时，B 不能抢过来，也不能退回空白
// 导图——后端应把 A 的窗口提到前台，并给 B 返回 FOCUSED_ELSEWHERE；用命令行
// 再启动一个实例时，它必须在创建窗口之前就退出（不留空窗口）。
//
// 准备两个隔离实例（共享 XMIND_RS_DATA_DIR）：
//   A（CDP 9226）命令行打开 examples/test5.xmind
//   B（CDP 9227）命令行打开 examples/test0.xmind
// 运行：XMIND_RS_DATA_DIR=<数据目录> node scripts/check-file-lock.mjs
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const OWNER_PORT = Number(process.env.OWNER_PORT || 9226);
const PORT = Number(process.env.CDP_PORT || 9227);
const ROOT = path.resolve(import.meta.dirname, '..');
const LOCKED = path.join(ROOT, 'examples/test5.xmind').replaceAll('\\', '/');
const OTHER = path.join(ROOT, 'examples/test0.xmind').replaceAll('\\', '/');

async function attach(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error(`no page on CDP ${port}`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    }
  });
  const send = (method, params = {}) => new Promise((done, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve: done, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  await new Promise((r) => ws.addEventListener('open', r));
  const ev = async (expression) => {
    const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description ?? 'eval failed');
    return out.result.value;
  };
  return { ev, close: () => ws.close() };
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const info = (name, detail) => console.log(`INFO ${name} — ${detail}`);

const owner = await attach(OWNER_PORT);
const second = await attach(PORT);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// B 先打开另一份文件，确保它确实持有自己的文档。
const own = await second.ev(`window.__TAURI_INTERNALS__.invoke('doc_open', { path: ${JSON.stringify(OTHER)} }).then(() => 'OK').catch((e) => String(e))`);
check('第二个实例可打开别的文件', own === 'OK', own);
const before = await second.ev(`document.title`);

const rejected = await second.ev(`window.__TAURI_INTERNALS__.invoke('doc_open', { path: ${JSON.stringify(LOCKED)} }).then(() => 'ALLOWED').catch((e) => String(e))`);
check('已锁定文件不再被第二个实例接管', rejected === 'FOCUSED_ELSEWHERE', rejected);
check('第二个实例保持原文档', (await second.ev(`document.title`)) === before, before);

await wait(300);
const focused = await owner.ev(`document.hasFocus()`);
info('A 窗口是否获得焦点', String(focused));
check('A 仍在编辑原文件', (await owner.ev(`document.title`)).includes('test5'), await owner.ev(`document.title`));

const again = await second.ev(`window.__TAURI_INTERNALS__.invoke('doc_open', { path: ${JSON.stringify(LOCKED)} }).then(() => 'ALLOWED').catch((e) => String(e))`);
check('重复尝试仍然交给原窗口', again === 'FOCUSED_ELSEWHERE', again);

const reopenOwn = await second.ev(`window.__TAURI_INTERNALS__.invoke('doc_open', { path: ${JSON.stringify(OTHER)} }).then(() => 'OK').catch((e) => String(e))`);
check('重新打开自己的文件不受影响', reopenOwn === 'OK', reopenOwn);

// 直接用命令行启动第三个实例（真实双击场景）：它必须在创建窗口之前就退出。
const dataDir = process.env.XMIND_RS_DATA_DIR;
const exe = path.join(ROOT, 'target/release/xmind-rs.exe');
if (dataDir && process.platform === 'win32' && fs.existsSync(exe)) {
  const started = Date.now();
  const run = spawnSync(exe, [LOCKED], {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      XMIND_RS_DATA_DIR: dataDir,
      WEBVIEW2_USER_DATA_FOLDER: path.join(dataDir, 'webview-spawn'),
    },
  });
  const elapsed = Date.now() - started;
  check('重复启动直接成功退出', run.status === 0, `status=${run.status}`);
  check('重复启动不创建窗口', !String(run.stderr).includes('window created'), '');
  check('重复启动即刻返回', elapsed < 3000, `${elapsed}ms`);
} else {
  info('跳过命令行重复启动检查', '未设置 XMIND_RS_DATA_DIR');
}

await wait(200);
check('命令行重复启动后 A 仍被提到前台', (await owner.ev(`document.hasFocus()`)) === true, '');

owner.close();
second.close();
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
