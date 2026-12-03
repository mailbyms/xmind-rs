// 只读模式回归（CDP 9223，隔离实例打开 examples/test5.xmind）。
//   CDP_PORT=9223 node scripts/check-readonly.mjs
// 验证：切换按钮 / 抓手光标 / 任意位置拖拽平移 / 主题仍可选中 /
//       写 IPC 被拒 / 工具栏与菜单写入入口禁用 / 退出后恢复。
const PORT = process.env.CDP_PORT || 9223;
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
const mouse = (type, x, y, button = 'left', buttons = 0) => send('Input.dispatchMouseEvent', {
  type, x, y, button, buttons, clickCount: type === 'mousePressed' ? 1 : 0,
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

await ev(`localStorage.setItem('xmind-rs:readOnly', '0')`);
await send('Page.reload');
await wait(1200);
await ev(`(() => { const b = document.querySelector('button[title*="进入只读模式"]'); if (!b) throw new Error('no readOnly toggle'); b.click(); })()`);
await wait(300);

check('画布进入 read-only', await ev(`document.querySelector('.canvas').classList.contains('read-only')`));
check('状态栏显示只读', await ev(`document.querySelector('.sb-readonly')?.textContent === '只读'`));
check('偏好已持久化', await ev(`localStorage.getItem('xmind-rs:readOnly') === '1'`));
check('光标为 grab', await ev(`getComputedStyle(document.querySelector('.canvas')).cursor === 'grab'`));
check('节点光标也为 grab', await ev(`getComputedStyle(document.querySelector('.node')).cursor === 'grab'`));
check('插入按钮禁用', await ev(`document.querySelector('button[title^="插入同级主题"]').disabled === true`));
check('格式面板只读提示', await ev(`getComputedStyle(document.querySelector('.fp'), '::before').content.includes('只读模式')`));

const node = await ev(`(() => { const el = document.querySelector('.node'); const r = el.getBoundingClientRect(); return { id: el.getAttribute('data-id'), x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
const beforeTransform = await ev(`document.querySelector('.stage').style.transform`);

// 从节点中心按下并拖动：抓手工具必须在节点上也生效。
await mouse('mousePressed', node.x, node.y);
await mouse('mouseMoved', node.x + 80, node.y + 45, 'left', 1);
await mouse('mouseMoved', node.x + 120, node.y + 60, 'left', 1);
check('拖拽时 grabbing', await ev(`getComputedStyle(document.querySelector('.canvas')).cursor === 'grabbing'`));
await mouse('mouseReleased', node.x + 120, node.y + 60);
await wait(150);
const afterTransform = await ev(`document.querySelector('.stage').style.transform`);
check('节点上拖拽可平移画布', beforeTransform !== afterTransform, `${beforeTransform} → ${afterTransform}`);

// 单击（无位移）仍应落到节点上完成选中。
await mouse('mousePressed', node.x + 120, node.y + 60);
await mouse('mouseReleased', node.x + 120, node.y + 60);
await wait(150);
check('只读模式仍可选中主题', await ev(`document.querySelector('.node.selected') !== null`),
  await ev(`document.querySelector('.statusbar .sb-btn')?.textContent ?? ''`));

const rejected = await ev(`window.__TAURI_INTERNALS__.invoke('doc_add_child', { id: ${JSON.stringify(node.id)}, title: 'x' }).then(() => 'ALLOWED').catch((e) => String(e))`);
check('写 IPC 被拒绝', rejected.includes('只读模式'), rejected);
const fold = await ev(`window.__TAURI_INTERNALS__.invoke('doc_toggle_fold', { id: ${JSON.stringify(node.id)} }).then(() => 'ALLOWED').catch((e) => String(e))`);
check('折叠导航仍可用', fold === 'ALLOWED', fold);

const centered = await ev(`(() => {
  const left = document.querySelector('.titlebar-left').getBoundingClientRect();
  const bar = document.querySelector('.toolbar').getBoundingClientRect();
  const groups = [...document.querySelectorAll('.toolbar .tool-group')];
  const main = groups[0].getBoundingClientRect();
  const right = groups[1].getBoundingClientRect();
  const mid = (left.right + right.left) / 2;
  return { delta: Math.abs((main.left + main.width / 2) - mid), bar: bar.width };
})()`);
check('主工具组保持居中', centered.delta < 2, `偏移 ${centered.delta.toFixed(1)}px`);

await ev(`document.querySelector('button[title*="退出只读模式"]').click()`);
await wait(200);
check('退出只读恢复编辑', await ev(`!document.querySelector('.canvas').classList.contains('read-only') && !document.querySelector('button[title^="插入同级主题"]').disabled`));
await ev(`localStorage.setItem('xmind-rs:readOnly', '0')`);

const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
ws.close();
process.exit(failed ? 1 : 0);
