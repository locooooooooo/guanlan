//! 桌面壳配置与最近工作区持久化（`desktop.json`）。
//!
//! 职责：
//! - 向后兼容读取 `{ "lastRoot": "..." }` 旧格式；
//! - 维护最近工作区列表（去重、最多 10 条、按最近打开时间倒序）；
//! - 零配置首启：无 `GUANLAN_WORKSPACE_ROOT` 且 `desktop.json` 无有效目录时返回 `None`，
//!   由前端渲染零配置首启引导（彻底移除硬编码 `DEFAULT_ROOT`）。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

const CONFIG_FILE: &str = "desktop.json";
pub const MAX_RECENT_WORKSPACES: usize = 10;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecentWorkspaceEntry {
    pub root: String,
    pub name: String,
    pub last_opened_at: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuickFileWindowBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// 全局呼出热键默认值（`desktop.json` 的 `hotkey` 字段可覆盖——
/// 必须支持用户配置，禁止硬编码抢占系统常规快捷键）。
pub const DEFAULT_HOTKEY: &str = "alt+k";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopConfig {
    #[serde(default)]
    pub last_root: Option<String>,
    #[serde(default)]
    pub recent_workspaces: Vec<RecentWorkspaceEntry>,
    /// 全局呼出热键（如 "alt+k" / "ctrl+shift+p"）；None = 默认值。
    /// 非法值在注册处告警并回退默认（parse_hotkey 校验）。
    #[serde(default)]
    pub hotkey: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quick_file_window_bounds: Option<QuickFileWindowBounds>,
}

/// 供前端消费的最近工作区视图（附带磁盘目录是否仍存在的真实探测）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecentWorkspaceStatus {
    pub root: String,
    pub name: String,
    pub last_opened_at: String,
    pub exists: bool,
}

/// 配置文件路径：支持 `GUANLAN_DESKTOP_CONFIG` 显式覆盖（单测隔离），
/// 否则落在 `%LOCALAPPDATA%/Guanlan/desktop.json`。
pub fn default_config_path() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("GUANLAN_DESKTOP_CONFIG") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    #[cfg(windows)]
    {
        std::env::var("LOCALAPPDATA")
            .ok()
            .map(|base| PathBuf::from(base).join("Guanlan").join(CONFIG_FILE))
    }
    #[cfg(not(windows))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            if !xdg.trim().is_empty() {
                return Some(PathBuf::from(xdg).join("guanlan").join(CONFIG_FILE));
            }
        }
        std::env::var("HOME").ok().map(|home| {
            PathBuf::from(home)
                .join(".config")
                .join("guanlan")
                .join(CONFIG_FILE)
        })
    }
}

/// 从路径提取展示名称（末段目录名）。
pub fn workspace_display_name(root: &str) -> String {
    let trimmed = root.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return root.trim().to_owned();
    }
    Path::new(trimmed)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| trimmed.to_owned())
}

/// 去重比较键：统一正斜杠、去掉尾斜杠（Windows 下大小写不敏感）。
pub fn normalize_dedup_key(root: &str) -> String {
    let slash = root.trim().replace('\\', "/");
    let stripped = if slash.len() > 1 {
        slash.trim_end_matches('/')
    } else {
        slash.as_str()
    };
    #[cfg(windows)]
    {
        stripped.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        stripped.to_owned()
    }
}

pub fn read_config_at(path: Option<&Path>) -> DesktopConfig {
    let Some(path) = path else {
        return DesktopConfig::default();
    };
    let Ok(text) = std::fs::read_to_string(path) else {
        return DesktopConfig::default();
    };
    serde_json::from_str::<DesktopConfig>(&text).unwrap_or_default()
}

pub fn write_config_at(path: Option<&Path>, config: &DesktopConfig) {
    let Some(path) = path else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(config) {
        let _ = std::fs::write(path, json);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum OpenTarget {
    Workspace(String),
    File(PathBuf),
}

pub fn parse_open_target(args: &[String]) -> Option<OpenTarget> {
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let path = match arg.as_str() {
            "--open-file" => return args.next().map(|p| OpenTarget::File(PathBuf::from(p))),
            "--workspace" | "--root" => {
                let dir = args.next()?;
                if Path::new(dir).is_dir() {
                    return Some(OpenTarget::Workspace(dir.clone()));
                }
                continue;
            }
            "--open" => args.next()?,
            other if other.starts_with('-') || other.is_empty() => continue,
            _ => arg,
        };
        return Some(if Path::new(path).is_dir() {
            OpenTarget::Workspace(path.clone())
        } else {
            OpenTarget::File(PathBuf::from(path))
        });
    }
    None
}

/// 解析启动工作区：仅认 `GUANLAN_WORKSPACE_ROOT` 环境变量或 `desktop.json` 中仍然存在的 `lastRoot`。
/// 不再使用硬编码缺省目录——无配置时返回 `None`，触发零配置首启引导。
pub fn resolve_startup_root(path: Option<&Path>) -> Option<String> {
    if let Ok(env_root) = std::env::var("GUANLAN_WORKSPACE_ROOT") {
        let trimmed = env_root.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    let cfg = read_config_at(path);
    cfg.last_root
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && Path::new(s).is_dir())
}

/// 记录刚接入的工作区（置顶去重、截断至 `MAX_RECENT_WORKSPACES` 并落盘）。
pub fn record_workspace_opened(
    path: Option<&Path>,
    root: &str,
    opened_at_iso: String,
) -> DesktopConfig {
    let mut cfg = read_config_at(path);
    let key = normalize_dedup_key(root);
    let mut next_recent = Vec::with_capacity(MAX_RECENT_WORKSPACES);
    next_recent.push(RecentWorkspaceEntry {
        root: root.to_owned(),
        name: workspace_display_name(root),
        last_opened_at: opened_at_iso,
    });
    for item in cfg.recent_workspaces {
        if normalize_dedup_key(&item.root) == key {
            continue;
        }
        next_recent.push(item);
        if next_recent.len() >= MAX_RECENT_WORKSPACES {
            break;
        }
    }
    cfg.last_root = Some(root.to_owned());
    cfg.recent_workspaces = next_recent;
    write_config_at(path, &cfg);
    cfg
}

/// 从最近列表移除指定工作区；若刚好是 `last_root` 则清为下一个最近项或 `None`。
pub fn remove_recent_workspace_at(path: Option<&Path>, root: &str) -> DesktopConfig {
    let mut cfg = read_config_at(path);
    let key = normalize_dedup_key(root);
    cfg.recent_workspaces
        .retain(|item| normalize_dedup_key(&item.root) != key);
    if cfg
        .last_root
        .as_deref()
        .is_some_and(|last| normalize_dedup_key(last) == key)
    {
        cfg.last_root = cfg.recent_workspaces.first().map(|e| e.root.clone());
    }
    write_config_at(path, &cfg);
    cfg
}

/// 组装带 `exists` 标记的最近工作区列表（兼容仅存 `lastRoot` 的旧配置文件）。
pub fn recent_statuses(cfg: &DesktopConfig) -> Vec<RecentWorkspaceStatus> {
    let mut out: Vec<RecentWorkspaceStatus> = cfg
        .recent_workspaces
        .iter()
        .map(|entry| RecentWorkspaceStatus {
            root: entry.root.clone(),
            name: if entry.name.is_empty() {
                workspace_display_name(&entry.root)
            } else {
                entry.name.clone()
            },
            last_opened_at: entry.last_opened_at.clone(),
            exists: Path::new(&entry.root).is_dir(),
        })
        .collect();
    if let Some(last) = cfg.last_root.as_deref().filter(|s| !s.trim().is_empty()) {
        let key = normalize_dedup_key(last);
        if !out.iter().any(|e| normalize_dedup_key(&e.root) == key) {
            out.insert(
                0,
                RecentWorkspaceStatus {
                    root: last.to_owned(),
                    name: workspace_display_name(last),
                    last_opened_at: String::new(),
                    exists: Path::new(last).is_dir(),
                },
            );
        }
    }
    out
}

pub fn sanitize_quick_file_bounds(bounds: QuickFileWindowBounds) -> Option<QuickFileWindowBounds> {
    if !bounds.x.is_finite()
        || !bounds.y.is_finite()
        || !bounds.width.is_finite()
        || !bounds.height.is_finite()
    {
        return None;
    }
    if bounds.x < -10000.0 || bounds.y < -10000.0 {
        return None;
    }
    if !(380.0..=2560.0).contains(&bounds.width) || !(320.0..=1600.0).contains(&bounds.height) {
        return None;
    }
    Some(bounds)
}

pub fn load_quick_file_bounds(path: Option<&Path>) -> Option<QuickFileWindowBounds> {
    read_config_at(path)
        .quick_file_window_bounds
        .and_then(sanitize_quick_file_bounds)
}

pub fn save_quick_file_bounds(path: Option<&Path>, bounds: QuickFileWindowBounds) {
    let Some(sanitized) = sanitize_quick_file_bounds(bounds) else {
        return;
    };
    let mut cfg = read_config_at(path);
    cfg.quick_file_window_bounds = Some(sanitized);
    write_config_at(path, &cfg);
}

fn normalized_components(path: &Path) -> Vec<String> {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let clean = crate::system_bridge::strip_win_verbatim_prefix(&resolved);
    clean
        .components()
        .map(|c| {
            let s = c.as_os_str().to_string_lossy().into_owned();
            #[cfg(windows)]
            {
                s.to_lowercase()
            }
            #[cfg(not(windows))]
            {
                s
            }
        })
        .collect()
}

pub fn match_registered_workspace(
    path: Option<&Path>,
    file_path: &Path,
) -> Option<RecentWorkspaceEntry> {
    let cfg = read_config_at(path);
    let file_comps = normalized_components(file_path);
    if file_comps.is_empty() {
        return None;
    }
    let mut candidates: Vec<RecentWorkspaceEntry> = cfg.recent_workspaces;
    if let Some(last) = cfg.last_root.filter(|s| !s.trim().is_empty()) {
        let key = normalize_dedup_key(&last);
        if !candidates
            .iter()
            .any(|c| normalize_dedup_key(&c.root) == key)
        {
            candidates.push(RecentWorkspaceEntry {
                name: workspace_display_name(&last),
                root: last,
                last_opened_at: String::new(),
            });
        }
    }
    let mut best: Option<(usize, RecentWorkspaceEntry)> = None;
    for entry in candidates {
        if !Path::new(&entry.root).is_dir() {
            continue;
        }
        let dir_comps = normalized_components(Path::new(&entry.root));
        if dir_comps.is_empty() || file_comps.len() <= dir_comps.len() {
            continue;
        }
        if file_comps[..dir_comps.len()] == dir_comps[..] {
            let depth = dir_comps.len();
            if best.as_ref().is_none_or(|(d, _)| depth > *d) {
                best = Some((depth, entry));
            }
        }
    }
    best.map(|(_, entry)| entry)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("guanlan-desktop-cfg-{}-{tag}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("建临时目录");
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn explorer_opens_the_selected_file_even_when_a_workspace_exists() {
        let dir = TempDir::new("open-file");
        let file = dir.0.join("会议 纪要 (1).MD");
        std::fs::write(&file, "# 今日纪要").unwrap();
        let name = file.to_str().unwrap().to_owned();
        for args in [
            vec![name.clone()],
            vec!["--open-file".into(), name.clone()],
            vec!["--open".into(), name.clone()],
        ] {
            assert_eq!(
                parse_open_target(&args),
                Some(OpenTarget::File(file.clone()))
            );
        }
        for flag in ["--root", "--workspace"] {
            assert_eq!(parse_open_target(&[flag.into(), name.clone()]), None);
            let root = dir.0.to_str().unwrap().to_owned();
            assert_eq!(
                parse_open_target(&[flag.into(), root.clone()]),
                Some(OpenTarget::Workspace(root))
            );
        }
        std::fs::remove_file(&file).unwrap();
        assert_eq!(parse_open_target(&[name]), Some(OpenTarget::File(file)));
    }

    #[test]
    fn zero_config_returns_none_without_hardcoded_default() {
        let dir = TempDir::new("zero");
        let cfg_path = dir.0.join("desktop.json");
        assert!(resolve_startup_root(Some(&cfg_path)).is_none());

        std::fs::write(
            &cfg_path,
            r#"{ "lastRoot": "Z:/never/exists/guanlan-missing" }"#,
        )
        .expect("写配置");
        assert!(resolve_startup_root(Some(&cfg_path)).is_none());
    }

    #[test]
    fn legacy_last_root_and_recent_dedup_and_remove() {
        let dir = TempDir::new("recent");
        let ws1 = dir.0.join("proj-one");
        let ws2 = dir.0.join("proj-two");
        std::fs::create_dir_all(&ws1).unwrap();
        std::fs::create_dir_all(&ws2).unwrap();
        let cfg_path = dir.0.join("desktop.json");

        std::fs::write(
            &cfg_path,
            serde_json::json!({ "lastRoot": ws1.to_string_lossy() }).to_string(),
        )
        .unwrap();
        assert_eq!(
            resolve_startup_root(Some(&cfg_path)).as_deref(),
            Some(ws1.to_string_lossy().as_ref())
        );

        record_workspace_opened(
            Some(&cfg_path),
            &ws1.to_string_lossy(),
            "2026-11-18T10:00:00Z".into(),
        );
        record_workspace_opened(
            Some(&cfg_path),
            &ws2.to_string_lossy(),
            "2026-11-18T11:00:00Z".into(),
        );
        let ws1_alt = format!("{}/", ws1.to_string_lossy().replace('\\', "/"));
        let cfg = record_workspace_opened(Some(&cfg_path), &ws1_alt, "2026-11-18T12:00:00Z".into());
        assert_eq!(cfg.recent_workspaces.len(), 2);
        assert_eq!(cfg.recent_workspaces[0].name, "proj-one");
        assert_eq!(cfg.recent_workspaces[1].name, "proj-two");

        let after_remove = remove_recent_workspace_at(Some(&cfg_path), &ws1_alt);
        assert_eq!(after_remove.recent_workspaces.len(), 1);
        assert_eq!(
            after_remove.last_root.as_deref(),
            Some(ws2.to_string_lossy().as_ref())
        );
    }

    #[test]
    fn recent_workspaces_caps_at_max() {
        let dir = TempDir::new("cap");
        let cfg_path = dir.0.join("desktop.json");
        for i in 0..(MAX_RECENT_WORKSPACES + 4) {
            let ws = dir.0.join(format!("ws-{i}"));
            std::fs::create_dir_all(&ws).unwrap();
            record_workspace_opened(
                Some(&cfg_path),
                &ws.to_string_lossy(),
                format!("2026-11-18T10:{i:02}:00Z"),
            );
        }
        let cfg = read_config_at(Some(&cfg_path));
        assert_eq!(cfg.recent_workspaces.len(), MAX_RECENT_WORKSPACES);
        assert_eq!(
            cfg.recent_workspaces[0].name,
            format!("ws-{}", MAX_RECENT_WORKSPACES + 3)
        );
    }

    #[test]
    fn quick_file_bounds_persist_independently_and_reject_ghost_coordinates() {
        let dir = TempDir::new("qf-bounds");
        let ws = dir.0.join("proj");
        std::fs::create_dir_all(&ws).unwrap();
        let cfg_path = dir.0.join("desktop.json");
        record_workspace_opened(
            Some(&cfg_path),
            &ws.to_string_lossy(),
            "2026-12-06T10:00:00Z".into(),
        );

        save_quick_file_bounds(
            Some(&cfg_path),
            QuickFileWindowBounds {
                x: -32000.0,
                y: -32000.0,
                width: 840.0,
                height: 780.0,
            },
        );
        assert_eq!(load_quick_file_bounds(Some(&cfg_path)), None);

        let valid = QuickFileWindowBounds {
            x: 120.0,
            y: 80.0,
            width: 840.0,
            height: 780.0,
        };
        save_quick_file_bounds(Some(&cfg_path), valid);
        assert_eq!(load_quick_file_bounds(Some(&cfg_path)), Some(valid));
        assert_eq!(
            resolve_startup_root(Some(&cfg_path)).as_deref(),
            Some(ws.to_string_lossy().as_ref())
        );
    }

    #[test]
    fn match_registered_workspace_picks_deepest_matching_root() {
        let dir = TempDir::new("qf-match-ws");
        let parent_ws = dir.0.join("parent");
        let child_ws = parent_ws.join("video");
        let sibling_ws = dir.0.join("parent-other");
        std::fs::create_dir_all(&child_ws).unwrap();
        std::fs::create_dir_all(&sibling_ws).unwrap();
        let doc = child_ws.join("发布文案.md");
        std::fs::write(&doc, "# 标题\n").unwrap();
        let outside_doc = sibling_ws.join("其他.md");
        std::fs::write(&outside_doc, "# 其他\n").unwrap();

        let cfg_path = dir.0.join("desktop.json");
        record_workspace_opened(
            Some(&cfg_path),
            &parent_ws.to_string_lossy(),
            "2026-12-06T09:00:00Z".into(),
        );
        record_workspace_opened(
            Some(&cfg_path),
            &child_ws.to_string_lossy(),
            "2026-12-06T10:00:00Z".into(),
        );

        let matched = match_registered_workspace(Some(&cfg_path), &doc).expect("命中嵌套工作区");
        assert_eq!(matched.name, "video");
        assert_eq!(
            match_registered_workspace(Some(&cfg_path), &outside_doc),
            None
        );
    }
}
