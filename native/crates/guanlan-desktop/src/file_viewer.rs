use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{DragDropEvent, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use crate::config::{
    default_config_path, load_quick_file_bounds, match_registered_workspace,
    save_quick_file_bounds, QuickFileWindowBounds,
};
use crate::system_bridge::{
    open_in_external_editor as bridge_open_external_editor, reveal_absolute_file,
    strip_win_verbatim_prefix, validate_relative_segments, write_clipboard_text_impl,
};

const TEXT_LIMIT: u64 = 4 * 1024 * 1024;
const MEDIA_LIMIT: u64 = 32 * 1024 * 1024;
static SAVE_SEQ: AtomicU64 = AtomicU64::new(1);

type FileSignature = (u64, Option<SystemTime>);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchedWorkspaceInfo {
    pub root: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFileMeta {
    pub name: String,
    pub full_path: String,
    pub mime_type: Option<&'static str>,
    pub matched_workspace: Option<MatchedWorkspaceInfo>,
    /// true 时窗口内不读字节，前端渲染「用系统默认播放器打开」handoff 卡
    pub media_handoff: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SiblingFileEntry {
    pub name: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
    pub is_current: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOpenedFileOk {
    pub saved: bool,
    pub bytes: usize,
}

struct ViewerState {
    current_path: PathBuf,
    last_seen_sig: Option<FileSignature>,
    last_self_write_sig: Option<FileSignature>,
    allowed_dropped_paths: Vec<PathBuf>,
    config_path: Option<PathBuf>,
}

fn mime_type(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "md" | "markdown" => Some("text/markdown"),
        "txt" | "log" | "json" | "csv" | "yaml" | "yml" | "toml" => Some("text/plain"),
        "pdf" => Some("application/pdf"),
        "svg" => Some("image/svg+xml"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn is_video_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "mp4"
                    | "m4v"
                    | "mkv"
                    | "webm"
                    | "mov"
                    | "qt"
                    | "avi"
                    | "wmv"
                    | "flv"
                    | "f4v"
                    | "mpg"
                    | "mpeg"
                    | "mpe"
                    | "3gp"
                    | "3g2"
                    | "m2ts"
                    | "vob"
                    | "rmvb"
                    | "rm"
                    | "asf"
                    | "ogv"
            )
        })
}

fn image_mime_type(path: &Path) -> Option<&'static str> {
    match mime_type(path) {
        Some(m @ ("image/svg+xml" | "image/png" | "image/jpeg" | "image/webp" | "image/gif")) => {
            Some(m)
        }
        _ => None,
    }
}

fn file_signature(path: &Path) -> Option<FileSignature> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    Some((meta.len(), meta.modified().ok()))
}

fn normalize_newlines(s: &str) -> String {
    s.replace("\r\n", "\n")
}

fn decode_percent_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == b'%' && idx + 2 < bytes.len() {
            let hex_slice = &input[idx + 1..idx + 3];
            if let Ok(val) = u8::from_str_radix(hex_slice, 16) {
                out.push(val);
                idx += 3;
                continue;
            }
        }
        out.push(bytes[idx]);
        idx += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_owned())
}

fn read_file(path: &Path) -> Result<Vec<u8>, String> {
    let mime = mime_type(path).ok_or("观澜暂不支持单独阅读此格式。")?;
    let limit = if mime.starts_with("text/") {
        TEXT_LIMIT
    } else {
        MEDIA_LIMIT
    };
    let too_large = || format!("文件超过单文件阅读上限（{} MiB）。", limit / (1024 * 1024));
    let read_error = |e: std::io::Error| format!("无法读取文件：{e}");
    let meta = fs::metadata(path).map_err(read_error)?;
    if !meta.is_file() {
        return Err("请选择一个普通文件。".into());
    }
    if meta.len() > limit {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    File::open(path)
        .map_err(read_error)?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(read_error)?;
    if bytes.len() as u64 > limit {
        return Err(too_large());
    }
    Ok(bytes)
}

pub fn save_file_with_cas(
    path: &Path,
    original_content: &str,
    new_content: &str,
) -> Result<usize, String> {
    let Some(mime) = mime_type(path) else {
        return Err("不支持保存此格式的文件。".into());
    };
    if !mime.starts_with("text/") {
        return Err("仅支持保存文本与 Markdown 文件。".into());
    }
    if new_content.len() as u64 > TEXT_LIMIT {
        return Err("内容超过单文件 4 MiB 上限，已拒绝保存。".into());
    }
    let disk = fs::read_to_string(path).map_err(|e| format!("读取原文件失败：{e}"))?;
    if normalize_newlines(&disk) != normalize_newlines(original_content) {
        return Err("CONFLICT: 原文件已被外部修改（磁盘内容与阅读快照不一致）".into());
    }
    let parent = path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let file_name = path
        .file_name()
        .map(std::ffi::OsStr::to_string_lossy)
        .unwrap_or_else(|| "file".into());
    let seq = SAVE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(
        ".{file_name}.guanlan-qf-{}-{seq}.tmp",
        std::process::id()
    ));
    let write_res = (|| -> Result<(), String> {
        let mut writer = File::create(&tmp).map_err(|e| format!("创建临时文件失败：{e}"))?;
        writer
            .write_all(new_content.as_bytes())
            .map_err(|e| format!("写入临时文件失败：{e}"))?;
        writer
            .flush()
            .map_err(|e| format!("刷新写入缓冲失败：{e}"))?;
        writer
            .sync_all()
            .map_err(|e| format!("同步磁盘失败：{e}"))?;
        drop(writer);
        fs::rename(&tmp, path).map_err(|e| format!("原子落盘失败：{e}"))?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(new_content.len())
}

pub fn read_local_image_in_parent(
    current_file: &Path,
    rel_path: &str,
) -> Result<(Vec<u8>, &'static str), String> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() {
        return Err("图片路径为空".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
    {
        return Err("仅支持读取本地相对路径图片".into());
    }
    let without_query = trimmed.split('#').next().unwrap_or(trimmed);
    let without_params = without_query.split('?').next().unwrap_or(without_query);
    let decoded = decode_percent_utf8(without_params);
    let segments = validate_relative_segments(&decoded, false).map_err(|e| e.message)?;
    if segments.is_empty() {
        return Err("图片路径无效".into());
    }
    let parent = current_file
        .parent()
        .ok_or_else(|| "无法定位当前文件父目录".to_owned())?;
    let canon_parent = fs::canonicalize(parent).map_err(|e| format!("父目录不可访问：{e}"))?;
    let mut candidate = canon_parent.clone();
    for seg in &segments {
        candidate.push(seg);
    }
    let canon_candidate =
        fs::canonicalize(&candidate).map_err(|e| format!("本地图片不存在：{e}"))?;
    if !canon_candidate.starts_with(&canon_parent) {
        return Err("拒绝越界访问父目录之外的图片".into());
    }
    let mime = image_mime_type(&canon_candidate)
        .ok_or_else(|| "仅支持 png / jpg / webp / gif / svg 本地图片".to_owned())?;
    let meta = fs::metadata(&canon_candidate).map_err(|e| format!("读取图片失败：{e}"))?;
    if !meta.is_file() || meta.len() > MEDIA_LIMIT {
        return Err("图片文件不可读取或超过 32 MiB 上限".into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    File::open(&canon_candidate)
        .map_err(|e| format!("打开图片失败：{e}"))?
        .take(MEDIA_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取图片失败：{e}"))?;
    if bytes.len() as u64 > MEDIA_LIMIT {
        return Err("图片超过 32 MiB 上限".into());
    }
    Ok((bytes, mime))
}

pub fn list_siblings_in_parent(current_file: &Path) -> Vec<SiblingFileEntry> {
    let Some(parent) = current_file.parent() else {
        return Vec::new();
    };
    let current_name = current_file
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let Ok(entries) = fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let is_current = name == current_name;
        let is_md = mime_type(&path) == Some("text/markdown");
        if !is_md && !is_current {
            continue;
        }
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(SiblingFileEntry {
            name,
            size_bytes: meta.len(),
            modified_ms,
            is_current,
        });
    }
    out.sort_by_key(|a| a.name.to_lowercase());
    out
}

pub fn resolve_sibling_path(current_file: &Path, sibling_name: &str) -> Result<PathBuf, String> {
    let segments = validate_relative_segments(sibling_name, false).map_err(|e| e.message)?;
    if segments.len() != 1 {
        return Err("仅支持切换到同目录下的直接兄弟文件".into());
    }
    let parent = current_file
        .parent()
        .ok_or_else(|| "无法定位当前文件父目录".to_owned())?;
    let canon_parent = fs::canonicalize(parent).map_err(|e| format!("父目录不可访问：{e}"))?;
    let candidate = canon_parent.join(&segments[0]);
    let canon_candidate =
        fs::canonicalize(&candidate).map_err(|e| format!("目标文件不存在：{e}"))?;
    if !canon_candidate.starts_with(&canon_parent) || !canon_candidate.is_file() {
        return Err("目标文件无效或越出当前目录".into());
    }
    if mime_type(&canon_candidate).is_none() {
        return Err("观澜暂不支持单独阅读此格式。".into());
    }
    Ok(strip_win_verbatim_prefix(&canon_candidate))
}

fn opened_file_meta(path: &Path, config_path: Option<&Path>) -> OpenedFileMeta {
    let clean = strip_win_verbatim_prefix(path);
    let name = clean
        .file_name()
        .unwrap_or(clean.as_os_str())
        .to_string_lossy()
        .into_owned();
    let matched_workspace =
        match_registered_workspace(config_path, &clean).map(|entry| MatchedWorkspaceInfo {
            root: entry.root,
            name: entry.name,
        });
    OpenedFileMeta {
        name,
        full_path: clean.to_string_lossy().into_owned(),
        mime_type: mime_type(&clean),
        matched_workspace,
        media_handoff: is_video_path(&clean),
    }
}

#[tauri::command]
async fn read_opened_file(
    state: tauri::State<'_, Arc<Mutex<ViewerState>>>,
) -> Result<tauri::ipc::Response, String> {
    let path = {
        let mut guard = state.lock().map_err(|_| "状态锁异常".to_owned())?;
        guard.last_seen_sig = file_signature(&guard.current_path);
        guard.current_path.clone()
    };
    tauri::async_runtime::spawn_blocking(move || read_file(&path).map(tauri::ipc::Response::new))
        .await
        .map_err(|e| format!("读取文件失败：{e}"))?
}

#[tauri::command]
async fn save_opened_file(
    state: tauri::State<'_, Arc<Mutex<ViewerState>>>,
    original_content: String,
    new_content: String,
) -> Result<SaveOpenedFileOk, String> {
    let path = {
        let guard = state.lock().map_err(|_| "状态锁异常".to_owned())?;
        guard.current_path.clone()
    };
    let state_arc = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = save_file_with_cas(&path, &original_content, &new_content)?;
        let sig = file_signature(&path);
        if let Ok(mut guard) = state_arc.lock() {
            if guard.current_path == path {
                guard.last_self_write_sig = sig;
                guard.last_seen_sig = sig;
            }
        }
        Ok(SaveOpenedFileOk { saved: true, bytes })
    })
    .await
    .map_err(|e| format!("保存失败：{e}"))?
}

#[tauri::command]
async fn read_opened_local_image(
    state: tauri::State<'_, Arc<Mutex<ViewerState>>>,
    rel_path: String,
) -> Result<tauri::ipc::Response, String> {
    let current_file = {
        let guard = state.lock().map_err(|_| "状态锁异常".to_owned())?;
        guard.current_path.clone()
    };
    tauri::async_runtime::spawn_blocking(move || {
        let (bytes, _) = read_local_image_in_parent(&current_file, &rel_path)?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| format!("读取本地图片失败：{e}"))?
}

#[tauri::command]
async fn list_opened_siblings(
    state: tauri::State<'_, Arc<Mutex<ViewerState>>>,
) -> Result<Vec<SiblingFileEntry>, String> {
    let current_file = {
        let guard = state.lock().map_err(|_| "状态锁异常".to_owned())?;
        guard.current_path.clone()
    };
    tauri::async_runtime::spawn_blocking(move || list_siblings_in_parent(&current_file))
        .await
        .map_err(|e| format!("读取同目录文档失败：{e}"))
}

#[tauri::command]
fn switch_opened_file(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<Mutex<ViewerState>>>,
    sibling_name: String,
) -> Result<OpenedFileMeta, String> {
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_owned())?;
    let next_path = resolve_sibling_path(&guard.current_path, &sibling_name)?;
    guard.current_path = next_path.clone();
    guard.last_seen_sig = file_signature(&next_path);
    guard.last_self_write_sig = None;
    let meta = opened_file_meta(&next_path, guard.config_path.as_deref());
    let _ = window.set_title(&format!("{} · 观澜", meta.name));
    Ok(meta)
}

#[tauri::command]
fn open_dropped_file(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<Mutex<ViewerState>>>,
    abs_path: String,
) -> Result<OpenedFileMeta, String> {
    let mut guard = state.lock().map_err(|_| "状态锁异常".to_owned())?;
    let candidate = strip_win_verbatim_prefix(Path::new(&abs_path));
    let matched = guard
        .allowed_dropped_paths
        .iter()
        .find(|p| **p == candidate)
        .cloned()
        .ok_or_else(|| "仅支持打开由系统拖拽进入窗口的文件".to_owned())?;
    if mime_type(&matched).is_none() && !is_video_path(&matched) {
        return Err("观澜暂不支持单独阅读此格式。".into());
    }
    guard.current_path = matched.clone();
    guard.last_seen_sig = file_signature(&matched);
    guard.last_self_write_sig = None;
    let meta = opened_file_meta(&matched, guard.config_path.as_deref());
    let _ = window.set_title(&format!("{} · 观澜", meta.name));
    Ok(meta)
}

#[tauri::command]
fn set_always_on_top(window: tauri::WebviewWindow, pinned: bool) -> Result<bool, String> {
    window
        .set_always_on_top(pinned)
        .map_err(|e| format!("切换窗口置顶失败：{e}"))?;
    Ok(pinned)
}

#[tauri::command]
fn start_window_drag(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .start_dragging()
        .map_err(|e| format!("窗口拖拽失败：{e}"))
}

#[tauri::command]
fn minimize_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .minimize()
        .map_err(|e| format!("最小化窗口失败：{e}"))
}

#[tauri::command]
fn toggle_maximize_window(window: tauri::WebviewWindow) -> Result<bool, String> {
    let is_max = window
        .is_maximized()
        .map_err(|e| format!("读取窗口状态失败：{e}"))?;
    if is_max {
        window
            .unmaximize()
            .map_err(|e| format!("还原窗口失败：{e}"))?;
        Ok(false)
    } else {
        window
            .maximize()
            .map_err(|e| format!("最大化窗口失败：{e}"))?;
        Ok(true)
    }
}

#[tauri::command]
fn close_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window.close().map_err(|e| format!("关闭窗口失败：{e}"))
}

#[tauri::command]
fn write_clipboard_text(text: String) -> Result<(), String> {
    write_clipboard_text_impl(&text)
        .map(|_| ())
        .map_err(|e| e.message)
}

#[tauri::command]
fn open_in_external_editor(state: tauri::State<'_, Arc<Mutex<ViewerState>>>) -> Result<(), String> {
    let path = {
        let guard = state.lock().map_err(|_| "状态锁异常".to_owned())?;
        guard.current_path.clone()
    };
    bridge_open_external_editor(&path)
}

#[tauri::command]
fn open_opened_file_with_default_app(
    state: tauri::State<'_, Arc<Mutex<ViewerState>>>,
) -> Result<(), String> {
    let path = {
        let guard = state.lock().map_err(|_| "状态锁异常".to_owned())?;
        guard.current_path.clone()
    };
    crate::system_bridge::open_absolute_path_with_default_app(&path)
}

#[tauri::command]
fn reveal_opened_file(state: tauri::State<'_, Arc<Mutex<ViewerState>>>) -> Result<(), String> {
    let path = {
        let guard = state.lock().map_err(|_| "状态锁异常".to_owned())?;
        guard.current_path.clone()
    };
    reveal_absolute_file(&path)
}

#[tauri::command]
fn open_in_workspace(state: tauri::State<'_, Arc<Mutex<ViewerState>>>) -> Result<(), String> {
    let (path, config_path) = {
        let guard = state.lock().map_err(|_| "状态锁异常".to_owned())?;
        (guard.current_path.clone(), guard.config_path.clone())
    };
    let ws = match_registered_workspace(config_path.as_deref(), &path)
        .ok_or_else(|| "未在已登记的工作区中找到此文件".to_owned())?;
    let exe = std::env::current_exe().map_err(|e| format!("无法定位可执行文件：{e}"))?;
    std::process::Command::new(exe)
        .args(["--workspace", &ws.root])
        .spawn()
        .map_err(|e| format!("拉起主工作台失败：{e}"))?;
    Ok(())
}

fn persist_window_bounds(window: &tauri::WebviewWindow, config_path: Option<&Path>) {
    if window.is_minimized().unwrap_or(false) || window.is_maximized().unwrap_or(false) {
        return;
    }
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let Ok(size) = window.inner_size() else {
        return;
    };
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let bounds = QuickFileWindowBounds {
        x: pos.x as f64 / scale,
        y: pos.y as f64 / scale,
        width: size.width as f64 / scale,
        height: size.height as f64 / scale,
    };
    save_quick_file_bounds(config_path, bounds);
}

fn build_opened_file_init_script(meta: &OpenedFileMeta) -> String {
    let info = serde_json::to_string(meta)
        .unwrap_or_else(|_| "{}".to_owned())
        .replace('<', "\\u003c");
    format!(
        r#"window.__GUANLAN_OPENED_FILE__ = Object.assign({info}, {{
  read: () => window.__TAURI_INTERNALS__.invoke('read_opened_file'),
  save: (originalContent, newContent) => window.__TAURI_INTERNALS__.invoke('save_opened_file', {{ originalContent, newContent }}),
  readLocalImage: (relPath) => window.__TAURI_INTERNALS__.invoke('read_opened_local_image', {{ relPath }}),
  listSiblings: () => window.__TAURI_INTERNALS__.invoke('list_opened_siblings'),
  switchSibling: (siblingName) => window.__TAURI_INTERNALS__.invoke('switch_opened_file', {{ siblingName }}),
  openDroppedFile: (absPath) => window.__TAURI_INTERNALS__.invoke('open_dropped_file', {{ absPath }}),
  setAlwaysOnTop: (pinned) => window.__TAURI_INTERNALS__.invoke('set_always_on_top', {{ pinned }}),
  startDrag: () => window.__TAURI_INTERNALS__.invoke('start_window_drag'),
  minimizeWindow: () => window.__TAURI_INTERNALS__.invoke('minimize_window'),
  toggleMaximizeWindow: () => window.__TAURI_INTERNALS__.invoke('toggle_maximize_window'),
  closeWindow: () => window.__TAURI_INTERNALS__.invoke('close_window'),
  writeClipboardText: (text) => window.__TAURI_INTERNALS__.invoke('write_clipboard_text', {{ text }}),
  openInExternalEditor: () => window.__TAURI_INTERNALS__.invoke('open_in_external_editor'),
  openWithDefaultApp: () => window.__TAURI_INTERNALS__.invoke('open_opened_file_with_default_app'),
  revealInExplorer: () => window.__TAURI_INTERNALS__.invoke('reveal_opened_file'),
  openInWorkspace: () => window.__TAURI_INTERNALS__.invoke('open_in_workspace')
}});"#
    )
}

pub fn run(path: PathBuf, context: tauri::Context<tauri::Wry>) {
    let config_path = default_config_path();
    let initial_meta = opened_file_meta(&path, config_path.as_deref());
    let title = format!("{} · 观澜", initial_meta.name);
    let script = build_opened_file_init_script(&initial_meta);
    let saved_bounds = load_quick_file_bounds(config_path.as_deref());

    let viewer_state = Arc::new(Mutex::new(ViewerState {
        last_seen_sig: file_signature(&path),
        last_self_write_sig: None,
        current_path: path,
        allowed_dropped_paths: Vec::new(),
        config_path: config_path.clone(),
    }));
    let stop_watch = Arc::new(AtomicBool::new(false));
    let state_for_watch = Arc::clone(&viewer_state);
    let stop_for_watch = Arc::clone(&stop_watch);
    let state_for_drop = Arc::clone(&viewer_state);
    let config_for_events = config_path;

    let app = tauri::Builder::default()
        .manage(viewer_state)
        .invoke_handler(tauri::generate_handler![
            read_opened_file,
            save_opened_file,
            read_opened_local_image,
            list_opened_siblings,
            switch_opened_file,
            open_dropped_file,
            set_always_on_top,
            start_window_drag,
            minimize_window,
            toggle_maximize_window,
            close_window,
            write_clipboard_text,
            open_in_external_editor,
            open_opened_file_with_default_app,
            reveal_opened_file,
            open_in_workspace
        ])
        .setup(move |app| {
            let mut builder =
                WebviewWindowBuilder::new(app, "reader", WebviewUrl::App("index.html".into()))
                    .title(title)
                    .decorations(false)
                    .min_inner_size(380.0, 320.0)
                    .initialization_script(&script);
            if let Some(b) = saved_bounds {
                builder = builder.inner_size(b.width, b.height).position(b.x, b.y);
            } else {
                builder = builder.inner_size(840.0, 780.0).center();
            }
            let reader_win = builder.build()?;

            let win_for_events = reader_win.clone();
            reader_win.on_window_event(move |event| match event {
                WindowEvent::Resized(_) | WindowEvent::Moved(_) | WindowEvent::CloseRequested { .. } => {
                    persist_window_bounds(&win_for_events, config_for_events.as_deref());
                }
                WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                    let supported = paths
                        .iter()
                        .map(|p| strip_win_verbatim_prefix(p))
                        .find(|p| p.is_file() && (mime_type(p).is_some() || is_video_path(p)));
                    if let Some(dropped_path) = supported {
                        if let Ok(mut guard) = state_for_drop.lock() {
                            if !guard.allowed_dropped_paths.contains(&dropped_path) {
                                guard.allowed_dropped_paths.push(dropped_path.clone());
                            }
                        }
                        let payload = serde_json::json!({
                            "path": dropped_path.to_string_lossy().into_owned(),
                            "name": dropped_path
                                .file_name()
                                .map(|s| s.to_string_lossy().into_owned())
                                .unwrap_or_default()
                        });
                        let js = format!(
                            "window.dispatchEvent(new CustomEvent('guanlan:opened-file-drop', {{ detail: {} }}));",
                            payload.to_string().replace('<', "\\u003c")
                        );
                        let _ = win_for_events.eval(&js);
                    }
                }
                _ => {}
            });

            std::thread::Builder::new()
                .name("guanlan-qf-watch".into())
                .spawn(move || {
                    while !stop_for_watch.load(Ordering::Relaxed) {
                        std::thread::sleep(Duration::from_millis(300));
                        if stop_for_watch.load(Ordering::Relaxed) {
                            break;
                        }
                        let (path, prev_sig) = {
                            let Ok(guard) = state_for_watch.lock() else {
                                continue;
                            };
                            (guard.current_path.clone(), guard.last_seen_sig)
                        };
                        let cur_sig = file_signature(&path);
                        if cur_sig.is_none() || cur_sig == prev_sig {
                            continue;
                        }
                        std::thread::sleep(Duration::from_millis(120));
                        if stop_for_watch.load(Ordering::Relaxed) {
                            break;
                        }
                        let latest_sig = file_signature(&path);
                        if latest_sig.is_none() {
                            continue;
                        }
                        let should_notify = {
                            let Ok(mut guard) = state_for_watch.lock() else {
                                continue;
                            };
                            if guard.current_path != path || latest_sig == guard.last_seen_sig {
                                false
                            } else {
                                guard.last_seen_sig = latest_sig;
                                if guard.last_self_write_sig == latest_sig {
                                    guard.last_self_write_sig = None;
                                    false
                                } else {
                                    true
                                }
                            }
                        };
                        if should_notify {
                            let _ = reader_win.eval(
                                "window.dispatchEvent(new CustomEvent('guanlan:opened-file-changed'));",
                            );
                        }
                    }
                })
                .ok();

            Ok(())
        })
        .build(context)
        .expect("观澜文件阅读窗口初始化失败");

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            stop_watch.store(true, Ordering::Relaxed);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("guanlan-file-reader-{}-{tag}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).expect("创建临时目录");
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn video_extensions_route_to_media_handoff() {
        for ext in ["mp4", "mkv", "mov", "webm", "avi", "rmvb", "ogv"] {
            assert!(
                is_video_path(&PathBuf::from("素材").with_extension(ext)),
                "{ext} 应判定为视频 handoff"
            );
            assert!(mime_type(&PathBuf::from("素材").with_extension(ext)).is_none());
        }
        assert!(!is_video_path(&PathBuf::from("文档.md")));
        assert!(!is_video_path(&PathBuf::from("图片.png")));
        let meta = opened_file_meta(&PathBuf::from("素材").with_extension("mp4"), None);
        assert!(meta.media_handoff, "视频文件的 meta 应带 media_handoff");
        let meta_md = opened_file_meta(&PathBuf::from("笔记.md"), None);
        assert!(!meta_md.media_handoff);
    }

    #[test]
    fn installed_file_types_have_readers_and_include_markdown_text_and_pdf() {
        let nsis = include_str!("../installer/windows-context-menu.nsh");
        let mut nsis_types: Vec<_> = nsis
            .lines()
            .filter_map(|l| l.trim().strip_prefix("!insertmacro ${ACTION} "))
            .collect();
        let wix = include_str!("../installer/windows-file-associations.wxs");
        let mut wix_types: Vec<_> = wix
            .split_once("<?foreach Ext in ")
            .unwrap()
            .1
            .split_once(" ?>")
            .unwrap()
            .0
            .split(';')
            .collect();
        nsis_types.sort_unstable();
        wix_types.sort_unstable();
        assert_eq!(nsis_types, wix_types);
        for ext in ["md", "markdown", "txt", "pdf"] {
            assert!(nsis_types.contains(&ext), "打开方式中缺少 {ext}");
        }
        for ext in nsis_types {
            assert!(
                mime_type(&PathBuf::from("文件").with_extension(ext)).is_some(),
                "已注册的 {ext} 无法阅读"
            );
        }
    }

    #[test]
    fn reads_only_the_chosen_document_and_reports_read_failures() {
        let dir = TempDir::new("basic");
        let document = dir.0.join("两 份.MD");
        let bytes = "# 第一份\n".as_bytes();
        fs::write(&document, bytes).unwrap();
        assert_eq!(mime_type(&document), Some("text/markdown"));
        assert_eq!(read_file(&document).unwrap(), bytes);
        assert!(read_file(&dir.0.join("已删除.txt"))
            .unwrap_err()
            .contains("无法读取"));
        assert!(read_file(&dir.0.join("文档.exe"))
            .unwrap_err()
            .contains("暂不支持"));
        let oversized = dir.0.join("大文本.txt");
        File::create(&oversized)
            .unwrap()
            .set_len(TEXT_LIMIT + 1)
            .unwrap();
        assert!(read_file(&oversized).unwrap_err().contains("4 MiB"));
        let empty = dir.0.join("空文件.txt");
        fs::write(&empty, []).unwrap();
        assert!(read_file(&empty).unwrap().is_empty());
        assert_eq!(fs::read(&document).unwrap(), bytes);
    }

    #[test]
    fn save_file_with_cas_enforces_conflict_guard_and_normalizes_crlf() {
        let dir = TempDir::new("cas");
        let doc = dir.0.join("发布文案.md");
        fs::write(&doc, "# 标题\r\n正文\r\n").unwrap();

        let written = save_file_with_cas(&doc, "# 标题\n正文\n", "# 标题\n改后正文\n").unwrap();
        assert_eq!(written, "# 标题\n改后正文\n".len());
        assert_eq!(fs::read_to_string(&doc).unwrap(), "# 标题\n改后正文\n");

        fs::write(&doc, "# 标题\n外部 AI 刚改过\n").unwrap();
        let conflict = save_file_with_cas(&doc, "# 标题\n改后正文\n", "# 标题\n我的手改\n")
            .expect_err("外部改动后必须触发 CAS 冲突");
        assert!(conflict.starts_with("CONFLICT:"));
        assert_eq!(
            fs::read_to_string(&doc).unwrap(),
            "# 标题\n外部 AI 刚改过\n",
            "冲突时绝不覆盖磁盘内容"
        );
    }

    #[test]
    fn local_image_reader_stays_jailed_to_parent_directory() {
        let dir = TempDir::new("img-jail");
        let docs = dir.0.join("docs");
        let assets = docs.join("assets");
        let outside = dir.0.join("outside");
        fs::create_dir_all(&assets).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let md = docs.join("发布文案.md");
        fs::write(&md, "![配图](assets/cover%201.png)\n").unwrap();
        let png = assets.join("cover 1.png");
        fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
        let ext_png = outside.join("secret.png");
        fs::write(&ext_png, b"\x89PNG\r\n\x1a\n").unwrap();

        let (bytes, mime) = read_local_image_in_parent(&md, "assets/cover%201.png").unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(bytes, b"\x89PNG\r\n\x1a\n");

        for bad in [
            "../outside/secret.png",
            "https://example.invalid/a.png",
            "assets/../assets/../../outside/secret.png",
            "发布文案.md",
            "",
        ] {
            assert!(
                read_local_image_in_parent(&md, bad).is_err(),
                "必须拦截非法图片路径：{bad}"
            );
        }
    }

    #[test]
    fn siblings_list_is_shallow_and_switch_blocks_traversal() {
        let dir = TempDir::new("siblings");
        let sub = dir.0.join("nested");
        fs::create_dir_all(&sub).unwrap();
        let a = dir.0.join("发布文案.md");
        let b = dir.0.join("口播脚本.md");
        let hidden = dir.0.join(".draft.md");
        let deep = sub.join("深层.md");
        fs::write(&a, "# A").unwrap();
        fs::write(&b, "# B").unwrap();
        fs::write(&hidden, "# H").unwrap();
        fs::write(&deep, "# D").unwrap();

        let siblings = list_siblings_in_parent(&a);
        let names: Vec<_> = siblings.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["发布文案.md", "口播脚本.md"]);
        assert!(
            siblings
                .iter()
                .find(|s| s.name == "发布文案.md")
                .unwrap()
                .is_current
        );

        let resolved = resolve_sibling_path(&a, "口播脚本.md").unwrap();
        assert_eq!(resolved.file_name().unwrap(), "口播脚本.md");
        assert!(resolve_sibling_path(&a, "nested/深层.md").is_err());
        assert!(resolve_sibling_path(&a, "../outside.md").is_err());
    }
}
