// Guard for the regression harness: the emulated viewport must fit the real
// window, otherwise the 268px format panel is clipped on screen.
//   CDP_PORT=9235 node scripts/ui-panel-fit.mjs
import { pinViewport } from './viewport.mjs';

const PORT = process.env.CDP_PORT || '9223';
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
await new Promise((r) => ws.addEventListener('open', r));
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const mid = ++id;
  pending.set(mid, { resolve, reject });
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expression) => (await send('Runtime.evaluate', {
  expression, returnByValue: true,
})).result?.value;

const pinned = await pinViewport(send);
const state = JSON.parse(await ev(`JSON.stringify((() => {
  const fp = document.querySelector('aside.fp, .fp');
  const r = fp?.getBoundingClientRect();
  return { inner: innerWidth, outer: outerWidth, dpr: devicePixelRatio,
    fp: r ? { x: Math.round(r.x), right: Math.round(r.right), w: +r.width.toFixed(1) } : null };
})())`));

const checks = [
  ['viewport pinned to real window', pinned.w === state.inner && pinned.h > 0, `pinned=${pinned.w}x${pinned.h} inner=${state.inner}`],
  ['layout viewport fits visible window', state.inner <= state.outer + 1, `inner=${state.inner} outer=${state.outer}`],
  ['format panel present', Boolean(state.fp), JSON.stringify(state.fp)],
  ['format panel is 268px wide', state.fp && Math.abs(state.fp.w - 268) < 0.6, `w=${state.fp?.w}`],
  ['format panel fully visible', state.fp && state.fp.right <= state.outer + 1,
    `right=${state.fp?.right} outer=${state.outer} clipped=${Math.max(0, (state.fp?.right ?? 0) - state.outer)}px`],
];
for (const [name, pass, detail] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
}
const shot = process.argv[2];
if (shot) {
  const { writeFileSync } = await import('node:fs');
  const cap = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  writeFileSync(shot, Buffer.from(cap.data, 'base64'));
  console.log(`screenshot: ${shot}`);
}
ws.close();
if (checks.some(([, pass]) => !pass)) process.exit(1);
console.log('ui-panel-fit ALL PASS');
