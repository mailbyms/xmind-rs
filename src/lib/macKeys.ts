// macOS 快捷键桥（配合 `src-tauri/src/mac_keys.rs`）。
//
// macOS 上 ⌘ 组合键先被 NSApplication 当作菜单 key equivalent 处理，
// WebView 里的 JavaScript `keydown` 收不到它们（见 App.tsx 的快捷键表在
// macOS 上整体失效的原因）。原生侧装了本地 NSEvent 监视器，把应用自己处理
// 的 ⌘ 组合键转成 `mac-key` 事件；这里把它重放成一个合成的 KeyboardEvent，
// 交给 App.tsx 里原有的 window keydown 逻辑处理——Windows / Linux 的行为
// 与判定逻辑因此保持不变。
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export interface MacKeyPayload {
  /** DOM `KeyboardEvent.code`，例如 `KeyS` / `Slash` / `Backspace`。 */
  code: string;
  /** DOM `KeyboardEvent.key`，例如 `s` / `/` / `Enter`。 */
  key: string;
  shift: boolean;
  alt: boolean;
}

/** 与 App.tsx 的 keydown 处理保持同一套“可编辑控件”判定。 */
const EDITABLE = 'input, textarea, select, [contenteditable="true"]';

export const isMacPlatform = (): boolean => {
  if (typeof navigator === 'undefined') return false;
  const platform = navigator.platform || navigator.userAgent;
  return /Mac/i.test(platform);
};

function dispatchSyntheticKey(payload: MacKeyPayload): void {
  const active = document.activeElement;
  const target = active instanceof HTMLElement ? active : document.body;
  if (!target) return;
  const event = new KeyboardEvent('keydown', {
    key: payload.key,
    code: payload.code,
    bubbles: true,
    cancelable: true,
    metaKey: true,
    shiftKey: payload.shift,
    altKey: payload.alt,
  });
  target.dispatchEvent(event);
}

/**
 * 文本输入框聚焦时让原生侧把撤销 / 复制 / 粘贴 / 全选 / 删除等组合键
 * 放回系统菜单（保留原生文本编辑）。焦点会在输入框卸载时静默丢失，
 * 所以除了 focus 事件，还定期对账一次（只在状态变化时才发 IPC）。
 */
function trackEditing(): () => void {
  let last: boolean | null = null;
  const report = () => {
    const active = document.activeElement;
    const editing = active instanceof HTMLElement && active.matches(EDITABLE);
    if (editing === last) return;
    last = editing;
    void invoke('mac_keys_editing', { editing }).catch(() => undefined);
  };
  const onFocusIn = () => report();
  const onFocusOut = () => window.setTimeout(report, 0);
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('focusout', onFocusOut);
  const timer = window.setInterval(report, 200);
  report();
  return () => {
    document.removeEventListener('focusin', onFocusIn);
    document.removeEventListener('focusout', onFocusOut);
    window.clearInterval(timer);
  };
}

/** 安装 macOS 按键桥；只在 macOS 上生效，返回清理函数。 */
export function installMacKeyBridge(): () => void {
  let disposed = false;
  let unlisten: (() => void) | undefined;
  let stopEditing: (() => void) | undefined;

  void listen<MacKeyPayload>('mac-key', (event) => {
    if (!disposed) dispatchSyntheticKey(event.payload);
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => undefined);

  stopEditing = trackEditing();

  return () => {
    disposed = true;
    unlisten?.();
    stopEditing?.();
  };
}
