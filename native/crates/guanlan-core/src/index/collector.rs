//! 工作区文件采集（移植自 `src/services/FileScanner.ts`）。
//!
//! 职责与 TS 版一致：只枚举授权根目录、算出字节 SHA-256、做稳定读取校验，
//! **不做任何版本/事件判定**（版本与事件由对账层比对持久库后分配）。
//!
//! 两处有意的实现差异（不影响事实口径）：
//! - **不整批驻留内容**：TS 把每个文件的字节留在内存里等写快照时复用；Rust 版
//!   采集阶段只流式算哈希，快照阶段按需重读，避免整批文件内容同时驻留内存。
//!   代价是变更文件读两遍，换来的是恒定内存占用。
//! - **目录项按名排序**：TS 用 OS 目录序（不可复现）；Rust 按名排序后深度优先，
//!   保证同一工作区每次扫描的采集顺序一致（事件 seq 的分配因此可复现）。
//!
//! **全文件类型采集**：所有常规文件均入库（`files.format` 记真实扩展名 token），
//! 只有两类内容被排除：
//!
//! 1. **系统/依赖目录黑名单**（[`DEFAULT_EXCLUDED`]）：`node_modules` / `.git` /
//!    `target` / `__pycache__` 等构建产物与依赖缓存。
//! 2. **`.gitignore` 命中的路径**：尊重用户亲手声明的忽略规则（逐目录生效，
//!    越深越优先）。实现见 [`crate::index::ignore`]。

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::SystemTime;

use sha2::{Digest, Sha256};

use crate::index::file_format::FileFormat;
use crate::index::ignore::{Gitignore, IgnoreStack};

pub use crate::index::file_format::{
    class_of_token, FormatClass, SnapshotPolicy, SnapshotTier, BINARY_TOKEN,
};

/// 默认排除目录（系统/依赖黑名单）。
///
/// 口径：**只排构建产物、依赖缓存与系统目录**，绝不排用户可能放资料的目录名。
/// 保留旧管线的既有排除项（`node_modules` / `.git` / `.venv` / `_软件安装包` /
/// `_spike` / `dist` / `runtime` / `backups` / `tmp`），并补齐常见语言工具链依赖与系统目录。
pub const DEFAULT_EXCLUDED: &[&str] = &[
    "node_modules",
    "bower_components",
    "vendor",
    "Pods",
    ".pnp",
    ".pnpm-store",
    ".yarn",
    ".git",
    ".svn",
    ".hg",
    ".idea",
    ".vscode",
    ".venv",
    "venv",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
    ".nox",
    ".gradle",
    ".m2",
    "target",
    "cmake-build-debug",
    "cmake-build-release",
    "CMakeFiles",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".parcel-cache",
    ".cache",
    ".terraform",
    "AppData",
    "$RECYCLE.BIN",
    "System Volume Information",
    "Windows",
    "Program Files",
    "Program Files (x86)",
    "ProgramData",
    "_软件安装包",
    "_spike",
    "dist",
    "runtime",
    "backups",
    "tmp",
];

/// 默认文件数上限（20 万，避免常规工作区被静默截断；触顶仍按「范围不完整」记账，绝不判缺失）。
pub const DEFAULT_MAX_FILES: usize = 200_000;
/// 默认目录深度上限。
pub const DEFAULT_MAX_DEPTH: usize = 32;

/// 采集到的文件（纯事实：路径、哈希、mtime、是否稳定读取）
#[derive(Debug, Clone)]
pub struct CollectedFile {
    /// 相对工作区根的路径（正斜杠）
    pub relative_path: String,
    /// 文件名
    pub file_name: String,
    /// 格式（细粒度扩展名 token + 派生的格式族）
    pub format: FileFormat,
    /// 字节数
    pub size_bytes: i64,
    /// 修改时间（毫秒，含亚毫秒小数；与 Node `stat.mtimeMs` 同公式）
    pub mtime_ms: f64,
    /// 全文件字节的 SHA-256（小写 hex）
    pub sha256: String,
    /// 读取期间未被改写；false 时本轮不落版本，只报告读取问题
    pub stable: bool,
    /// 绝对路径（快照阶段按需重读）
    pub absolute_path: PathBuf,
}

/// 采集期读不到的路径：不登记缺失，只报告问题
#[derive(Debug, Clone)]
pub struct ReadError {
    pub relative_path: String,
    pub message: String,
}

/// 采集结果
#[derive(Debug, Clone)]
pub struct CollectResult {
    pub files: Vec<CollectedFile>,
    pub read_errors: Vec<ReadError>,
    /// 采集是否覆盖了指定范围的完整遍历；**不完整时不得据此判定缺失**
    pub complete: bool,
    pub truncated: bool,
    /// 采集过程中是否因协作式取消/服务停机提前中止（此时 `complete` 必为 false）
    pub cancelled: bool,
    /// 被 `.gitignore` 排除的路径数（诊断用：让用户知道「为什么这个文件没进来」）
    pub ignored_count: usize,
    /// 因大宗非工程目录熔断而**未深潜**的子树（对账必须据此豁免缺失判定）
    pub skipped_dirs: Vec<SkippedDir>,
}

/// 熔断原因（明确枚举，便于前端按原因给不同措辞）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkippedDirReason {
    BulkMedia,
}

impl SkippedDirReason {
    pub fn as_str(self) -> &'static str {
        match self {
            SkippedDirReason::BulkMedia => "bulk_media",
        }
    }
}

/// 被熔断的子树（相对路径已规范化；对账按路径分量匹配豁免）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedDir {
    pub relative_path: String,
    pub reason: SkippedDirReason,
}

pub const BULK_SAMPLE_LIMIT: usize = 100;
pub const BULK_BINARY_PERCENT: usize = 90;

#[inline]
fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.is_some_and(|flag| flag.load(Ordering::Acquire))
}

/// 采集工作区文件清单
pub fn collect_workspace(
    root: &Path,
    excluded_dirs: &[String],
    max_files: usize,
    max_depth: usize,
) -> CollectResult {
    collect_workspace_cancellable(root, excluded_dirs, max_files, max_depth, None)
}

/// 采集工作区文件清单（支持协作式取消：每目录、每文件以及大文件 64KiB 流式哈希块间隙检查取消标志）。
pub fn collect_workspace_cancellable(
    root: &Path,
    excluded_dirs: &[String],
    max_files: usize,
    max_depth: usize,
    cancel: Option<&AtomicBool>,
) -> CollectResult {
    collect_workspace_with_policy(root, excluded_dirs, max_files, max_depth, cancel, true)
}

/// 采集入口（可关掉大宗媒体熔断；测试用 `skip_bulk_media=false` 复现「先正常入库」）。
pub fn collect_workspace_with_policy(
    root: &Path,
    excluded_dirs: &[String],
    max_files: usize,
    max_depth: usize,
    cancel: Option<&AtomicBool>,
    skip_bulk_media: bool,
) -> CollectResult {
    collect_workspace_with_threads(
        root,
        excluded_dirs,
        max_files,
        max_depth,
        cancel,
        skip_bulk_media,
        hash_threads(),
    )
}

fn collect_workspace_with_threads(
    root: &Path,
    excluded_dirs: &[String],
    max_files: usize,
    max_depth: usize,
    cancel: Option<&AtomicBool>,
    skip_bulk_media: bool,
    threads: usize,
) -> CollectResult {
    let mut excluded: Vec<String> = DEFAULT_EXCLUDED.iter().map(|s| (*s).to_owned()).collect();
    excluded.extend(excluded_dirs.iter().cloned());

    let mut files: Vec<CollectedFile> = Vec::new();
    let mut read_errors: Vec<ReadError> = Vec::new();

    if is_cancelled(cancel) {
        return CollectResult {
            files,
            read_errors,
            complete: false,
            truncated: false,
            cancelled: true,
            ignored_count: 0,
            skipped_dirs: Vec::new(),
        };
    }

    if !root.is_dir() {
        return CollectResult {
            files,
            read_errors: vec![ReadError {
                relative_path: ".".to_owned(),
                message: format!("根目录不存在: {}", root.display()),
            }],
            complete: false,
            truncated: false,
            cancelled: false,
            ignored_count: 0,
            skipped_dirs: Vec::new(),
        };
    }

    let mut ignored_count = 0usize;
    let mut skipped_dirs: Vec<SkippedDir> = Vec::new();
    let mut stack = IgnoreStack::default();
    let mut sink = FileSink::new(&mut files, &mut read_errors, max_files, threads);
    walk(
        root,
        "",
        0,
        &excluded,
        max_depth,
        &mut sink,
        &mut stack,
        &mut ignored_count,
        &mut skipped_dirs,
        skip_bulk_media,
        cancel,
    );
    sink.flush(cancel);
    let complete = sink.complete;
    let truncated = sink.truncated;
    let cancelled = sink.cancelled;
    drop(sink);

    CollectResult {
        files,
        read_errors,
        complete,
        truncated,
        cancelled,
        ignored_count,
        skipped_dirs,
    }
}

/// 默认目录枚举上限（侧栏真实文件夹树，含空文件夹）
pub const DEFAULT_MAX_FOLDERS: usize = 20_000;

/// 目录清单（含空目录）。
///
/// `truncated` = 触到目录数或深度上限，清单之外还有目录；`incomplete` = 有目录读不到。
/// 两者都表示「这份清单不是全貌」：调用方不得据此删掉既有目录记录，见
/// `LESSONS.md` 的「读不全不等于没有」。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FolderListing {
    pub folders: Vec<String>,
    pub truncated: bool,
    pub incomplete: bool,
}

/// 枚举工作区内所有可见真实目录（含空文件夹），沿用与 [`collect_workspace`] 一致的
/// 排除黑名单、点号隐藏目录跳过、符号链接防护与 `.gitignore` 规则。
pub fn collect_workspace_folders(
    root: &Path,
    excluded_dirs: &[String],
    max_dirs: usize,
    max_depth: usize,
) -> FolderListing {
    let mut excluded: Vec<String> = DEFAULT_EXCLUDED.iter().map(|s| (*s).to_owned()).collect();
    excluded.extend(excluded_dirs.iter().cloned());

    let mut listing = FolderListing::default();
    if !root.is_dir() {
        listing.incomplete = true;
        return listing;
    }

    let mut stack = IgnoreStack::default();
    if let Some(root_layer) = read_gitignore(root, "") {
        stack.push_shared(root_layer);
    }
    walk_folders(
        root,
        "",
        0,
        &excluded,
        max_dirs,
        max_depth,
        &mut listing,
        &mut stack,
    );
    listing
}

#[allow(clippy::too_many_arguments)]
fn walk_folders(
    dir: &Path,
    relative_dir: &str,
    depth: usize,
    excluded: &[String],
    max_dirs: usize,
    max_depth: usize,
    listing: &mut FolderListing,
    stack: &mut IgnoreStack,
) {
    if depth >= max_depth || listing.folders.len() >= max_dirs {
        listing.truncated = true;
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        listing.incomplete = true;
        return;
    };
    let mut names = read_entry_items(entries, |_| {});
    names.sort_by(|a, b| a.name.cmp(&b.name));

    for item in names {
        if listing.folders.len() >= max_dirs {
            listing.truncated = true;
            return;
        }
        if item.name.starts_with('.') || excluded.iter().any(|ex| ex == &item.name) {
            continue;
        }
        if !entry_is_dir(&item) {
            continue;
        }
        let DirEntryItem { name, path, .. } = item;
        let rel = join_rel(relative_dir, &name);
        if stack.is_ignored(&rel, true) {
            continue;
        }
        listing.folders.push(rel.clone());
        let pushed = read_gitignore(&path, &rel).is_some_and(|layer| stack.push_shared(layer));
        walk_folders(
            &path,
            &rel,
            depth + 1,
            excluded,
            max_dirs,
            max_depth,
            listing,
            stack,
        );
        if pushed {
            stack.pop();
        }
    }
}

/// 只采集给定相对路径（单路径对账通道：决策回写/草案采纳后的定向核验，
/// 避免整树重算哈希，目标延迟 <200ms）。
///
/// `complete` 恒为 false：范围不完整，调用方不得据此判定任何文件缺失
/// （契约 §5.4）。路径按正斜杠归一化比对；不存在/不可读的路径进 read_errors
/// 而不是报错——由对账主流程按「读取问题」记账。
///
/// **`.gitignore` 纪律同样生效**：被忽略的路径不进采集结果——否则定向通道
/// 会把整树扫描排除掉的文件又塞回库里，造成「收录/缺失」来回抖动。
pub fn collect_specific_paths(root: &Path, paths: &[String]) -> CollectResult {
    collect_specific_paths_cancellable(root, paths, None)
}

/// 定向路径采集的可取消版本（服务停机或任务取消时在路径间隙与流式哈希循环中及时返回）。
pub fn collect_specific_paths_cancellable(
    root: &Path,
    paths: &[String],
    cancel: Option<&AtomicBool>,
) -> CollectResult {
    let mut files: Vec<CollectedFile> = Vec::new();
    let mut read_errors: Vec<ReadError> = Vec::new();
    let mut ignored_count = 0usize;
    let mut cancelled = false;
    for raw in paths {
        if is_cancelled(cancel) {
            cancelled = true;
            break;
        }
        let rel = raw.replace('\\', "/");
        if rel.is_empty() || rel.contains("..") || rel.starts_with('/') {
            read_errors.push(ReadError {
                relative_path: rel,
                message: "非法相对路径（绝对路径或越界）".to_owned(),
            });
            continue;
        }
        let full = root.join(&rel);
        let name = rel.rsplit('/').next().unwrap_or(&rel).to_owned();
        let Some(meta) = fs::symlink_metadata(&full).ok() else {
            read_errors.push(ReadError {
                relative_path: rel.clone(),
                message: "路径不可访问".to_owned(),
            });
            continue;
        };
        if !meta.is_file() {
            read_errors.push(ReadError {
                relative_path: rel.clone(),
                message: "路径不是常规文件".to_owned(),
            });
            continue;
        }
        if is_ignored_path(root, &rel) {
            ignored_count += 1;
            continue;
        }
        let format = format_of(&name, &full);
        match hash_file_stable_cancellable(&full, cancel) {
            Ok(hashed) => files.push(CollectedFile {
                file_name: name,
                relative_path: rel,
                format,
                size_bytes: hashed.size_bytes,
                mtime_ms: hashed.mtime_ms,
                sha256: hashed.sha256,
                stable: hashed.stable,
                absolute_path: full,
            }),
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted && is_cancelled(cancel) => {
                cancelled = true;
                break;
            }
            Err(err) => read_errors.push(ReadError {
                relative_path: rel,
                message: err.to_string(),
            }),
        }
    }
    CollectResult {
        files,
        read_errors,
        complete: false,
        truncated: false,
        cancelled,
        ignored_count,
        skipped_dirs: Vec::new(),
    }
}

/// 判定单个相对路径是否被目录黑名单或 `.gitignore` 忽略。
///
/// 逐层加载路径上的 `.gitignore`（根 → 目标所在目录），并检查**任一祖先目录**
/// 是否被忽略或命中系统/依赖黑名单——整树扫描会整棵剪掉，定向通道必须同口径。
pub fn is_ignored_path(root: &Path, rel_path: &str) -> bool {
    let mut stack = IgnoreStack::default();
    if let Some(root_layer) = read_gitignore(root, "") {
        stack.push_shared(root_layer);
    }
    let mut current = String::new();
    let segments: Vec<&str> = rel_path.split('/').filter(|s| !s.is_empty()).collect();
    for (index, segment) in segments.iter().enumerate() {
        let is_last = index + 1 == segments.len();
        if is_last {
            if stack.is_ignored(rel_path, false) {
                return true;
            }
            break;
        }
        if segment.starts_with('.') || DEFAULT_EXCLUDED.contains(segment) {
            return true;
        }
        let dir_rel = if current.is_empty() {
            (*segment).to_owned()
        } else {
            format!("{current}/{segment}")
        };
        if stack.is_ignored(&dir_rel, true) {
            return true;
        }
        current = dir_rel;
        let dir_path = root.join(&current);
        if let Some(layer) = read_gitignore(&dir_path, &current) {
            stack.push_shared(layer);
        }
    }
    false
}

enum CachedLayer {
    Absent,
    Present(std::sync::Arc<Gitignore>),
}

type GitignoreCache = HashMap<PathBuf, (Option<SystemTime>, CachedLayer)>;

fn gitignore_cache() -> &'static std::sync::Mutex<GitignoreCache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<GitignoreCache>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// 大宗非工程目录判定：按文件名确定性排序后采样前 [`BULK_SAMPLE_LIMIT`] 个
/// 直接条目，若达到采样量、非文本二进制占比超过 [`BULK_BINARY_PERCENT`] 且
/// 没有任何 Markdown / 源码文件，则判定为大宗媒体目录（不再深潜）。
/// 只读目录项元数据，不打开任何文件；读目录失败时返回 false（读不到不当作熔断）。
pub fn is_bulk_media_dir(dir: &Path) -> bool {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return false,
    };
    let mut names = read_entry_items(entries, |_| {});
    names.truncate(BULK_SAMPLE_LIMIT);
    is_bulk_media_sample(&names)
}

struct DirEntryItem {
    name: String,
    path: PathBuf,
    file_type: Option<fs::FileType>,
}

fn file_type_of(entry: &fs::DirEntry) -> Option<fs::FileType> {
    let Ok(file_type) = entry.file_type() else {
        return None;
    };
    if !(file_type.is_file() || file_type.is_dir()) {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        match entry.metadata() {
            Ok(meta) if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 => {}
            _ => return None,
        }
    }
    Some(file_type)
}

fn read_entry_items(
    entries: fs::ReadDir,
    mut on_error: impl FnMut(std::io::Error),
) -> Vec<DirEntryItem> {
    let mut names = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(err) => {
                on_error(err);
                continue;
            }
        };
        names.push(DirEntryItem {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: entry.path(),
            file_type: file_type_of(&entry),
        });
    }
    names
}

fn entry_is_dir(item: &DirEntryItem) -> bool {
    match item.file_type {
        Some(file_type) => file_type.is_dir(),
        None => fs::symlink_metadata(&item.path)
            .map(|meta| {
                let file_type = meta.file_type();
                !file_type.is_symlink() && file_type.is_dir()
            })
            .unwrap_or(false),
    }
}

fn is_bulk_media_dir_item(item: &DirEntryItem) -> bool {
    match item.file_type {
        Some(file_type) => file_type.is_dir(),
        None => fs::symlink_metadata(&item.path)
            .map(|meta| meta.file_type().is_dir())
            .unwrap_or(false),
    }
}

fn is_bulk_media_sample(names: &[DirEntryItem]) -> bool {
    if names.len() < BULK_SAMPLE_LIMIT {
        return false;
    }

    let mut binary = 0usize;
    let mut counted = 0usize;
    for item in names {
        if is_bulk_media_dir_item(item) {
            counted += 1;
            binary += 1;
            continue;
        }
        let format = format_of(&item.name, &item.path);
        if matches!(
            format.class(),
            FormatClass::Markdown | FormatClass::Code | FormatClass::Text
        ) {
            return false;
        }
        counted += 1;
        if !matches!(format.class(), FormatClass::Archive | FormatClass::Font) {
            binary += 1;
        }
    }
    counted > 0 && binary * 100 >= BULK_BINARY_PERCENT * counted
}

fn read_gitignore(dir: &Path, base: &str) -> Option<std::sync::Arc<Gitignore>> {
    let path = dir.join(".gitignore");
    let mtime = fs::metadata(&path)
        .ok()
        .and_then(|meta| meta.modified().ok());
    {
        let cache = gitignore_cache().lock().unwrap_or_else(|p| p.into_inner());
        if let Some((cached_mtime, layer)) = cache.get(&path) {
            if *cached_mtime == mtime {
                return match layer {
                    CachedLayer::Absent => None,
                    CachedLayer::Present(gitignore) => Some(std::sync::Arc::clone(gitignore)),
                };
            }
        }
    }
    match fs::read_to_string(&path) {
        Ok(content) => {
            let parsed = std::sync::Arc::new(Gitignore::parse(base, &content));
            let mut cache = gitignore_cache().lock().unwrap_or_else(|p| p.into_inner());
            cache.insert(
                path,
                (mtime, CachedLayer::Present(std::sync::Arc::clone(&parsed))),
            );
            Some(parsed)
        }
        Err(_) => {
            let mut cache = gitignore_cache().lock().unwrap_or_else(|p| p.into_inner());
            cache.insert(path, (mtime, CachedLayer::Absent));
            None
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn walk(
    dir: &Path,
    relative_dir: &str,
    depth: usize,
    excluded: &[String],
    max_depth: usize,
    sink: &mut FileSink,
    stack: &mut IgnoreStack,
    ignored_count: &mut usize,
    skipped_dirs: &mut Vec<SkippedDir>,
    skip_bulk_media: bool,
    cancel: Option<&AtomicBool>,
) {
    if is_cancelled(cancel) {
        sink.cancelled = true;
        sink.complete = false;
        return;
    }

    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) => {
            sink.complete = false;
            sink.read_errors.push(ReadError {
                relative_path: if relative_dir.is_empty() {
                    ".".to_owned()
                } else {
                    relative_dir.to_owned()
                },
                message: err.to_string(),
            });
            return;
        }
    };

    let mut names = read_entry_items(entries, |err| {
        sink.complete = false;
        sink.read_errors.push(ReadError {
            relative_path: if relative_dir.is_empty() {
                ".".to_owned()
            } else {
                relative_dir.to_owned()
            },
            message: err.to_string(),
        });
    });

    if skip_bulk_media
        && !relative_dir.is_empty()
        && names.len() >= BULK_SAMPLE_LIMIT
        && is_bulk_media_sample(&names[..BULK_SAMPLE_LIMIT])
    {
        skipped_dirs.push(SkippedDir {
            relative_path: relative_dir.to_owned(),
            reason: SkippedDirReason::BulkMedia,
        });
        return;
    }
    if depth > max_depth || sink.files.len() >= sink.max_files {
        sink.truncated = true;
        sink.complete = false;
        return;
    }
    names.sort_by(|a, b| a.name.cmp(&b.name));

    let pushed = read_gitignore(dir, relative_dir).is_some_and(|layer| stack.push_shared(layer));
    walk_entries(
        relative_dir,
        depth,
        excluded,
        max_depth,
        sink,
        stack,
        ignored_count,
        skipped_dirs,
        skip_bulk_media,
        cancel,
        names,
    );
    if pushed {
        stack.pop();
    }
}

#[allow(clippy::too_many_arguments)]
fn walk_entries(
    relative_dir: &str,
    depth: usize,
    excluded: &[String],
    max_depth: usize,
    sink: &mut FileSink,
    stack: &mut IgnoreStack,
    ignored_count: &mut usize,
    skipped_dirs: &mut Vec<SkippedDir>,
    skip_bulk_media: bool,
    cancel: Option<&AtomicBool>,
    names: Vec<DirEntryItem>,
) {
    for item in names {
        if is_cancelled(cancel) {
            sink.cancelled = true;
            sink.complete = false;
            return;
        }
        if sink.files.len() + sink.pending.len() >= sink.max_files {
            sink.flush(cancel);
        }
        if sink.cancelled || sink.file_limit_reached {
            return;
        }
        if sink.files.len() >= sink.max_files {
            sink.truncated = true;
            sink.complete = false;
            return;
        }

        let DirEntryItem {
            name,
            path: full_path,
            file_type,
        } = item;
        let file_type = match file_type {
            Some(known) => known,
            None => match fs::symlink_metadata(&full_path) {
                Ok(meta) => meta.file_type(),
                Err(err) => {
                    sink.read_errors.push(ReadError {
                        relative_path: join_rel(relative_dir, &name),
                        message: err.to_string(),
                    });
                    continue;
                }
            },
        };

        if file_type.is_dir() {
            if name.starts_with('.') || is_excluded(&name, excluded) {
                continue;
            }
            let child_rel = join_rel(relative_dir, &name);
            if stack.is_ignored(&child_rel, true) {
                *ignored_count += 1;
                continue;
            }
            walk(
                &full_path,
                &child_rel,
                depth + 1,
                excluded,
                max_depth,
                sink,
                stack,
                ignored_count,
                skipped_dirs,
                skip_bulk_media,
                cancel,
            );
            if sink.cancelled {
                return;
            }
            continue;
        }
        if !file_type.is_file() {
            continue;
        }

        let relative_path = join_rel(relative_dir, &name);
        if stack.is_ignored(&relative_path, false) {
            *ignored_count += 1;
            continue;
        }

        let format = format_of(&name, &full_path);
        sink.push(
            PendingFile {
                relative_path,
                file_name: name,
                format,
                absolute_path: full_path,
            },
            cancel,
        );
        if sink.cancelled || sink.file_limit_reached {
            return;
        }
    }
}

struct PendingFile {
    relative_path: String,
    file_name: String,
    format: FileFormat,
    absolute_path: PathBuf,
}

struct FileSink<'a> {
    files: &'a mut Vec<CollectedFile>,
    read_errors: &'a mut Vec<ReadError>,
    max_files: usize,
    threads: usize,
    pending: Vec<PendingFile>,
    complete: bool,
    truncated: bool,
    cancelled: bool,
    file_limit_reached: bool,
}

impl<'a> FileSink<'a> {
    fn new(
        files: &'a mut Vec<CollectedFile>,
        read_errors: &'a mut Vec<ReadError>,
        max_files: usize,
        threads: usize,
    ) -> Self {
        Self {
            files,
            read_errors,
            max_files,
            threads,
            pending: Vec::with_capacity(HASH_BATCH),
            complete: true,
            truncated: false,
            cancelled: false,
            file_limit_reached: false,
        }
    }

    fn push(&mut self, entry: PendingFile, cancel: Option<&AtomicBool>) {
        self.pending.push(entry);
        if self.pending.len() >= HASH_BATCH {
            self.flush(cancel);
        }
    }

    fn flush(&mut self, cancel: Option<&AtomicBool>) {
        let batch = std::mem::take(&mut self.pending);
        let results = hash_batch(&batch, self.threads, cancel);
        for (entry, result) in batch.into_iter().zip(results) {
            if self.files.len() >= self.max_files {
                self.truncated = true;
                self.complete = false;
                self.file_limit_reached = true;
                return;
            }
            let hashed = match result {
                Ok(hashed) => hashed,
                Err(err)
                    if err.kind() == std::io::ErrorKind::Interrupted && is_cancelled(cancel) =>
                {
                    self.cancelled = true;
                    self.complete = false;
                    return;
                }
                Err(err) => {
                    self.read_errors.push(ReadError {
                        relative_path: entry.relative_path,
                        message: err.to_string(),
                    });
                    continue;
                }
            };
            self.files.push(CollectedFile {
                relative_path: entry.relative_path,
                file_name: entry.file_name,
                format: entry.format,
                size_bytes: hashed.size_bytes,
                mtime_ms: hashed.mtime_ms,
                sha256: hashed.sha256,
                stable: hashed.stable,
                absolute_path: entry.absolute_path,
            });
        }
    }
}

fn hash_batch(
    batch: &[PendingFile],
    threads: usize,
    cancel: Option<&AtomicBool>,
) -> Vec<std::io::Result<HashedFile>> {
    hash_batch_with(batch, threads, cancel, hash_file_with_buffer)
}

type HashResult = std::io::Result<HashedFile>;

fn hash_batch_with<F>(
    batch: &[PendingFile],
    threads: usize,
    cancel: Option<&AtomicBool>,
    hash_one: F,
) -> Vec<HashResult>
where
    F: Fn(&Path, &mut [u8], Option<&std::sync::Mutex<()>>, Option<&AtomicBool>) -> HashResult
        + Sync,
{
    let threads = threads.max(1).min(batch.len());
    if threads <= 1 || batch.len() < MIN_PARALLEL_BATCH {
        let mut buffer = vec![0u8; HASH_BUFFER_BYTES];
        return batch
            .iter()
            .map(|entry| hash_one(&entry.absolute_path, &mut buffer, None, cancel))
            .collect();
    }

    let single_stream = std::sync::Mutex::new(());
    let per_worker = batch.len().div_ceil(threads);
    let mut parts: Vec<Vec<Option<HashResult>>> = (0..threads)
        .map(|_| (0..per_worker).map(|_| None).collect())
        .collect();
    std::thread::scope(|scope| {
        let mut spawned = Vec::new();
        for (worker, part) in parts.iter_mut().enumerate() {
            let single_stream = &single_stream;
            let hash_one = &hash_one;
            let started = std::thread::Builder::new()
                .name("guanlan-collect-hash".to_owned())
                .spawn_scoped(scope, move || {
                    let mut buffer = vec![0u8; HASH_BUFFER_BYTES];
                    for (slot, index) in part.iter_mut().zip((worker..batch.len()).step_by(threads))
                    {
                        *slot = Some(hash_one(
                            &batch[index].absolute_path,
                            &mut buffer,
                            Some(single_stream),
                            cancel,
                        ));
                    }
                });
            if let Ok(handle) = started {
                spawned.push(handle);
            }
        }
        for handle in spawned {
            if handle.join().is_err() {
                eprintln!("guanlan 采集：哈希线程异常退出，未完成的文件改由采集线程计算");
            }
        }
    });

    let mut slots: Vec<Option<HashResult>> = (0..batch.len()).map(|_| None).collect();
    for (worker, part) in parts.into_iter().enumerate() {
        for (offset, result) in part.into_iter().enumerate() {
            if result.is_some() {
                slots[worker + offset * threads] = result;
            }
        }
    }
    let mut buffer = vec![0u8; HASH_BUFFER_BYTES];
    slots
        .into_iter()
        .enumerate()
        .map(|(index, slot)| {
            slot.unwrap_or_else(|| {
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    hash_one(&batch[index].absolute_path, &mut buffer, None, cancel)
                }))
                .unwrap_or_else(|_| {
                    Err(std::io::Error::other("哈希线程异常退出，本文件本轮未读取"))
                })
            })
        })
        .collect()
}

fn join_rel(relative_dir: &str, name: &str) -> String {
    if relative_dir.is_empty() {
        name.to_owned()
    } else {
        format!("{relative_dir}/{name}")
    }
}

fn is_excluded(name: &str, excluded: &[String]) -> bool {
    excluded.iter().any(|pattern| glob_match(pattern, name))
}

fn glob_match(pattern: &str, name: &str) -> bool {
    if !pattern.contains('*') {
        return pattern == name;
    }
    let parts: Vec<&str> = pattern.split('*').collect();
    let mut rest = name;
    if !rest.starts_with(parts[0]) {
        return false;
    }
    rest = &rest[parts[0].len()..];
    let last = parts[parts.len() - 1];
    for segment in &parts[1..parts.len() - 1] {
        match rest.find(segment) {
            Some(idx) => rest = &rest[idx + segment.len()..],
            None => return false,
        }
    }
    rest.ends_with(last)
}

const KNOWN_EXTENSIONLESS: &[(&str, &str)] = &[
    ("makefile", "make"),
    ("gnumakefile", "make"),
    ("dockerfile", "dockerfile"),
    ("containerfile", "containerfile"),
    ("license", "license"),
    ("licence", "license"),
    ("readme", "readme"),
    ("changelog", "changelog"),
    ("authors", "text"),
    ("contributors", "text"),
    ("copying", "license"),
    ("notice", "text"),
    ("todo", "text"),
    ("codeowners", "text"),
    (".gitignore", "gitignore"),
    (".gitattributes", "gitattributes"),
    (".gitmodules", "gitmodules"),
    (".editorconfig", "editorconfig"),
    (".env", "env"),
    (".npmrc", "npmrc"),
    (".yarnrc", "yarnrc"),
    (".prettierrc", "prettierrc"),
    (".eslintrc", "eslintrc"),
    (".babelrc", "babelrc"),
];

pub(crate) fn format_of(file_name: &str, path: &Path) -> FileFormat {
    let lower = file_name.to_ascii_lowercase();
    if lower.starts_with(".env.") {
        return FileFormat::of_extension("env");
    }
    let ext = extension_of(file_name);
    if !ext.is_empty() {
        return FileFormat::of_extension(ext);
    }
    if let Some((_, token)) = KNOWN_EXTENSIONLESS.iter().find(|(name, _)| *name == lower) {
        return FileFormat::of_extension(token);
    }
    if looks_like_pdf(path) {
        return FileFormat::of_extension("pdf");
    }
    FileFormat::of_extension(BINARY_TOKEN)
}

fn extension_of(file_name: &str) -> &str {
    match file_name.rfind('.') {
        Some(0) | None => "",
        Some(idx) => &file_name[idx..],
    }
}

fn looks_like_pdf(path: &Path) -> bool {
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut buf = [0u8; 4];
    match file.read_exact(&mut buf) {
        Ok(()) => &buf == b"%PDF",
        Err(_) => false,
    }
}

/// 稳定读取的结果
#[derive(Debug, Clone)]
pub struct HashedFile {
    pub sha256: String,
    pub size_bytes: i64,
    pub mtime_ms: f64,
    pub stable: bool,
}

/// 流式哈希的读缓冲，也是「单次读取即可读完」的界限：不超过它的文件并行哈希，
/// 更大的文件同一时刻只读一个，保持单一流式读取。
pub const HASH_BUFFER_BYTES: usize = 64 * 1024;
/// 一批一起哈希的文件数：批内按线程数交错分配，批间由采集线程按遍历顺序回填。
pub const HASH_BATCH: usize = 512;
/// 少于这个文件数不值得另起线程，直接在采集线程上算。
pub const MIN_PARALLEL_BATCH: usize = 32;
/// 并行哈希的线程数上限。
pub const MAX_HASH_THREADS: usize = 8;

/// 并行哈希的线程数：默认取可用核数（至多 [`MAX_HASH_THREADS`]），
/// 环境变量 `GUANLAN_HASH_THREADS` 显式设置时优先，设为 `1` 即回到单线程采集。
pub fn hash_threads() -> usize {
    hash_threads_from(
        std::env::var_os("GUANLAN_HASH_THREADS")
            .as_deref()
            .and_then(|raw| raw.to_str()),
        std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(1),
    )
}

fn hash_threads_from(setting: Option<&str>, available: usize) -> usize {
    if let Some(count) = setting
        .and_then(|text| text.trim().parse::<usize>().ok())
        .filter(|count| *count > 0)
    {
        return count.min(64);
    }
    available.clamp(1, MAX_HASH_THREADS)
}
/// 稳定读取：先 stat，读取并算哈希，再 stat；期间 size/mtime 变化则重读一次。
///
/// 第二次仍不稳定时 `stable` 仍为 false —— 调用方按读取问题处理，本轮不落版本
/// （与 TS `hashFileStable` 同口径）。
///
/// **恒定内存占用**：全程只持有一个 64KiB 缓冲，大文件（如 2GB 视频）的流式哈希内存峰值
/// 恒定在 64KB 量级——绝不整读大文件。
pub fn hash_file_stable(path: &Path) -> std::io::Result<HashedFile> {
    hash_file_stable_cancellable(path, None)
}

/// 稳定读取的可取消版本：每次 64KiB 分块读取前检查取消标志，大视频/归档文件也能毫秒级中止。
pub fn hash_file_stable_cancellable(
    path: &Path,
    cancel: Option<&AtomicBool>,
) -> std::io::Result<HashedFile> {
    let mut buffer = vec![0u8; HASH_BUFFER_BYTES];
    hash_file_with_buffer(path, &mut buffer, None, cancel)
}

fn hash_file_with_buffer(
    path: &Path,
    buffer: &mut [u8],
    single_stream: Option<&std::sync::Mutex<()>>,
    cancel: Option<&AtomicBool>,
) -> std::io::Result<HashedFile> {
    let first = attempt_hash(path, buffer, single_stream, cancel)?;
    if first.stable {
        return Ok(first);
    }
    attempt_hash(path, buffer, single_stream, cancel)
}

fn single_stream_guard<'a>(
    size_bytes: i64,
    buffer_bytes: usize,
    single_stream: Option<&'a std::sync::Mutex<()>>,
) -> Option<std::sync::MutexGuard<'a, ()>> {
    if size_bytes > buffer_bytes as i64 {
        single_stream.map(|gate| gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
    } else {
        None
    }
}

fn attempt_hash(
    path: &Path,
    buffer: &mut [u8],
    single_stream: Option<&std::sync::Mutex<()>>,
    cancel: Option<&AtomicBool>,
) -> std::io::Result<HashedFile> {
    if is_cancelled(cancel) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "采集已取消",
        ));
    }
    let before = stat_fingerprint(path)?;
    let _one_large_file_at_a_time = single_stream_guard(before.size, buffer.len(), single_stream);
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    loop {
        if is_cancelled(cancel) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "采集已取消",
            ));
        }
        let read = file.read(buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let after = stat_fingerprint(path)?;
    let stable = before.size == after.size && before.mtime_ns == after.mtime_ns;
    Ok(HashedFile {
        sha256: hex::encode(hasher.finalize()),
        size_bytes: after.size,
        mtime_ms: after.mtime_ms,
        stable,
    })
}

/// 文件指纹：size + mtime（纳秒）+ Node 口径的毫秒浮点。
/// watcher 轮询比对复用（契约 §6 监听语义：mtime/size 增量比对，不作为事实）。
#[derive(Debug, Clone, Copy)]
pub struct Fingerprint {
    pub size: i64,
    pub mtime_ns: i128,
    pub mtime_ms: f64,
}

/// 取文件指纹
pub fn stat_fingerprint(path: &Path) -> std::io::Result<Fingerprint> {
    let meta = fs::metadata(path)?;
    let size = meta.len() as i64;
    let (mtime_ns, mtime_ms) = match meta.modified() {
        Ok(time) => {
            let duration = time
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default();
            let secs = duration.as_secs() as i64;
            let nanos = duration.subsec_nanos() as i64;
            let millis = secs as f64 * 1000.0 + nanos as f64 / 1_000_000.0;
            (i128::from(secs) * 1_000_000_000 + i128::from(nanos), millis)
        }
        Err(_) => (0, 0.0),
    };
    Ok(Fingerprint {
        size,
        mtime_ns,
        mtime_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, rel: &str, content: &[u8]) {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("建目录");
        }
        fs::write(path, content).expect("写文件");
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("guanlan-collect-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn pinned_tree(dir: &Path) {
        write(dir, ".gitignore", b"*.log\nbuild/\n.env.local\n");
        write(dir, "a.md", b"# a");
        write(dir, "b.md", b"# b");
        write(dir, "z.log", b"log");
        write(dir, "node_modules/x.md", b"dep");
        write(dir, ".hidden/h.md", b"hidden");
        write(dir, "empty.bin", b"");
        write(dir, "s65535.bin", &[7u8; 65535]);
        write(dir, "s65536.bin", &[7u8; 65536]);
        write(dir, "s65537.bin", &[7u8; 65537]);
        write(dir, "s200000.bin", &[7u8; 200_000]);
        write(dir, "笔记 一.md", "# 中文\n".as_bytes());
        write(dir, "sub/.gitignore", b"*.bak\nscratch/\n!keep.bak\n");
        write(dir, "sub/x.bak", b"bak");
        write(dir, "sub/keep.bak", b"keep");
        write(dir, "sub/scratch/y.md", b"y");
        for i in 0..40 {
            write(
                dir,
                &format!("sub/f_{i:02}.md"),
                format!("# f{i}").as_bytes(),
            );
        }
        for i in 0..50 {
            write(
                dir,
                &format!("many/m_{i:03}.md"),
                format!("# m{i}").as_bytes(),
            );
        }
        for i in 0..120 {
            write(dir, &format!("media/v_{i:03}.mp4"), &[7u8; 2048]);
        }
        write(dir, "deep/l1/l2/l3/l4/l5/l6/l7/l8/l9/leaf.md", b"# deep");
    }

    fn pin_summary(result: &CollectResult) -> String {
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for file in &result.files {
            for byte in file.relative_path.bytes() {
                hash ^= byte as u64;
                hash = hash.wrapping_mul(0x100_0000_01b3);
            }
            hash ^= 0x1f;
            hash = hash.wrapping_mul(0x100_0000_01b3);
        }
        let name_at = |index: usize| {
            result
                .files
                .get(index)
                .map_or("-".to_owned(), |file| file.relative_path.clone())
        };
        format!(
            "{} {} {} {} {} {} {} {:08x}",
            result.complete as u8,
            result.truncated as u8,
            result.cancelled as u8,
            result.ignored_count,
            result.skipped_dirs.len(),
            result.files.len(),
            name_at(result.files.len().saturating_sub(1)),
            hash as u32
        )
    }

    fn paths_of(result: &CollectResult) -> String {
        result
            .files
            .iter()
            .map(|file| file.relative_path.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn collects_every_format_and_skips_hidden_dirs() {
        let dir = tmp_dir("all-formats");
        write(&dir, "a.md", b"# A");
        write(&dir, "docs/b.markdown", b"# B");
        write(&dir, "c.svg", b"<svg/>");
        write(&dir, "d.pdf", b"%PDF-1.4");
        write(&dir, "e.txt", b"plain");
        write(&dir, "f.docx", b"PK\x03\x04");
        write(&dir, "g.xlsx", b"PK\x03\x04");
        write(&dir, "h.png", b"\x89PNG");
        write(&dir, "i.ts", b"export const a = 1;");
        write(&dir, "j.mp4", b"\x00\x00\x00 ftypisom");
        write(&dir, "k.zip", b"PK\x03\x04");
        write(&dir, ".hidden/f.md", b"# hidden");
        write(&dir, "node_modules/g.md", b"# nm");
        write(&dir, "target/debug/artifact.md", b"# rust target");

        let result = collect_workspace(&dir, &[], DEFAULT_MAX_FILES, DEFAULT_MAX_DEPTH);
        let mut names: Vec<&str> = result
            .files
            .iter()
            .map(|f| f.relative_path.as_str())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec![
                "a.md",
                "c.svg",
                "d.pdf",
                "docs/b.markdown",
                "e.txt",
                "f.docx",
                "g.xlsx",
                "h.png",
                "i.ts",
                "j.mp4",
                "k.zip"
            ]
        );
        assert!(result.complete);
        assert!(!result.truncated);
        let a = result
            .files
            .iter()
            .find(|f| f.relative_path == "a.md")
            .unwrap();
        assert_eq!(a.format.as_str(), "md");
        assert_eq!(a.size_bytes, 3);
        assert!(a.stable);
        assert_eq!(a.sha256.len(), 64);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn format_tokens_are_fine_grained() {
        let dir = tmp_dir("tokens");
        write(&dir, "a.md", b"# A");
        write(&dir, "b.docx", b"x");
        write(&dir, "c.ts", b"x");
        write(&dir, "d.png", b"x");
        write(&dir, "e.weird", b"x");
        let result = collect_workspace(&dir, &[], DEFAULT_MAX_FILES, DEFAULT_MAX_DEPTH);
        let token_of = |rel: &str| {
            result
                .files
                .iter()
                .find(|f| f.relative_path == rel)
                .unwrap()
                .format
                .as_str()
                .to_owned()
        };
        assert_eq!(token_of("a.md"), "md");
        assert_eq!(token_of("b.docx"), "docx");
        assert_eq!(token_of("c.ts"), "ts");
        assert_eq!(token_of("d.png"), "png");
        assert_eq!(token_of("e.weird"), "weird");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn gitignore_rules_are_respected() {
        let dir = tmp_dir("gitignore");
        write(&dir, ".gitignore", b"*.log\nbuild/\n!keep.log\n");
        write(&dir, "a.log", b"x");
        write(&dir, "keep.log", b"x");
        write(&dir, "b.md", b"# B");
        write(&dir, "build/c.md", b"# C");

        let result = collect_workspace(&dir, &[], DEFAULT_MAX_FILES, DEFAULT_MAX_DEPTH);
        let mut names: Vec<&str> = result
            .files
            .iter()
            .map(|f| f.relative_path.as_str())
            .collect();
        names.sort();
        assert_eq!(names, vec![".gitignore", "b.md", "keep.log"]);
        assert!(result.ignored_count >= 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn nested_gitignore_applies_to_its_subtree_only() {
        let dir = tmp_dir("gitignore-nested");
        write(&dir, "sub/.gitignore", b"*.tmp\n");
        write(&dir, "sub/a.tmp", b"x");
        write(&dir, "sub/b.md", b"# B");
        write(&dir, "a.tmp", b"x");

        let result = collect_workspace(&dir, &[], DEFAULT_MAX_FILES, DEFAULT_MAX_DEPTH);
        let mut names: Vec<&str> = result
            .files
            .iter()
            .map(|f| f.relative_path.as_str())
            .collect();
        names.sort();
        assert_eq!(names, vec!["a.tmp", "sub/.gitignore", "sub/b.md"]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn targeted_collect_respects_gitignore() {
        let dir = tmp_dir("gitignore-target");
        write(&dir, ".gitignore", b"*.log\n");
        write(&dir, "a.log", b"x");
        write(&dir, "b.md", b"# B");

        let result = collect_specific_paths(&dir, &["a.log".to_owned(), "b.md".to_owned()]);
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].relative_path, "b.md");
        assert_eq!(result.ignored_count, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pdf_magic_without_extension_is_collected() {
        let dir = tmp_dir("pdf-magic");
        write(&dir, "mystery", b"%PDF-1.7\n...");
        let result = collect_workspace(&dir, &[], DEFAULT_MAX_FILES, DEFAULT_MAX_DEPTH);
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].format.as_str(), "pdf");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_root_is_incomplete_with_read_error() {
        let dir = tmp_dir("missing");
        let result = collect_workspace(&dir, &[], DEFAULT_MAX_FILES, DEFAULT_MAX_DEPTH);
        assert!(!result.complete);
        assert_eq!(result.read_errors.len(), 1);
        assert_eq!(result.read_errors[0].relative_path, ".");
    }

    #[test]
    fn extension_rules_match_node() {
        assert_eq!(extension_of("a.md"), ".md");
        assert_eq!(extension_of(".md"), "");
        assert_eq!(extension_of("noext"), "");
        assert_eq!(extension_of("a.b.md"), ".md");
    }

    #[test]
    fn dotenv_templates_are_text_not_binary() {
        for name in [".env.example", ".env.local", ".env.production.local"] {
            let format = format_of(name, Path::new(name));
            assert_eq!(format.as_str(), "env", "{name} 应沿用 env 口径");
            assert_eq!(
                format.class(),
                crate::index::file_format::FormatClass::Code,
                "{name} 是纯文本模板，不得落入 Binary 免拷面板"
            );
        }
        assert_eq!(format_of(".env", Path::new(".env")).as_str(), "env");
        assert_eq!(
            format_of("example.png", Path::new("example.png")).as_str(),
            "png",
            "普通扩展名不受 .env. 规则影响"
        );
    }

    #[test]
    fn empty_subdir_gitignore_does_not_drop_parent_rules() {
        let dir = tmp_dir("gitignore-empty-sub");
        write(&dir, ".gitignore", b"*.log\n");
        write(&dir, "sub/.gitignore", b"# only comment\n\n");
        write(&dir, "sub/skip.log", b"x");
        write(&dir, "sub/keep.md", b"# K");
        write(&dir, "sibling/after.log", b"x");

        let result = collect_workspace(&dir, &[], DEFAULT_MAX_FILES, DEFAULT_MAX_DEPTH);
        let mut names: Vec<&str> = result
            .files
            .iter()
            .map(|f| f.relative_path.as_str())
            .collect();
        names.sort();
        assert_eq!(names, vec![".gitignore", "sub/.gitignore", "sub/keep.md"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn large_binary_stream_hash_keeps_memory_flat() {
        let dir = tmp_dir("big");
        fs::create_dir_all(&dir).expect("建目录");
        let path = dir.join("big.bin");
        let file = fs::File::create(&path).expect("建大文件");
        let chunk = vec![7u8; 1024 * 1024];
        let mut writer = std::io::BufWriter::new(file);
        use std::io::Write;
        for _ in 0..8 {
            writer.write_all(&chunk).expect("写大文件");
        }
        writer.flush().expect("刷新");
        drop(writer);
        let hashed = hash_file_stable(&path).expect("流式哈希");
        assert_eq!(hashed.size_bytes, 8 * 1024 * 1024);
        assert_eq!(hashed.sha256.len(), 64);
        assert!(hashed.stable);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_workspace_cancellable_and_hash_abort_promptly() {
        let dir = tmp_dir("cancel");
        write(&dir, "a.md", b"# A");
        write(&dir, "sub/b.mp4", &vec![0x5Au8; 512 * 1024]);

        let flag = AtomicBool::new(true);
        let result = collect_workspace_cancellable(
            &dir,
            &[],
            DEFAULT_MAX_FILES,
            DEFAULT_MAX_DEPTH,
            Some(&flag),
        );
        assert!(result.cancelled, "已置位取消标志时必须立即中止采集");
        assert!(
            !result.complete,
            "中止采集范围不完整，complete 必须为 false"
        );
        assert!(result.files.is_empty());
        assert!(result.read_errors.is_empty(), "协作取消不得误记为读取错误");

        let hash_err = hash_file_stable_cancellable(&dir.join("sub/b.mp4"), Some(&flag))
            .expect_err("流式哈希应响应取消标志返回 Interrupted");
        assert_eq!(hash_err.kind(), std::io::ErrorKind::Interrupted);

        let specific = collect_specific_paths_cancellable(
            &dir,
            &["a.md".to_owned(), "sub/b.mp4".to_owned()],
            Some(&flag),
        );
        assert!(specific.cancelled);
        assert!(specific.read_errors.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }
    fn collect_with_threads(
        dir: &Path,
        max_files: usize,
        max_depth: usize,
        threads: usize,
    ) -> CollectResult {
        collect_workspace_with_threads(dir, &[], max_files, max_depth, None, true, threads)
    }

    type CollectedSnapshot = (
        Vec<(String, String, i64, bool, String)>,
        Vec<(String, String)>,
        bool,
        bool,
        bool,
        usize,
        Vec<String>,
    );

    fn snapshot_of(result: &CollectResult) -> CollectedSnapshot {
        let mut read_errors: Vec<(String, String)> = result
            .read_errors
            .iter()
            .map(|err| (err.relative_path.clone(), err.message.clone()))
            .collect();
        read_errors.sort();
        (
            result
                .files
                .iter()
                .map(|file| {
                    (
                        file.relative_path.clone(),
                        file.sha256.clone(),
                        file.size_bytes,
                        file.stable,
                        file.format.as_str().to_owned(),
                    )
                })
                .collect(),
            read_errors,
            result.complete,
            result.truncated,
            result.cancelled,
            result.ignored_count,
            result
                .skipped_dirs
                .iter()
                .map(|dir| dir.relative_path.clone())
                .collect(),
        )
    }

    fn mixed_tree(tag: &str) -> PathBuf {
        let dir = tmp_dir(tag);
        write(&dir, ".gitignore", b"*.log\n");
        write(&dir, "a.md", b"# a");
        write(&dir, "empty.bin", b"");
        write(&dir, "at-buffer.bin", &vec![1u8; HASH_BUFFER_BYTES]);
        write(&dir, "over-buffer.bin", &vec![2u8; HASH_BUFFER_BYTES + 1]);
        write(&dir, "large.bin", &vec![3u8; HASH_BUFFER_BYTES * 5 + 7]);
        write(&dir, "sub/.gitignore", b"*.bak\n!keep.bak\n");
        write(&dir, "sub/skip.bak", b"bak");
        write(&dir, "sub/keep.bak", b"keep");
        for i in 0..70 {
            write(
                &dir,
                &format!("sub/f_{i:02}.md"),
                format!("# f{i}").as_bytes(),
            );
        }
        for i in 0..120 {
            write(&dir, &format!("media/v_{i:03}.mp4"), &[9u8; 64]);
        }
        write(&dir, "deep/l2/l3/l4/leaf.md", b"# deep");
        dir
    }

    #[test]
    fn parallel_collection_matches_single_threaded_collection() {
        let dir = mixed_tree("parallel-equal");
        let single = snapshot_of(&collect_with_threads(
            &dir,
            DEFAULT_MAX_FILES,
            DEFAULT_MAX_DEPTH,
            1,
        ));
        assert!(
            single.0.iter().any(|file| file.0 == "over-buffer.bin"),
            "夹具应包含恰好跨过读缓冲大小的文件"
        );
        assert!(single.6.contains(&"media".to_owned()), "媒体目录应被熔断");
        assert_eq!(single.5, 1, "sub/skip.bak 被嵌套规则忽略");
        for threads in [2, 3, 8, 64] {
            let parallel = snapshot_of(&collect_with_threads(
                &dir,
                DEFAULT_MAX_FILES,
                DEFAULT_MAX_DEPTH,
                threads,
            ));
            assert_eq!(
                parallel, single,
                "{threads} 线程的采集结果应与单线程逐项一致"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn limits_cut_the_same_files_whatever_the_thread_count() {
        let dir = mixed_tree("parallel-limits");
        for max_files in [
            0usize, 1, 3, 7, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 1000,
        ] {
            for max_depth in [DEFAULT_MAX_DEPTH, 3] {
                let single = snapshot_of(&collect_with_threads(&dir, max_files, max_depth, 1));
                let parallel = snapshot_of(&collect_with_threads(&dir, max_files, max_depth, 8));
                assert_eq!(
                    parallel, single,
                    "max_files={max_files} max_depth={max_depth}：触顶与截断判定不应随线程数变化"
                );
            }
        }

        let total = collect_with_threads(&dir, usize::MAX, DEFAULT_MAX_DEPTH, 8)
            .files
            .len();
        let at_limit = collect_with_threads(&dir, total, DEFAULT_MAX_DEPTH, 8);
        assert_eq!(at_limit.files.len(), total);
        assert!(
            at_limit.truncated,
            "收满上限后遍历还遇到被忽略的条目时，与单线程一样标记截断"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bulk_media_directory_is_judged_by_its_own_entries_before_the_depth_limit() {
        let dir = mixed_tree("bulk-own-entries");
        let result = collect_with_threads(&dir, DEFAULT_MAX_FILES, 0, 8);
        assert!(
            result
                .skipped_dirs
                .iter()
                .any(|skipped| skipped.relative_path == "media"),
            "熔断看的是子目录自己的条目"
        );
        assert!(!result
            .files
            .iter()
            .any(|file| file.relative_path.starts_with("media/")));
        assert!(result.truncated, "deep 超出深度上限，范围不完整");
        assert!(!result.complete);

        let _ = fs::remove_dir_all(&dir);
    }

    fn pending_batch(dir: &Path, count: usize) -> Vec<PendingFile> {
        (0..count)
            .map(|index| {
                let name = format!("f_{index:02}.bin");
                write(dir, &name, &[index as u8; 8]);
                PendingFile {
                    relative_path: name.clone(),
                    file_name: name.clone(),
                    format: FileFormat::of_extension("bin"),
                    absolute_path: dir.join(&name),
                }
            })
            .collect()
    }

    fn fake_hash_of_name(
        path: &Path,
        _: &mut [u8],
        _: Option<&std::sync::Mutex<()>>,
        _: Option<&AtomicBool>,
    ) -> std::io::Result<HashedFile> {
        Ok(HashedFile {
            sha256: path
                .file_name()
                .expect("文件名")
                .to_string_lossy()
                .into_owned(),
            size_bytes: 8,
            mtime_ms: 0.0,
            stable: true,
        })
    }

    #[test]
    fn batch_hashes_files_concurrently_and_reports_in_collection_order() {
        let dir = tmp_dir("batch-order");
        fs::create_dir_all(&dir).expect("建目录");
        let batch = pending_batch(&dir, 48);
        let in_flight = std::sync::atomic::AtomicUsize::new(0);
        let peak = std::sync::atomic::AtomicUsize::new(0);
        let slow_hash = |path: &Path,
                         buffer: &mut [u8],
                         gate: Option<&std::sync::Mutex<()>>,
                         cancel: Option<&AtomicBool>|
         -> std::io::Result<HashedFile> {
            let now = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(now, Ordering::SeqCst);
            std::thread::sleep(std::time::Duration::from_millis(20));
            in_flight.fetch_sub(1, Ordering::SeqCst);
            fake_hash_of_name(path, buffer, gate, cancel)
        };

        let results = hash_batch_with(&batch, 4, None, slow_hash);

        let reported: Vec<&str> = results
            .iter()
            .map(|result| result.as_ref().expect("全部读取成功").sha256.as_str())
            .collect();
        assert_eq!(
            reported,
            (0..48)
                .map(|index| format!("f_{index:02}.bin"))
                .collect::<Vec<_>>(),
            "结果按采集顺序回填，与哪个线程先算完无关"
        );
        assert!(
            peak.load(Ordering::SeqCst) >= 2,
            "4 个哈希线程应同时读取多个文件，实测并发峰值 {}",
            peak.load(Ordering::SeqCst)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn files_abandoned_by_a_panicking_worker_become_read_errors() {
        let dir = tmp_dir("batch-panic");
        fs::create_dir_all(&dir).expect("建目录");
        let batch = pending_batch(&dir, 48);
        let crashing_hash = |path: &Path,
                             buffer: &mut [u8],
                             gate: Option<&std::sync::Mutex<()>>,
                             cancel: Option<&AtomicBool>|
         -> std::io::Result<HashedFile> {
            if path.file_name().expect("文件名") == "f_13.bin" {
                std::panic::panic_any("注入的哈希线程崩溃");
            }
            fake_hash_of_name(path, buffer, gate, cancel)
        };

        let results = hash_batch_with(&batch, 4, None, crashing_hash);

        assert_eq!(results.len(), 48, "每个文件都有结果");
        for (index, result) in results.iter().enumerate() {
            if index == 13 {
                let message = result
                    .as_ref()
                    .expect_err("崩溃线程留下的文件按读取问题记账")
                    .to_string();
                assert!(message.contains("异常退出"), "实际错误：{message}");
            } else {
                assert!(
                    result.is_ok(),
                    "f_{index:02}.bin 应由其它线程或采集线程完成"
                );
            }
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_files_larger_than_the_buffer_take_the_single_stream_gate() {
        let gate = std::sync::Mutex::new(());
        assert!(
            single_stream_guard(HASH_BUFFER_BYTES as i64, HASH_BUFFER_BYTES, Some(&gate)).is_none()
        );
        assert!(
            single_stream_guard(HASH_BUFFER_BYTES as i64 + 1, HASH_BUFFER_BYTES, Some(&gate))
                .is_some()
        );
        assert!(single_stream_guard(1 << 30, HASH_BUFFER_BYTES, None).is_none());
    }

    #[test]
    fn hash_threads_follow_explicit_setting_then_available_cores() {
        assert_eq!(hash_threads_from(None, 24), MAX_HASH_THREADS);
        assert_eq!(hash_threads_from(None, 2), 2);
        assert_eq!(hash_threads_from(None, 0), 1);
        assert_eq!(hash_threads_from(Some(" 1 "), 24), 1);
        assert_eq!(hash_threads_from(Some("3"), 24), 3);
        assert_eq!(hash_threads_from(Some("999"), 24), 64);
        assert_eq!(hash_threads_from(Some("0"), 24), MAX_HASH_THREADS);
        assert_eq!(hash_threads_from(Some("auto"), 24), MAX_HASH_THREADS);
    }

    const PINNED_COLLECTIONS: &[(usize, usize, bool, &str)] = &[
        (0, 0, true, "0 1 0 0 0 0 - 84222325"),
        (1, 0, true, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 0, true, "0 1 0 0 0 2 a.md fae83605"),
        (5, 0, true, "0 1 0 0 1 5 s200000.bin 6ae6c2fb"),
        (40, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (41, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (42, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (60, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (62, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (99, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (100, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (101, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (150, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (200, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (201, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (220, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (usize::MAX, 0, true, "0 1 0 1 1 9 笔记 一.md f03326bc"),
        (0, 0, false, "0 1 0 0 0 0 - 84222325"),
        (1, 0, false, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 0, false, "0 1 0 0 0 2 a.md fae83605"),
        (5, 0, false, "0 1 0 0 0 5 s200000.bin 6ae6c2fb"),
        (40, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (41, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (42, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (60, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (62, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (99, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (100, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (101, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (150, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (200, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (201, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (220, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (usize::MAX, 0, false, "0 1 0 1 0 9 笔记 一.md f03326bc"),
        (0, 1, true, "0 1 0 0 0 0 - 84222325"),
        (1, 1, true, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 1, true, "0 1 0 0 0 2 a.md fae83605"),
        (5, 1, true, "0 1 0 0 0 5 many/m_000.md 7891a162"),
        (40, 1, true, "0 1 0 0 0 40 many/m_035.md 2cf219c2"),
        (41, 1, true, "0 1 0 0 0 41 many/m_036.md 13b7877b"),
        (42, 1, true, "0 1 0 0 0 42 many/m_037.md 7b7c36ed"),
        (60, 1, true, "0 1 0 0 1 60 sub/f_00.md 3cb30354"),
        (62, 1, true, "0 1 0 0 1 62 sub/f_02.md 3e3f184d"),
        (99, 1, true, "0 1 0 0 1 99 sub/f_39.md 95c52ccc"),
        (100, 1, true, "0 1 0 0 1 100 sub/keep.bak 7cbcdf7b"),
        (101, 1, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (150, 1, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (200, 1, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (201, 1, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (220, 1, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (usize::MAX, 1, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (0, 1, false, "0 1 0 0 0 0 - 84222325"),
        (1, 1, false, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 1, false, "0 1 0 0 0 2 a.md fae83605"),
        (5, 1, false, "0 1 0 0 0 5 many/m_000.md 7891a162"),
        (40, 1, false, "0 1 0 0 0 40 many/m_035.md 2cf219c2"),
        (41, 1, false, "0 1 0 0 0 41 many/m_036.md 13b7877b"),
        (42, 1, false, "0 1 0 0 0 42 many/m_037.md 7b7c36ed"),
        (60, 1, false, "0 1 0 0 0 60 media/v_005.mp4 6e4395e8"),
        (62, 1, false, "0 1 0 0 0 62 media/v_007.mp4 939b6df9"),
        (99, 1, false, "0 1 0 0 0 99 media/v_044.mp4 d5104079"),
        (100, 1, false, "0 1 0 0 0 100 media/v_045.mp4 7f54f508"),
        (101, 1, false, "0 1 0 0 0 101 media/v_046.mp4 3cc0988e"),
        (150, 1, false, "0 1 0 0 0 150 media/v_095.mp4 d4578861"),
        (200, 1, false, "0 1 0 0 0 200 sub/f_20.md 9586940a"),
        (201, 1, false, "0 1 0 0 0 201 sub/f_21.md 95704aa3"),
        (220, 1, false, "0 1 0 0 0 220 sub/keep.bak 0c57f51f"),
        (usize::MAX, 1, false, "0 1 0 3 0 221 笔记 一.md 75fb0246"),
        (0, 2, true, "0 1 0 0 0 0 - 84222325"),
        (1, 2, true, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 2, true, "0 1 0 0 0 2 a.md fae83605"),
        (5, 2, true, "0 1 0 0 0 5 many/m_000.md 7891a162"),
        (40, 2, true, "0 1 0 0 0 40 many/m_035.md 2cf219c2"),
        (41, 2, true, "0 1 0 0 0 41 many/m_036.md 13b7877b"),
        (42, 2, true, "0 1 0 0 0 42 many/m_037.md 7b7c36ed"),
        (60, 2, true, "0 1 0 0 1 60 sub/f_00.md 3cb30354"),
        (62, 2, true, "0 1 0 0 1 62 sub/f_02.md 3e3f184d"),
        (99, 2, true, "0 1 0 0 1 99 sub/f_39.md 95c52ccc"),
        (100, 2, true, "0 1 0 0 1 100 sub/keep.bak 7cbcdf7b"),
        (101, 2, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (150, 2, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (200, 2, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (201, 2, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (220, 2, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (usize::MAX, 2, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (0, 2, false, "0 1 0 0 0 0 - 84222325"),
        (1, 2, false, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 2, false, "0 1 0 0 0 2 a.md fae83605"),
        (5, 2, false, "0 1 0 0 0 5 many/m_000.md 7891a162"),
        (40, 2, false, "0 1 0 0 0 40 many/m_035.md 2cf219c2"),
        (41, 2, false, "0 1 0 0 0 41 many/m_036.md 13b7877b"),
        (42, 2, false, "0 1 0 0 0 42 many/m_037.md 7b7c36ed"),
        (60, 2, false, "0 1 0 0 0 60 media/v_005.mp4 6e4395e8"),
        (62, 2, false, "0 1 0 0 0 62 media/v_007.mp4 939b6df9"),
        (99, 2, false, "0 1 0 0 0 99 media/v_044.mp4 d5104079"),
        (100, 2, false, "0 1 0 0 0 100 media/v_045.mp4 7f54f508"),
        (101, 2, false, "0 1 0 0 0 101 media/v_046.mp4 3cc0988e"),
        (150, 2, false, "0 1 0 0 0 150 media/v_095.mp4 d4578861"),
        (200, 2, false, "0 1 0 0 0 200 sub/f_20.md 9586940a"),
        (201, 2, false, "0 1 0 0 0 201 sub/f_21.md 95704aa3"),
        (220, 2, false, "0 1 0 0 0 220 sub/keep.bak 0c57f51f"),
        (usize::MAX, 2, false, "0 1 0 3 0 221 笔记 一.md 75fb0246"),
        (0, 3, true, "0 1 0 0 0 0 - 84222325"),
        (1, 3, true, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 3, true, "0 1 0 0 0 2 a.md fae83605"),
        (5, 3, true, "0 1 0 0 0 5 many/m_000.md 7891a162"),
        (40, 3, true, "0 1 0 0 0 40 many/m_035.md 2cf219c2"),
        (41, 3, true, "0 1 0 0 0 41 many/m_036.md 13b7877b"),
        (42, 3, true, "0 1 0 0 0 42 many/m_037.md 7b7c36ed"),
        (60, 3, true, "0 1 0 0 1 60 sub/f_00.md 3cb30354"),
        (62, 3, true, "0 1 0 0 1 62 sub/f_02.md 3e3f184d"),
        (99, 3, true, "0 1 0 0 1 99 sub/f_39.md 95c52ccc"),
        (100, 3, true, "0 1 0 0 1 100 sub/keep.bak 7cbcdf7b"),
        (101, 3, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (150, 3, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (200, 3, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (201, 3, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (220, 3, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (usize::MAX, 3, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (0, 3, false, "0 1 0 0 0 0 - 84222325"),
        (1, 3, false, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 3, false, "0 1 0 0 0 2 a.md fae83605"),
        (5, 3, false, "0 1 0 0 0 5 many/m_000.md 7891a162"),
        (40, 3, false, "0 1 0 0 0 40 many/m_035.md 2cf219c2"),
        (41, 3, false, "0 1 0 0 0 41 many/m_036.md 13b7877b"),
        (42, 3, false, "0 1 0 0 0 42 many/m_037.md 7b7c36ed"),
        (60, 3, false, "0 1 0 0 0 60 media/v_005.mp4 6e4395e8"),
        (62, 3, false, "0 1 0 0 0 62 media/v_007.mp4 939b6df9"),
        (99, 3, false, "0 1 0 0 0 99 media/v_044.mp4 d5104079"),
        (100, 3, false, "0 1 0 0 0 100 media/v_045.mp4 7f54f508"),
        (101, 3, false, "0 1 0 0 0 101 media/v_046.mp4 3cc0988e"),
        (150, 3, false, "0 1 0 0 0 150 media/v_095.mp4 d4578861"),
        (200, 3, false, "0 1 0 0 0 200 sub/f_20.md 9586940a"),
        (201, 3, false, "0 1 0 0 0 201 sub/f_21.md 95704aa3"),
        (220, 3, false, "0 1 0 0 0 220 sub/keep.bak 0c57f51f"),
        (usize::MAX, 3, false, "0 1 0 3 0 221 笔记 一.md 75fb0246"),
        (0, 4, true, "0 1 0 0 0 0 - 84222325"),
        (1, 4, true, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 4, true, "0 1 0 0 0 2 a.md fae83605"),
        (5, 4, true, "0 1 0 0 0 5 many/m_000.md 7891a162"),
        (40, 4, true, "0 1 0 0 0 40 many/m_035.md 2cf219c2"),
        (41, 4, true, "0 1 0 0 0 41 many/m_036.md 13b7877b"),
        (42, 4, true, "0 1 0 0 0 42 many/m_037.md 7b7c36ed"),
        (60, 4, true, "0 1 0 0 1 60 sub/f_00.md 3cb30354"),
        (62, 4, true, "0 1 0 0 1 62 sub/f_02.md 3e3f184d"),
        (99, 4, true, "0 1 0 0 1 99 sub/f_39.md 95c52ccc"),
        (100, 4, true, "0 1 0 0 1 100 sub/keep.bak 7cbcdf7b"),
        (101, 4, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (150, 4, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (200, 4, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (201, 4, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (220, 4, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (usize::MAX, 4, true, "0 1 0 3 1 101 笔记 一.md a3610c9a"),
        (0, 4, false, "0 1 0 0 0 0 - 84222325"),
        (1, 4, false, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 4, false, "0 1 0 0 0 2 a.md fae83605"),
        (5, 4, false, "0 1 0 0 0 5 many/m_000.md 7891a162"),
        (40, 4, false, "0 1 0 0 0 40 many/m_035.md 2cf219c2"),
        (41, 4, false, "0 1 0 0 0 41 many/m_036.md 13b7877b"),
        (42, 4, false, "0 1 0 0 0 42 many/m_037.md 7b7c36ed"),
        (60, 4, false, "0 1 0 0 0 60 media/v_005.mp4 6e4395e8"),
        (62, 4, false, "0 1 0 0 0 62 media/v_007.mp4 939b6df9"),
        (99, 4, false, "0 1 0 0 0 99 media/v_044.mp4 d5104079"),
        (100, 4, false, "0 1 0 0 0 100 media/v_045.mp4 7f54f508"),
        (101, 4, false, "0 1 0 0 0 101 media/v_046.mp4 3cc0988e"),
        (150, 4, false, "0 1 0 0 0 150 media/v_095.mp4 d4578861"),
        (200, 4, false, "0 1 0 0 0 200 sub/f_20.md 9586940a"),
        (201, 4, false, "0 1 0 0 0 201 sub/f_21.md 95704aa3"),
        (220, 4, false, "0 1 0 0 0 220 sub/keep.bak 0c57f51f"),
        (usize::MAX, 4, false, "0 1 0 3 0 221 笔记 一.md 75fb0246"),
        (0, 32, true, "0 1 0 0 0 0 - 84222325"),
        (1, 32, true, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 32, true, "0 1 0 0 0 2 a.md fae83605"),
        (5, 32, true, "0 1 0 0 0 5 empty.bin f8a0b1af"),
        (40, 32, true, "0 1 0 0 0 40 many/m_034.md 6ae9e4a3"),
        (41, 32, true, "0 1 0 0 0 41 many/m_035.md 6d3b9017"),
        (42, 32, true, "0 1 0 0 0 42 many/m_036.md 6ad6d532"),
        (60, 32, true, "0 1 0 0 1 60 sub/.gitignore 79e7aab9"),
        (62, 32, true, "0 1 0 0 1 62 sub/f_01.md 663c5762"),
        (99, 32, true, "0 1 0 0 1 99 sub/f_38.md be6db905"),
        (100, 32, true, "0 1 0 0 1 100 sub/f_39.md 79b6b159"),
        (101, 32, true, "0 1 0 0 1 101 sub/keep.bak 98f8b470"),
        (150, 32, true, "1 0 0 3 1 102 笔记 一.md 01fd1da5"),
        (200, 32, true, "1 0 0 3 1 102 笔记 一.md 01fd1da5"),
        (201, 32, true, "1 0 0 3 1 102 笔记 一.md 01fd1da5"),
        (220, 32, true, "1 0 0 3 1 102 笔记 一.md 01fd1da5"),
        (usize::MAX, 32, true, "1 0 0 3 1 102 笔记 一.md 01fd1da5"),
        (0, 32, false, "0 1 0 0 0 0 - 84222325"),
        (1, 32, false, "0 1 0 0 0 1 .gitignore 2af1f0ce"),
        (2, 32, false, "0 1 0 0 0 2 a.md fae83605"),
        (5, 32, false, "0 1 0 0 0 5 empty.bin f8a0b1af"),
        (40, 32, false, "0 1 0 0 0 40 many/m_034.md 6ae9e4a3"),
        (41, 32, false, "0 1 0 0 0 41 many/m_035.md 6d3b9017"),
        (42, 32, false, "0 1 0 0 0 42 many/m_036.md 6ad6d532"),
        (60, 32, false, "0 1 0 0 0 60 media/v_004.mp4 ac95a340"),
        (62, 32, false, "0 1 0 0 0 62 media/v_006.mp4 e4187c4f"),
        (99, 32, false, "0 1 0 0 0 99 media/v_043.mp4 4c394de4"),
        (100, 32, false, "0 1 0 0 0 100 media/v_044.mp4 ea63553c"),
        (101, 32, false, "0 1 0 0 0 101 media/v_045.mp4 5d709f09"),
        (150, 32, false, "0 1 0 0 0 150 media/v_094.mp4 ce658cee"),
        (200, 32, false, "0 1 0 0 0 200 sub/f_19.md 4fe108b5"),
        (201, 32, false, "0 1 0 0 0 201 sub/f_20.md 13d702ff"),
        (220, 32, false, "0 1 0 0 0 220 sub/f_39.md a912f39d"),
        (usize::MAX, 32, false, "1 0 0 3 0 222 笔记 一.md 93507029"),
    ];

    const PINNED_CANCELLED_COLLECTIONS: &[(usize, usize, bool, &str)] = &[
        (0, 0, true, "0 0 1 0 0 0 - 84222325"),
        (0, 0, false, "0 0 1 0 0 0 - 84222325"),
        (0, 3, true, "0 0 1 0 0 0 - 84222325"),
        (0, 3, false, "0 0 1 0 0 0 - 84222325"),
    ];

    #[test]
    fn collection_outcomes_match_the_vectors_pinned_from_the_previous_collector() {
        let dir = tmp_dir("pinned");
        pinned_tree(&dir);
        for (max_files, max_depth, skip_bulk, expected) in PINNED_COLLECTIONS {
            let result =
                collect_workspace_with_policy(&dir, &[], *max_files, *max_depth, None, *skip_bulk);
            assert_eq!(
                pin_summary(&result),
                *expected,
                "max_files={max_files} max_depth={max_depth} skip_bulk={skip_bulk}，字段依次是 \
                 complete truncated cancelled ignored skipped files 末个路径 路径序列的 FNV 哈希：\n{}",
                paths_of(&result)
            );
        }
        for (_, max_depth, skip_bulk, expected) in PINNED_CANCELLED_COLLECTIONS {
            let cancel = AtomicBool::new(true);
            let result =
                collect_workspace_with_policy(&dir, &[], 0, *max_depth, Some(&cancel), *skip_bulk);
            assert_eq!(
                pin_summary(&result),
                *expected,
                "取消前已采集：max_depth={max_depth} skip_bulk={skip_bulk}"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
