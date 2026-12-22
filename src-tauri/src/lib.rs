//! 光圈儿工具箱 — Tauri 2 外壳（Rust）
//!
//! 负责：主窗（macOS 风自绘标题栏）、桌面悬浮球 / 工具坞（dock 窗口，可拖动、
//! 可换左右边、点击只展开图标列）、系统托盘、可修改的全局热键（默认 Ctrl+Alt+Space）、
//! 单实例。前端（web/）负责全部 UI 与工具页面。

use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewUrl,
    WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

/// dock 收起时的逻辑尺寸（悬浮球 56 + 边缘留白）
const DOCK_COLLAPSED_W: f64 = 72.0;
const DOCK_COLLAPSED_H: f64 = 72.0;
/// dock 展开时的逻辑尺寸：图标列 56 + 间隙 10 + 提示卡 268 = 334，高 330
const DOCK_EXPANDED_W: f64 = 334.0;
const DOCK_EXPANDED_H: f64 = 330.0;
/// dock 距屏幕左/右边缘的逻辑留白
const DOCK_MARGIN: f64 = 12.0;
/// 全局热键默认值
const DEFAULT_SHORTCUT: &str = "Ctrl+Alt+Space";

/// 主窗是否被用户隐藏（不是关闭，是 hide）
static MAIN_VISIBLE: AtomicBool = AtomicBool::new(true);
/// dock 是否展开
static DOCK_EXPANDED: AtomicBool = AtomicBool::new(false);
/// 悬浮按钮总开关
static DOCK_ENABLED: AtomicBool = AtomicBool::new(true);
/// 拖动移动事件代际号（用于防抖吸附）
static MOVE_GEN: AtomicU64 = AtomicU64::new(0);
/// 上次注册全局快捷键的错误
static SHORTCUT_ERROR: Mutex<Option<String>> = Mutex::new(None);
/// 当前设置（首次读取时从 photon.json 加载）
static SETTINGS: Mutex<Option<AppSettings>> = Mutex::new(None);

fn default_shortcut() -> String {
    DEFAULT_SHORTCUT.to_string()
}
fn default_true() -> bool {
    true
}
fn default_edge() -> String {
    "right".to_string()
}
fn default_ratio() -> f64 {
    0.5
}

/// 应用设置（持久化到 photon.json）
#[derive(Serialize, Deserialize, Clone)]
struct AppSettings {
    #[serde(default = "default_shortcut")]
    shortcut: String,
    #[serde(default = "default_true")]
    shortcut_enabled: bool,
    #[serde(default = "default_edge")]
    dock_edge: String,
    #[serde(default = "default_ratio")]
    dock_offset_ratio: f64,
    #[serde(default = "default_true")]
    dock_enabled: bool,
    /// dock 当前所在显示器的物理左上角（用于多显示器恢复）
    #[serde(default)]
    dock_monitor: Option<[f64; 2]>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            shortcut: default_shortcut(),
            shortcut_enabled: true,
            dock_edge: default_edge(),
            dock_offset_ratio: default_ratio(),
            dock_enabled: true,
            dock_monitor: None,
        }
    }
}

/// 显示器几何（物理像素）
#[derive(Clone, Copy)]
struct Geo {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    scale: f64,
}

fn geo_from_monitor(m: &Monitor) -> Geo {
    let p = m.position();
    let s = m.size();
    Geo {
        x: p.x as f64,
        y: p.y as f64,
        w: s.width as f64,
        h: s.height as f64,
        scale: m.scale_factor(),
    }
}

/// 设置文件所在目录：PHOTON_SETTINGS_DIR → PHOTON_DATA_DIR 的父目录 →
/// %LOCALAPPDATA%\PhotonToolbox → exe 同目录 photon-data。
fn settings_dir() -> Option<PathBuf> {
    if let Ok(d) = std::env::var("PHOTON_SETTINGS_DIR") {
        if !d.trim().is_empty() {
            let p = PathBuf::from(d.trim());
            if std::fs::create_dir_all(&p).is_ok() {
                return Some(p);
            }
        }
    }
    if let Ok(d) = std::env::var("PHOTON_DATA_DIR") {
        if !d.trim().is_empty() {
            let p = PathBuf::from(d.trim());
            if let Some(parent) = p.parent() {
                if !parent.as_os_str().is_empty() && std::fs::create_dir_all(parent).is_ok() {
                    return Some(parent.to_path_buf());
                }
            }
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let p = PathBuf::from(local).join("PhotonToolbox");
        if std::fs::create_dir_all(&p).is_ok() {
            return Some(p);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join("photon-data");
            if std::fs::create_dir_all(&p).is_ok() {
                return Some(p);
            }
        }
    }
    None
}

fn settings_path() -> Option<PathBuf> {
    settings_dir().map(|d| d.join("photon.json"))
}

/// 读取设置文件（不缓存）
fn read_settings_file() -> AppSettings {
    if let Some(path) = settings_path() {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(mut s) = serde_json::from_str::<AppSettings>(&raw) {
                if s.shortcut.trim().is_empty() {
                    s.shortcut = DEFAULT_SHORTCUT.to_string();
                }
                if s.dock_edge != "left" && s.dock_edge != "right" {
                    s.dock_edge = default_edge();
                }
                s.dock_offset_ratio = s.dock_offset_ratio.clamp(0.0, 1.0);
                return s;
            }
        }
    }
    AppSettings::default()
}

/// 取得当前设置（首次调用时加载并缓存）
fn settings_get(app: &AppHandle) -> AppSettings {
    let mut guard = SETTINGS.lock().unwrap();
    if guard.is_none() {
        *guard = Some(read_settings_file());
    }
    let s = guard.clone().unwrap_or_default();
    DOCK_ENABLED.store(s.dock_enabled, Ordering::SeqCst);
    let _ = app;
    s
}

/// 原子写入设置文件并刷新缓存
fn settings_save(app: &AppHandle, mut s: AppSettings) {
    s.dock_offset_ratio = s.dock_offset_ratio.clamp(0.0, 1.0);
    if s.dock_edge != "left" && s.dock_edge != "right" {
        s.dock_edge = default_edge();
    }
    DOCK_ENABLED.store(s.dock_enabled, Ordering::SeqCst);
    if let Some(path) = settings_path() {
        if let Ok(text) = serde_json::to_string_pretty(&s) {
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, text.as_bytes()).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }
    let mut guard = SETTINGS.lock().unwrap();
    *guard = Some(s);
    let _ = app;
}

/// 按保存的显示器原点/参考点选择显示器几何；找不到时回退主显示器。
fn active_geo(app: &AppHandle, saved: Option<[f64; 2]>, point: Option<(f64, f64)>) -> Geo {
    let monitors = app.available_monitors().unwrap_or_default();
    if let Some([sx, sy]) = saved {
        for m in &monitors {
            let p = m.position();
            if (p.x as f64 - sx).abs() < 2.0 && (p.y as f64 - sy).abs() < 2.0 {
                return geo_from_monitor(m);
            }
        }
    }
    if let Some((px, py)) = point {
        for m in &monitors {
            let g = geo_from_monitor(m);
            if px >= g.x && px < g.x + g.w && py >= g.y && py < g.y + g.h {
                return g;
            }
        }
    }
    if let Some(m) = app.primary_monitor().ok().flatten() {
        return geo_from_monitor(&m);
    }
    if let Some(m) = monitors.first() {
        return geo_from_monitor(m);
    }
    Geo {
        x: 0.0,
        y: 0.0,
        w: 1536.0,
        h: 864.0,
        scale: 1.0,
    }
}

/// 设置 dock 窗口尺寸与位置（全部按物理像素计算；比当前值变化时才实际调整）
fn apply_dock_rect(app: &AppHandle, expanded: bool) -> Result<(), String> {
    let Some(win) = app.get_webview_window("dock") else {
        return Err("dock 窗口不存在".into());
    };
    let s = settings_get(app);
    let geo = active_geo(app, s.dock_monitor, None);
    let scale = geo.scale;
    let (lw, lh) = if expanded {
        (DOCK_EXPANDED_W, DOCK_EXPANDED_H)
    } else {
        (DOCK_COLLAPSED_W, DOCK_COLLAPSED_H)
    };
    let w = (lw * scale).round();
    let h = (lh * scale).round();
    let anchor_y = (s.dock_offset_ratio * geo.h).clamp(geo.y, geo.y + geo.h);
    let edge_left = s.dock_edge == "left";
    let x = if edge_left {
        geo.x + DOCK_MARGIN * scale
    } else {
        geo.x + geo.w - w - DOCK_MARGIN * scale
    };
    let min_y = geo.y + 6.0 * scale;
    let max_y = geo.y + geo.h - h - 6.0 * scale;
    let y = (anchor_y - h / 2.0).clamp(min_y.min(max_y), max_y);

    let cur_pos = win.outer_position().ok();
    let cur_size = win.outer_size().ok();
    let size_changed = cur_size
        .map(|p| {
            (p.width as f64 - w).abs() > 1.5 || (p.height as f64 - h).abs() > 1.5
        })
        .unwrap_or(true);
    let pos_changed = cur_pos
        .map(|p| (p.x as f64 - x).abs() > 1.5 || (p.y as f64 - y).abs() > 1.5)
        .unwrap_or(true);
    if size_changed {
        win.set_size(PhysicalSize::new(w.round() as u32, h.round() as u32))
            .map_err(|e| e.to_string())?;
    }
    if pos_changed || size_changed {
        win.set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 拖动结束后的吸附：按球心所在显示器和左右半屏决定贴边，保存位置比例。
fn snap_dock(app: &AppHandle) -> Result<(), String> {
    if DOCK_EXPANDED.load(Ordering::SeqCst) {
        return Ok(());
    }
    let Some(win) = app.get_webview_window("dock") else {
        return Err("dock 窗口不存在".into());
    };
    let pos = win.outer_position().map_err(|e| e.to_string())?;
    let size = win.outer_size().map_err(|e| e.to_string())?;
    let cx = pos.x as f64 + size.width as f64 / 2.0;
    let cy = pos.y as f64 + size.height as f64 / 2.0;
    let geo = active_geo(app, None, Some((cx, cy)));
    let edge = if cx < geo.x + geo.w / 2.0 {
        "left"
    } else {
        "right"
    };
    let ratio = if geo.h > 0.0 {
        ((cy - geo.y) / geo.h).clamp(0.0, 1.0)
    } else {
        0.5
    };
    let mut s = settings_get(app);
    s.dock_edge = edge.to_string();
    s.dock_offset_ratio = ratio;
    s.dock_monitor = Some([geo.x, geo.y]);
    settings_save(app, s.clone());
    apply_dock_rect(app, false)?;
    let _ = app.emit("dock-prefs", json!({"edge": edge}));
    Ok(())
}

/// 显示主窗并聚焦
fn show_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        MAIN_VISIBLE.store(true, Ordering::SeqCst);
    }
}

/// 隐藏主窗（保留在托盘）
fn hide_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    MAIN_VISIBLE.store(false, Ordering::SeqCst);
}

/// 切换主窗显隐
fn toggle_main(app: &AppHandle) {
    if MAIN_VISIBLE.load(Ordering::SeqCst) {
        hide_main(app);
    } else {
        show_main(app);
    }
}

fn set_dock_visible(app: &AppHandle, visible: bool) {
    if let Some(win) = app.get_webview_window("dock") {
        if visible {
            let _ = win.show();
            let _ = apply_dock_rect(app, DOCK_EXPANDED.load(Ordering::SeqCst));
        } else {
            let _ = win.hide();
        }
    }
    if let Ok(mut g) = SETTINGS.lock() {
        let _ = g.as_mut().map(|s| s.dock_enabled = visible);
    }
    // 写盘：DOCK_ENABLED 以便 settings_get 中的自动同步保持一致
    let mut s = settings_get(app);
    s.dock_enabled = visible;
    settings_save(app, s);
    DOCK_ENABLED.store(visible, Ordering::SeqCst);
}

// ---------------------------------------------------------------------------
// 全局快捷键
// ---------------------------------------------------------------------------

fn set_shortcut_error(msg: Option<String>) {
    if let Ok(mut g) = SHORTCUT_ERROR.lock() {
        *g = msg;
    }
}

fn shortcut_error() -> Option<String> {
    SHORTCUT_ERROR.lock().ok().and_then(|g| g.clone())
}

/// 先注销全部已注册的全局快捷键，再注册新的一个。返回 Err 时已注销全部。
fn register_global_shortcut(app: &AppHandle, accel: &str) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    gs.on_shortcut(accel, |app, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            toggle_main(app);
        }
    })
    .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Tauri 命令（前端 invoke 调用）
// ---------------------------------------------------------------------------

/// 查询完整设置（快捷键、dock 位置等）
#[tauri::command]
fn get_settings(app: AppHandle) -> serde_json::Value {
    let s = settings_get(&app);
    json!({
        "shortcut": s.shortcut,
        "shortcut_enabled": s.shortcut_enabled,
        "shortcut_error": shortcut_error(),
        "dock": {
            "edge": s.dock_edge,
            "offset_ratio": s.dock_offset_ratio,
            "enabled": s.dock_enabled,
        }
    })
}

/// 修改全局快捷键：重新注册，失败时回滚旧值
#[tauri::command]
fn set_shortcut(app: AppHandle, accelerator: String) -> serde_json::Value {
    let accel = accelerator.trim().to_string();
    if accel.is_empty() {
        return json!({"ok": false, "error": "快捷键不能为空"});
    }
    let s = settings_get(&app);
    let old = s.shortcut.clone();
    let old_enabled = s.shortcut_enabled;
    match register_global_shortcut(&app, &accel) {
        Ok(()) => {
            let mut ns = s;
            ns.shortcut = accel.clone();
            ns.shortcut_enabled = true;
            settings_save(&app, ns);
            set_shortcut_error(None);
            json!({"ok": true, "shortcut": accel})
        }
        Err(e) => {
            if old_enabled {
                let _ = register_global_shortcut(&app, &old);
            }
            json!({"ok": false, "error": format!("无法注册快捷键「{}」：{}（可能被其他程序占用或格式无效）", accel, e)})
        }
    }
}

/// 启用/停用全局呼出快捷键
#[tauri::command]
fn set_shortcut_enabled(app: AppHandle, enabled: bool) -> serde_json::Value {
    let mut s = settings_get(&app);
    if enabled {
        match register_global_shortcut(&app, &s.shortcut) {
            Ok(()) => {
                s.shortcut_enabled = true;
                settings_save(&app, s);
                set_shortcut_error(None);
                json!({"ok": true, "enabled": true})
            }
            Err(e) => {
                let msg = format!("无法注册快捷键「{}」：{}", s.shortcut, e);
                json!({"ok": false, "enabled": false, "error": msg})
            }
        }
    } else {
        let _ = app.global_shortcut().unregister_all();
        s.shortcut_enabled = false;
        settings_save(&app, s);
        set_shortcut_error(None);
        json!({"ok": true, "enabled": false})
    }
}

/// 展开 / 收起工具坞（展开 = 图标列 + 悬停提示卡）
#[tauri::command]
fn dock_set_expanded(app: AppHandle, expanded: bool) -> Result<(), String> {
    DOCK_EXPANDED.store(expanded, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window("dock") {
        let _ = win.set_always_on_top(true);
    }
    apply_dock_rect(&app, expanded)?;
    let s = settings_get(&app);
    let _ = app.emit(
        "dock-state",
        json!({"expanded": expanded, "edge": s.dock_edge}),
    );
    Ok(())
}

/// 拖动结束：吸附到最近一侧并记录位置（幂等）
#[tauri::command]
fn dock_drop(app: AppHandle) -> Result<(), String> {
    snap_dock(&app)
}

/// 手动换边（设置页/调试用）
#[tauri::command]
fn dock_set_edge(app: AppHandle, edge: String) -> Result<(), String> {
    if edge != "left" && edge != "right" {
        return Err("edge 只能是 left 或 right".into());
    }
    let mut s = settings_get(&app);
    s.dock_edge = edge.clone();
    settings_save(&app, s);
    apply_dock_rect(&app, DOCK_EXPANDED.load(Ordering::SeqCst))?;
    let _ = app.emit("dock-prefs", json!({"edge": edge}));
    Ok(())
}

/// 切换主窗显示
#[tauri::command]
fn main_toggle(app: AppHandle) {
    toggle_main(&app);
}

#[tauri::command]
fn main_show(app: AppHandle) {
    show_main(&app);
}

#[tauri::command]
fn main_hide(app: AppHandle) {
    hide_main(&app);
}

/// 退出应用
#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

/// 最小化主窗
#[tauri::command]
fn window_minimize(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.minimize();
    }
}

/// 最大化 / 还原主窗
#[tauri::command]
fn window_toggle_maximize(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_maximized().unwrap_or(false) {
            let _ = win.unmaximize();
        } else {
            let _ = win.maximize();
        }
    }
}

/// 查询当前 dock 状态
#[tauri::command]
fn dock_state(app: AppHandle) -> serde_json::Value {
    let s = settings_get(&app);
    json!({
        "expanded": DOCK_EXPANDED.load(Ordering::SeqCst),
        "enabled": DOCK_ENABLED.load(Ordering::SeqCst),
        "edge": s.dock_edge,
        "offset_ratio": s.dock_offset_ratio,
    })
}

/// 开关悬浮按钮
#[tauri::command]
fn dock_set_enabled(app: AppHandle, enabled: bool) {
    set_dock_visible(&app, enabled);
}

/// 从悬浮工具坞打开某个工具：收起 dock，唤起主窗并切换到该工具
#[tauri::command]
fn open_tool(app: AppHandle, tool_id: String) {
    DOCK_EXPANDED.store(false, Ordering::SeqCst);
    let _ = apply_dock_rect(&app, false);
    let s = settings_get(&app);
    let _ = app.emit(
        "dock-state",
        json!({"expanded": false, "edge": s.dock_edge}),
    );
    show_main(&app);
    let _ = app.emit("open-tool", tool_id);
}

/// 解析 WebView2 数据目录：优先 PHOTON_DATA_DIR，其次 LOCALAPPDATA，最后回退到 exe 同目录
fn resolve_data_dir() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("PHOTON_DATA_DIR") {
        if !dir.trim().is_empty() {
            let p = PathBuf::from(dir.trim());
            if std::fs::create_dir_all(&p).is_ok() {
                return Some(p);
            }
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local).join("PhotonToolbox").join("webview2"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("photon-data").join("webview2"));
        }
    }
    for c in candidates {
        if std::fs::create_dir_all(&c).is_ok() {
            return Some(c);
        }
    }
    None
}

/// 查找「光圈儿聊天记录」项目目录（支持 exe 同目录与开发目录向上查找）
fn find_lanxin_dir() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("PHOTON_LANXIN_DIR") {
        let p = PathBuf::from(dir);
        if p.join("lanxin_gui").is_dir() {
            return Some(p);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent().map(|p| p.to_path_buf());
        // 先在 exe 同目录继续找，再逐级向上
        let mut steps = 0;
        while let Some(dir) = cur {
            let cand = dir.join("lanxin-chat-reader");
            if cand.join("lanxin_gui").is_dir() {
                return Some(cand);
            }
            cur = dir.parent().map(|p| p.to_path_buf());
            steps += 1;
            if steps > 10 {
                break;
            }
        }
    }
    // 兜底：当前工作目录
    let cwd = std::env::current_dir().ok()?;
    let cand = cwd.join("lanxin-chat-reader");
    if cand.join("lanxin_gui").is_dir() {
        return Some(cand);
    }
    None
}

/// 启动「光圈儿工作台」Python 后端（仅当未运行时由前端调用）
#[tauri::command]
fn lanxin_start_backend() -> serde_json::Value {
    // 若已经有健康服务在运行，直接返回
    if let Ok(resp) = std::net::TcpStream::connect("127.0.0.1:8765") {
        drop(resp);
        return json!({"ok": true, "message": "工作台后端已在运行", "url": "http://127.0.0.1:8765"});
    }
    let Some(dir) = find_lanxin_dir() else {
        return json!({"ok": false, "message": "未找到 lanxin-chat-reader 目录，请设置 PHOTON_LANXIN_DIR 或把项目放在工具箱旁边"});
    };
    let python = if PathBuf::from(r"C:\Python314\python.exe").exists() {
        r"C:\Python314\python.exe".to_string()
    } else {
        "python".to_string()
    };
    let mut cmd = Command::new(&python);
    cmd.args(["-X", "utf8", "-m", "lanxin_gui", "--no-open", "--port", "8765"])
        .current_dir(&dir);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    match cmd.spawn() {
        Ok(child) => json!({
            "ok": true,
            "message": format!("已启动工作台后端（PID {}），请稍候点击重试", child.id()),
            "url": "http://127.0.0.1:8765"
        }),
        Err(e) => json!({"ok": false, "message": format!("启动失败：{e}（请确认 Python 3.14 可用）")}),
    }
}

pub fn run() {
    tauri::Builder::default()
        // 单实例：第二次启动时唤起主窗
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_settings,
            set_shortcut,
            set_shortcut_enabled,
            dock_set_expanded,
            dock_drop,
            dock_set_edge,
            main_toggle,
            main_show,
            main_hide,
            app_quit,
            window_minimize,
            window_toggle_maximize,
            dock_state,
            dock_set_enabled,
            open_tool,
            lanxin_start_backend
        ])
        .setup(|app| {
            let handle = app.handle().clone();

            // 读取并加载设置
            let initial = settings_get(&handle);
            DOCK_EXPANDED.store(false, Ordering::SeqCst);

            // 注册全局热键（失败则回退默认值并记录错误）
            if initial.shortcut_enabled {
                if let Err(e) = register_global_shortcut(&handle, &initial.shortcut) {
                    if initial.shortcut != DEFAULT_SHORTCUT {
                        if let Err(e2) = register_global_shortcut(&handle, DEFAULT_SHORTCUT) {
                            set_shortcut_error(Some(format!(
                                "无法注册快捷键「{}」：{}；默认快捷键也失败：{}",
                                initial.shortcut, e, e2
                            )));
                        } else {
                            set_shortcut_error(Some(format!(
                                "无法注册快捷键「{}」：{}（已临时回退为默认快捷键）",
                                initial.shortcut, e
                            )));
                        }
                    } else {
                        set_shortcut_error(Some(format!(
                            "无法注册快捷键「{}」：{}",
                            initial.shortcut, e
                        )));
                    }
                }
            }

            // WebView2 数据目录：PHOTON_DATA_DIR → LOCALAPPDATA → exe 同目录回退
            let data_dir = resolve_data_dir();
            let main_builder = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::App("index.html".into()),
            )
            .title("光圈儿工具箱")
            .inner_size(1200.0, 780.0)
            .min_inner_size(960.0, 620.0)
            .decorations(false)
            .transparent(true)
            .shadow(true)
            .resizable(true)
            .center()
            .visible(true);
            let main_builder = match &data_dir {
                Some(dir) => main_builder.data_directory(PathBuf::from(dir)),
                None => main_builder,
            };
            let main = main_builder
                .build()
                .map_err(|e| format!("创建主窗失败: {e}"))?;
            // macOS 风格的半透明毛玻璃：Win10 用 Acrylic，Win11 用 Mica，macOS 用 Vibrancy
            #[cfg(target_os = "windows")]
            {
                use window_vibrancy::apply_acrylic;
                let _ = apply_acrylic(&main, Some((243, 245, 248, 205)));
            }
            #[cfg(target_os = "macos")]
            {
                use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};
                let _ = apply_vibrancy(&main, NSVisualEffectMaterial::HudWindow, None, None);
            }
            // 关闭时改为隐藏到托盘（阻止退出）
            let main_handle = handle.clone();
            main.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    hide_main(&main_handle);
                }
            });

            // ---- dock 悬浮窗：透明、无边框、置顶、不占任务栏 ----
            let dock_builder = WebviewWindowBuilder::new(
                app,
                "dock",
                WebviewUrl::App("dock.html".into()),
            )
            .title("光圈儿工具坞")
            .inner_size(DOCK_COLLAPSED_W, DOCK_COLLAPSED_H)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .visible(true);
            let dock_builder = match &data_dir {
                Some(dir) => dock_builder.data_directory(PathBuf::from(dir)),
                None => dock_builder,
            };
            let dock = dock_builder
                .build()
                .map_err(|e| format!("创建 dock 窗口失败: {e}"))?;
            // 强制置顶（部分 Windows 环境下 builder 选项不生效）
            let _ = dock.set_always_on_top(true);
            let _ = apply_dock_rect(&handle, false);
            let dock_handle = handle.clone();
            dock.on_window_event(move |event| match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = dock_handle.emit("dock-close-requested", ());
                }
                tauri::WindowEvent::Destroyed => {
                    DOCK_ENABLED.store(false, Ordering::SeqCst);
                }
                tauri::WindowEvent::Moved(_) => {
                    // 拖动过程中会连续触发 Moved：防抖 260ms 后吸附到最近一侧
                    if DOCK_EXPANDED.load(Ordering::SeqCst) {
                        return;
                    }
                    let gen = MOVE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
                    let app2 = dock_handle.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(260));
                        if MOVE_GEN.load(Ordering::SeqCst) == gen {
                            let _ = snap_dock(&app2);
                        }
                    });
                }
                _ => {}
            });

            // ---- 系统托盘 ----
            let show_item = MenuItem::with_id(app, "show", "打开主窗", true, None::<&str>)?;
            let toggle_dock_item =
                MenuItem::with_id(app, "dock", "显示悬浮按钮", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &show_item,
                    &PredefinedMenuItem::separator(app)?,
                    &toggle_dock_item,
                    &PredefinedMenuItem::separator(app)?,
                    &quit_item,
                ],
            )?;
            TrayIconBuilder::with_id("photon-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("光圈儿工具箱")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "show" => show_main(app),
                    "dock" => {
                        let next = !DOCK_ENABLED.load(Ordering::SeqCst);
                        set_dock_visible(app, next);
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        toggle_main(app);
                    }
                })
                .build(app)?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("启动光圈儿工具箱失败");
}
