use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use tauri::{WebviewUrl, WebviewWindowBuilder};

const TEXT_LIMIT: u64 = 4 * 1024 * 1024;
const MEDIA_LIMIT: u64 = 32 * 1024 * 1024;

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

fn read_file(path: &Path) -> Result<Vec<u8>, String> {
    let mime = mime_type(path).ok_or("观澜暂不支持单独阅读此格式。")?;
    let limit = if mime.starts_with("text/") {
        TEXT_LIMIT
    } else {
        MEDIA_LIMIT
    };
    let too_large = || format!("文件超过单文件阅读上限（{} MiB）。", limit / (1024 * 1024));
    let read_error = |e: std::io::Error| format!("无法读取文件：{e}");
    let meta = std::fs::metadata(path).map_err(read_error)?;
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

#[tauri::command]
async fn read_opened_file(path: tauri::State<'_, PathBuf>) -> Result<tauri::ipc::Response, String> {
    let path = path.inner().clone();
    tauri::async_runtime::spawn_blocking(move || read_file(&path).map(tauri::ipc::Response::new))
        .await
        .map_err(|e| format!("读取文件失败：{e}"))?
}

pub fn run(path: PathBuf, context: tauri::Context<tauri::Wry>) {
    let name = path
        .file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy();
    let title = format!("{name} · 观澜");
    let info = serde_json::json!({ "name": name, "mimeType": mime_type(&path) })
        .to_string()
        .replace('<', "\\u003c");
    let script = format!(
        "window.__GUANLAN_OPENED_FILE__ = Object.assign({info}, {{ read: () => window.__TAURI_INTERNALS__.invoke('read_opened_file') }});"
    );
    tauri::Builder::default()
        .manage(path)
        .invoke_handler(tauri::generate_handler![read_opened_file])
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "reader", WebviewUrl::App("index.html".into()))
                .title(title)
                .inner_size(1000.0, 780.0)
                .min_inner_size(400.0, 320.0)
                .initialization_script(script)
                .build()?;
            Ok(())
        })
        .run(context)
        .expect("观澜文件阅读窗口初始化失败");
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let dir = std::env::temp_dir().join(format!("guanlan-file-reader-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let document = dir.join("两 份.MD");
        let bytes = "# 第一份\n".as_bytes();
        std::fs::write(&document, bytes).unwrap();
        assert_eq!(mime_type(&document), Some("text/markdown"));
        assert_eq!(read_file(&document).unwrap(), bytes);
        assert!(read_file(&dir.join("已删除.txt"))
            .unwrap_err()
            .contains("无法读取"));
        assert!(read_file(&dir.join("文档.exe"))
            .unwrap_err()
            .contains("暂不支持"));
        let oversized = dir.join("大文本.txt");
        File::create(&oversized)
            .unwrap()
            .set_len(TEXT_LIMIT + 1)
            .unwrap();
        assert!(read_file(&oversized).unwrap_err().contains("4 MiB"));
        let empty = dir.join("空文件.txt");
        std::fs::write(&empty, []).unwrap();
        assert!(read_file(&empty).unwrap().is_empty());
        assert_eq!(std::fs::read(&document).unwrap(), bytes);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
