// 退出前未保存检查回归（自启动隔离实例，默认 CDP 9240）。
//   node scripts/check-close-guard.mjs
//
// 覆盖：
//   * 未改动文档关闭窗口 → 直接退出，不弹提示；
//   * 有未保存改动 → 弹「保存 / 不保存 / 取消」；
//   * 取消 → 留在编辑器；不保存 → 退出且不写文件；
//   * 保存 → 写入文件后退出；
//   * 未命名文档提示为「未命名」；
//   * 只读模式下同样提示，且「保存」仍可写入。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXE = path.join(ROOT, 'target', process.platform === 'win32' ? 'release/xmind-rs.exe' : 'release/xmind-rs');
const BASE_PORT = Number(process.env.CDP_PORT || 9240);
const SAMPLE = path.join(ROOT, 'examples/test5.xmind');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xmind-close-guard-'));
const DOC = path.join(TMP, 'doc.xmind');

if (!fs.existsSync(EXE)) {
  console.error(`missing ${EXE}; run npm run build:app first`);
  process.exit(1);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push([name, ok]);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

async function attach(port) {
  for (let i = 0; i < 120; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) {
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
    } catch { /* not up yet */ }
    await wait(250);
  }
  throw new Error(`CDP ${port} did not come up`);
}

async function launch(port, args = []) {
  const child = spawn(EXE, args, {
    env: {
      ...process.env,
      XMIND_RS_DATA_DIR: path.join(TMP, 'data'),
      WEBVIEW2_USER_DATA_FOLDER: path.join(TMP, `wv-${port}`),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    },
    stdio: 'ignore',
  });
  let exited = false;
  const exit = new Promise((resolve) => child.on('exit', (code) => { exited = true; resolve(code); }));
  const page = await attach(port);
  for (let i = 0; i < 40; i += 1) {
    if (await page.ev(`document.querySelectorAll('.node').length > 1`)) break;
    await wait(200);
  }
  await wait(300);
  return {
    page,
    exit,
    isAlive: () => !exited,
    close: () => page.close(),
  };
}

const makeDirty = (page, title) =>
  page.ev(`window.__TAURI_INTERNALS__.invoke('doc_add_child', { id: document.querySelector('.node').getAttribute('data-id'), title: ${JSON.stringify(title)} }).then((s) => s.dirty)`);

const clickClose = (page) => page.ev(`document.querySelector('.window-controls button.close').click(); 'ok'`);
const clickDialog = (page, index) => page.ev(`[...document.querySelectorAll('.quit-dialog button')][${index}].click(); 'ok'`);
const dialogOpen = (page) => page.ev(`!!document.querySelector('.quit-dialog')`);
const dialogText = (page) => page.ev(`document.querySelector('.quit-dialog')?.innerText ?? ''`);

async function expectExit(inst, ms = 6000) {
  const result = await Promise.race([inst.exit.then((code) => ({ code })), wait(ms).then(() => null)]);
  return result;
}

/** 从 .xmind（zip）里读出 content.json，用来确认保存是否落盘。 */
function readContent(file) {
  const buf = fs.readFileSync(file);
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('bad central directory');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const entryName = buf.toString('utf8', off + 46, off + 46 + nameLen);
    if (entryName === 'content.json') {
      const start = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
      const data = buf.subarray(start, start + compSize);
      return (method === 0 ? data : zlib.inflateRawSync(data)).toString('utf8');
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return '';
}

const fileHas = (title) => readContent(DOC).includes(title);

// ---------------------------------------------------------------------------
// 1. 干净文档：直接关闭，不弹提示
// ---------------------------------------------------------------------------
fs.copyFileSync(SAMPLE, DOC);
{
  const inst = await launch(BASE_PORT + 1, [DOC]);
  const title = await inst.page.ev(`document.title`);
  check('打开样例文档', title.includes('doc.xmind'), title);
  await clickClose(inst.page);
  const gone = await expectExit(inst);
  check('未改动文档关闭时直接退出', gone !== null && gone.code === 0, JSON.stringify(gone));
  inst.close();
}

// ---------------------------------------------------------------------------
// 2. 未保存改动：取消 → 不保存
// ---------------------------------------------------------------------------
{
  const inst = await launch(BASE_PORT + 2, [DOC]);
  const dirty = await makeDirty(inst.page, '未保存-丢弃');
  check('修改后进入未保存状态', dirty === true, String(dirty));
  await clickClose(inst.page);
  await wait(500);
  check('有改动时关闭会弹出提示', await dialogOpen(inst.page));
  const text = await dialogText(inst.page);
  check('提示包含文件名与三个选项', text.includes('doc.xmind') && text.includes('取消') && text.includes('不保存') && text.includes('保存'), text.replace(/\n/g, ' | '));
  check('弹提示时窗口没有关闭', inst.isAlive());

  await clickDialog(inst.page, 0); // 取消
  await wait(300);
  check('取消后提示关闭且窗口仍在', !(await dialogOpen(inst.page)) && inst.isAlive());

  await clickClose(inst.page);
  await wait(500);
  check('再次关闭仍会提示', await dialogOpen(inst.page));
  await clickDialog(inst.page, 1); // 不保存
  const gone = await expectExit(inst);
  check('选择不保存后退出', gone !== null && gone.code === 0, JSON.stringify(gone));
  check('不保存不会写入文件', !fileHas('未保存-丢弃'));
  inst.close();
}

// ---------------------------------------------------------------------------
// 3. 未保存改动：保存并退出
// ---------------------------------------------------------------------------
{
  const inst = await launch(BASE_PORT + 3, [DOC]);
  const dirty = await makeDirty(inst.page, '未保存-写入');
  check('再次修改进入未保存状态', dirty === true, String(dirty));
  await clickClose(inst.page);
  await wait(500);
  await clickDialog(inst.page, 2); // 保存
  const gone = await expectExit(inst, 8000);
  check('选择保存后写入并退出', gone !== null && gone.code === 0, JSON.stringify(gone));
  check('保存内容已写入文件', fileHas('未保存-写入'));
  inst.close();
}

// ---------------------------------------------------------------------------
// 4. 未命名文档
// ---------------------------------------------------------------------------
{
  const inst = await launch(BASE_PORT + 4);
  const dirty = await makeDirty(inst.page, '未命名-测试');
  check('未命名文档可修改', dirty === true, String(dirty));
  await clickClose(inst.page);
  await wait(500);
  const text = await dialogText(inst.page);
  check('未命名文档的提示文案', text.includes('未命名'), text.replace(/\n/g, ' | '));
  await clickDialog(inst.page, 1);
  const gone = await expectExit(inst);
  check('未命名文档不保存直接退出', gone !== null && gone.code === 0, JSON.stringify(gone));
  inst.close();
}

// ---------------------------------------------------------------------------
// 5. 只读模式：提示与保存仍然可用
// ---------------------------------------------------------------------------
{
  const inst = await launch(BASE_PORT + 5, [DOC]);
  await makeDirty(inst.page, '只读-保存');
  await inst.page.ev(`document.querySelector('button[title*="进入只读模式"]').click(); 'ok'`);
  await wait(300);
  check('已进入只读模式', await inst.page.ev(`document.querySelector('.canvas').classList.contains('read-only')`));
  await clickClose(inst.page);
  await wait(500);
  check('只读模式下关闭也会提示', await dialogOpen(inst.page));
  await clickDialog(inst.page, 2);
  const gone = await expectExit(inst, 8000);
  check('只读模式下保存并退出', gone !== null && gone.code === 0, JSON.stringify(gone));
  check('只读模式保存内容已写入', fileHas('只读-保存'));
  inst.close();
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} PASS`);
process.exit(failed ? 1 : 0);
