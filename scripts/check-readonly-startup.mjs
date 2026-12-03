// 启动固定关闭只读的回归（CDP 9224，隔离实例，无文件参数）。
//   CDP_PORT=9224 node scripts/check-readonly-startup.mjs
// 只读是会话级状态：即使上一次会话切到只读，重载（重启）后必须固定回到
// 编辑模式，默认「未命名」导图正常创建，不写 localStorage。
const PORT = process.env.CDP_PORT || 9224;
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
if (!page) throw new Error(`no page on CDP ${PORT}`);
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

// 先切到只读（模拟上次会话结束时是只读），再重载（模拟重启）。
await ev(`document.querySelector('button[title*="进入只读模式"]').click()`);
await wait(200);
check('会话内可进入只读', await ev(`document.querySelector('.canvas').classList.contains('read-only')`));
await send('Page.reload');
await wait(1500);

check('重载后固定回到编辑模式', await ev(`!document.querySelector('.canvas').classList.contains('read-only')`));
check('状态栏无只读徽标', await ev(`document.querySelector('.sb-readonly') === null`));
check('默认导图已创建（节点>1）', await ev(`document.querySelectorAll('.node').length > 1`),
  `节点数 ${await ev(`document.querySelectorAll('.node').length`)}`);
check('标题为未命名思维导图', await ev(`document.title.includes('未命名')`),
  await ev(`document.title`));
check('没有初始化失败提示', await ev(`!(document.querySelector('.toast')?.textContent || '').includes('初始化失败')`),
  await ev(`document.querySelector('.toast')?.textContent || ''`));
check('不使用 localStorage 持久化', await ev(`localStorage.getItem('xmind-rs:readOnly') === null`));
check('编辑功能正常', (await ev(`window.__TAURI_INTERNALS__.invoke('doc_add_child', { id: document.querySelector('.node').getAttribute('data-id'), title: '启动测试' }).then(() => 'ALLOWED').catch((e) => String(e))`)) === 'ALLOWED');

await ev(`localStorage.removeItem('xmind-rs:readOnly')`);
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
ws.close();
process.exit(failed ? 1 : 0);
