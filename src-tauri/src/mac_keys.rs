//! macOS 原生按键桥。
//!
//! macOS 上 NSApplication 先把 ⌘ 组合键当作菜单 key equivalent 处理，而
//! Tauri 把 WebView 作为子视图创建后，wry 为规避 tauri-apps/tauri#9426
//! 在 `performKeyEquivalent:` 里直接返回 NO —— 结果是 JavaScript 的
//! `keydown` 根本收不到任何 ⌘ 组合键，`src/shell/App.tsx` 里的整张快捷键
//! 表在 macOS 上等于失效（Ctrl / 普通按键不受影响）。
//!
//! 这里装一个 AppKit 本地事件监视器，在事件交给菜单 / 窗口分派之前截住
//! 应用自己处理的 ⌘ 组合键，转成 `mac-key` 事件发给前端；前端用合成的
//! KeyboardEvent 重放，走的是与 Windows / Linux 完全相同的 `keydown`
//! 处理逻辑（见 `src/lib/macKeys.ts`）。
//!
//! * 文本输入框聚焦时，撤销 / 复制 / 粘贴 / 全选 / 删除等组合键放回给
//!   系统菜单（前端通过 `mac_keys_editing` 同步焦点状态），保留原生文本编辑；
//! * ⌘Q 在监视器里直接走未保存检查（`request_user_exit`），不再交给
//!   NSApp 的 terminate：菜单里的 `quit` 项仍保留（鼠标点击可用，也负责在
//!   菜单栏显示 ⌘Q），键盘路径由监视器先消费，不会重复触发。

/// 前端在文本输入框获得 / 失去焦点时调用，告诉原生侧当前是否处于文本编辑。
/// 非 macOS 平台只是空操作，命令名在所有平台都注册，前端无需分平台调用。
#[tauri::command]
pub fn mac_keys_editing(editing: bool) {
    #[cfg(target_os = "macos")]
    imp::set_editing(editing);
    #[cfg(not(target_os = "macos"))]
    let _ = editing;
}

/// 在应用启动时安装本地按键监视器（仅 macOS）。
#[cfg(target_os = "macos")]
pub fn install(app: &tauri::AppHandle) {
    imp::install(app);
}

#[cfg(target_os = "macos")]
mod imp {
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, Ordering};

    use block2::{DynBlock, RcBlock};
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags};
    use serde::Serialize;
    use tauri::{AppHandle, Emitter};

    /// 这个组合键在文本输入框聚焦时交还给系统（原生复制 / 粘贴 / 撤销 / 全选）。
    const FIELD_NATIVE: bool = true;
    const APP_ACTION: bool = false;

    /// 一条应用快捷键：macOS 虚拟键码 + 修饰键（⌘ 固定按下），以及它对应的
    /// 浏览器键名——和 `src/shell/App.tsx` 里 `keydown` 表的判断分支一一对应，
    /// 改那张表时这里必须同步。
    struct Combo {
        keycode: u16,
        shift: bool,
        alt: bool,
        in_field_native: bool,
        code: &'static str,
        key: &'static str,
    }

    const fn combo(
        keycode: u16,
        shift: bool,
        alt: bool,
        in_field_native: bool,
        code: &'static str,
        key: &'static str,
    ) -> Combo {
        Combo { keycode, shift, alt, in_field_native, code, key }
    }

    // macOS 虚拟键码（ANSI 布局）：A=0 S=1 D=2 Z=6 X=7 C=8 V=9 B=11 Q=12
    // R=15 Y=16 Equal=24 Minus=27 Digit0=29 O=31 I=34 Enter=36 L=37 K=40
    // Semicolon=41 Slash=44 N=45 Backspace=51
    const COMBOS: &[Combo] = &[
        combo(1, false, false, APP_ACTION, "KeyS", "s"),          // 保存
        combo(1, true, false, APP_ACTION, "KeyS", "s"),           // 另存为
        combo(31, false, false, APP_ACTION, "KeyO", "o"),         // 打开
        combo(45, false, false, APP_ACTION, "KeyN", "n"),         // 新建
        combo(45, true, false, APP_ACTION, "KeyN", "n"),          // 插入备注
        combo(45, false, true, APP_ACTION, "KeyN", "n"),          // 插入画布页
        combo(6, false, false, FIELD_NATIVE, "KeyZ", "z"),        // 撤销
        combo(6, true, false, FIELD_NATIVE, "KeyZ", "z"),         // 重做
        combo(16, false, false, APP_ACTION, "KeyY", "y"),         // 重做
        combo(0, false, false, FIELD_NATIVE, "KeyA", "a"),        // 全选
        combo(2, false, false, APP_ACTION, "KeyD", "d"),          // 复制分支
        combo(7, false, false, FIELD_NATIVE, "KeyX", "x"),        // 剪切
        combo(8, false, false, FIELD_NATIVE, "KeyC", "c"),        // 复制
        combo(8, false, true, APP_ACTION, "KeyC", "c"),           // 复制样式
        combo(9, false, false, FIELD_NATIVE, "KeyV", "v"),        // 粘贴
        combo(9, false, true, APP_ACTION, "KeyV", "v"),           // 粘贴样式
        combo(15, false, false, APP_ACTION, "KeyR", "r"),         // 回到中心主题
        combo(15, true, false, APP_ACTION, "KeyR", "r"),          // 建立联系
        combo(40, false, false, APP_ACTION, "KeyK", "k"),         // 插入网页链接
        combo(44, false, false, APP_ACTION, "Slash", "/"),        // 折叠 / 展开
        combo(44, true, false, APP_ACTION, "Slash", "/"),         // 快捷键帮助
        combo(44, false, true, APP_ACTION, "Slash", "/"),         // 全部折叠
        combo(41, false, false, APP_ACTION, "Semicolon", ";"),    // 只看当前分支
        combo(29, false, false, APP_ACTION, "Digit0", "0"),       // 实际大小
        combo(29, false, true, APP_ACTION, "Digit0", "0"),        // 清除样式
        combo(24, false, false, APP_ACTION, "Equal", "="),        // 放大
        combo(27, false, false, APP_ACTION, "Minus", "-"),        // 缩小
        combo(51, false, false, FIELD_NATIVE, "Backspace", "Backspace"), // 删除单个主题
        combo(36, false, false, FIELD_NATIVE, "Enter", "Enter"),  // 插入父主题
        combo(11, true, false, APP_ACTION, "KeyB", "b"),          // 外框
        combo(37, true, false, APP_ACTION, "KeyL", "l"),          // 标签
        combo(34, true, false, APP_ACTION, "KeyI", "i"),          // 插入图片
    ];

    /// 前端文本输入框（input / textarea / contenteditable）是否聚焦。
    static EDITING: AtomicBool = AtomicBool::new(false);

    #[derive(Clone, Serialize)]
    struct MacKeyPayload {
        code: &'static str,
        key: &'static str,
        shift: bool,
        alt: bool,
    }

    pub(super) fn set_editing(editing: bool) {
        EDITING.store(editing, Ordering::Relaxed);
    }

    pub(super) fn install(app: &AppHandle) {
        let handle = app.clone();
        let block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
            let native = unsafe { event.as_ref() };
            let flags = native.modifierFlags();
            // 只接管带 ⌘ 的组合；Ctrl / Option-only 等照常交给 WebView。
            if !flags.contains(NSEventModifierFlags::Command)
                || flags.contains(NSEventModifierFlags::Control)
            {
                return event.as_ptr();
            }
            let shift = flags.contains(NSEventModifierFlags::Shift);
            let alt = flags.contains(NSEventModifierFlags::Option);
            let keycode = native.keyCode();

            // ⌘Q：先过未保存检查（弹「保存 / 不保存 / 取消」或直接退出）。
            if !shift && !alt && keycode == 12 {
                crate::request_user_exit(&handle);
                return std::ptr::null_mut();
            }

            let Some(combo) = COMBOS
                .iter()
                .find(|c| c.keycode == keycode && c.shift == shift && c.alt == alt)
            else {
                return event.as_ptr();
            };
            // 正在输入文字：撤销 / 复制 / 粘贴 / 全选等让系统原生菜单处理。
            if combo.in_field_native && EDITING.load(Ordering::Relaxed) {
                return event.as_ptr();
            }

            let payload = MacKeyPayload { code: combo.code, key: combo.key, shift, alt };
            let _ = handle.emit("mac-key", payload);
            // 消费掉事件：菜单的默认 Undo / Copy / Paste 项不会拿到它。
            std::ptr::null_mut()
        });
        let block: &DynBlock<dyn Fn(NonNull<NSEvent>) -> *mut NSEvent> = &block;
        let monitor = unsafe {
            NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, block)
        };
        // 监视器要活到进程结束；令牌只在 removeMonitor 时有用，这里随应用
        // 生命周期泄漏即可（Retained<AnyObject> 不是 Send，不能放静态里）。
        if let Some(monitor) = monitor {
            std::mem::forget(monitor);
        }
    }
}
