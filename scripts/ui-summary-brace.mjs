// Regression for native 概要 brace anchoring (FINDINGS §68).
//
// XMind wraps the *whole visible subtree* of the ranged siblings: the brace
// sits behind the deepest descendant, not right after the ranged topics.
// Drive the shipped app over CDP after opening a document that has native
// summaries with multi-level children, e.g. examples/test6.xmind:
//
//   CDP_PORT=9223 node scripts/ui-summary-brace.mjs
//
// No external files are needed: everything is derived from `doc_layout`.
const PORT = process.env.CDP_PORT || '9223';
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
if (!page) throw new Error(`no page on CDP port ${PORT}`);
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
const out = await new Promise((resolve, reject) => {
  const mid = ++id;
  pending.set(mid, { resolve, reject });
  ws.send(JSON.stringify({
    id: mid, method: 'Runtime.evaluate',
    params: {
      expression: "window.__TAURI_INTERNALS__.invoke('doc_layout')",
      returnByValue: true, awaitPromise: true,
    },
  }));
});
if (out.exceptionDetails) throw new Error(String(out.exceptionDetails.exception?.description ?? out.exceptionDetails));
ws.close();
const layout = out.result.value;

const fails = [];
const ok = (label, cond, detail = '') => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!cond) fails.push(label);
};
const near = (a, b, eps = 0.05) => Math.abs(a - b) < eps;

// layout.nodes keeps tree order, so grouping by parentId preserves the
// sibling order that `summaries[].range` indexes into.
const kids = new Map();
for (const n of layout.nodes) {
  if (!n.parentId) continue;
  if (!kids.has(n.parentId)) kids.set(n.parentId, []);
  kids.get(n.parentId).push(n);
}
const subtree = (root, out = []) => {
  for (const kid of kids.get(root.id) ?? []) { out.push(kid); subtree(kid, out); }
  return out;
};
const byId = new Map(layout.nodes.map((n) => [n.id, n]));
const frames = layout.frames.filter((f) => f.kind === 'summary' && f.startId && f.endId);
ok('文档含原生概要括号', frames.length > 0, `${frames.length} 个`);

let deepCoverage = 0;
for (const f of frames) {
  const siblings = kids.get(f.parentId) ?? [];
  const a = siblings.findIndex((n) => n.id === f.startId);
  const b = siblings.findIndex((n) => n.id === f.endId);
  if (a < 0 || b < 0) { ok(`概要 ${f.id} 范围节点可定位`, false); continue; }
  const direct = siblings.slice(Math.min(a, b), Math.max(a, b) + 1);
  const all = [...direct, ...direct.flatMap((n) => subtree(n))];
  const x1 = Math.max(...all.map((n) => n.x + n.width));
  const y0 = Math.min(...all.map((n) => n.y));
  const y1 = Math.max(...all.map((n) => n.y + n.height));
  const directX1 = Math.max(...direct.map((n) => n.x + n.width));
  if (x1 > directX1 + 1) deepCoverage++;
  const sum = byId.get(f.id);
  const tag = `概要 ${f.startId.slice(0, 8)}..${f.endId.slice(0, 8)}`;
  ok(`${tag} 括号在所有后代之后`, near(f.labelX, x1 + 2), `x1=${x1.toFixed(1)} labelX=${f.labelX.toFixed(1)} directX1=${directX1.toFixed(1)}`);
  ok(`${tag} 括号顶端覆盖子树`, near(f.labelY, y0 - 3.5), `y0=${y0.toFixed(1)}`);
  ok(`${tag} 括号底端覆盖子树`, near(f.endY, y1 + 3.5), `y1=${y1.toFixed(1)}`);
  if (!sum) { ok(`${tag} 概要主题已摆放`, false); continue; }
  ok(`${tag} 概要主题在括号右侧`, near(sum.x, f.labelX + 46), `x=${sum.x.toFixed(1)}`);
  ok(`${tag} 概要主题垂直居中`, near(sum.y + sum.height / 2, (y0 + y1) / 2), `mid=${(sum.y + sum.height / 2).toFixed(1)}`);
}
ok('样例确实覆盖「有更深后代」的情况', deepCoverage > 0, `${deepCoverage} 个`);
if (fails.length) { console.log(`\n${fails.length} FAILURES`); process.exit(1); }
console.log('\nALL PASS — 概要括号锚点与 XMind 一致');
