//! Git Worktree 主仓归一解析与双根路径沙箱（MA-02）。
//!
//! 纯文件系统读取（零 `git.exe` 子进程依赖）：
//! - 精确鉴别 Git Worktree（`gitdir` 指向 `.../.git/worktrees/<name>` 且含 `commondir`），
//!   自动归一回主仓库 `rootKey`，确保主仓与全部并行 Worktree 共享同一套 `index.db`；
//! - 严防 Git Submodule（`.../.git/modules/<name>`）向上穿透污染父仓；
//! - 支持将 Worktree 绝对路径与主仓绝对路径统一归一化为受沙箱与密钥过滤约束的相对路径。

use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

use guanlan_core::error::GuanlanError;

/// 当前目录若位于 Git Worktree 内，记录其独立上下文元数据。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeMeta {
    pub worktree_root: PathBuf,
    pub branch: Option<String>,
    pub worktree_name: String,
}

/// 代理启动时解析出的权威工作区目标（主仓库根 + 16 位 hex `root_key` + 可选 Worktree 上下文）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedWorkspaceTarget {
    pub main_repo_root: PathBuf,
    pub root_key: String,
    pub worktree_meta: Option<WorktreeMeta>,
}

/// 从 `cwd` 解析权威工作区目标；`exact_root = true` 时强制锁定 `cwd` 不做 Worktree 向上归一。
pub fn resolve_workspace_target(
    cwd: &Path,
    exact_root: bool,
) -> Result<ResolvedWorkspaceTarget, GuanlanError> {
    let normalized_cwd = strip_verbatim(lexical_normalize_abs(cwd)?);
    if !normalized_cwd.is_dir() {
        return Err(GuanlanError::NotFound(format!(
            "工作区目录不存在：{}",
            normalized_cwd.display()
        )));
    }
    if exact_root {
        let root_str = normalized_cwd.to_string_lossy().into_owned();
        let root_key = crate::runtime::workspace_root_key(&root_str)?;
        return Ok(ResolvedWorkspaceTarget {
            main_repo_root: normalized_cwd,
            root_key,
            worktree_meta: None,
        });
    }

    let mut cursor: Option<&Path> = Some(normalized_cwd.as_path());
    let mut main_repo_root = normalized_cwd.clone();
    let mut worktree_meta: Option<WorktreeMeta> = None;

    while let Some(dir) = cursor {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            main_repo_root = dir.to_path_buf();
            break;
        }
        if dot_git.is_file() {
            if let Some((resolved_main, meta)) = try_parse_worktree_git_file(dir, &dot_git)? {
                main_repo_root = resolved_main;
                worktree_meta = Some(meta);
            } else {
                main_repo_root = dir.to_path_buf();
            }
            break;
        }
        cursor = dir.parent();
    }

    let main_str = main_repo_root.to_string_lossy().into_owned();
    let root_key = crate::runtime::workspace_root_key(&main_str)?;
    Ok(ResolvedWorkspaceTarget {
        main_repo_root,
        root_key,
        worktree_meta,
    })
}

fn try_parse_worktree_git_file(
    wt_root: &Path,
    dot_git_file: &Path,
) -> Result<Option<(PathBuf, WorktreeMeta)>, GuanlanError> {
    let raw = std::fs::read_to_string(dot_git_file)
        .map_err(|e| GuanlanError::Internal(format!("读取 .git 文件失败：{e}")))?;
    let Some(first_line) = raw.lines().find(|l| !l.trim().is_empty()) else {
        return Ok(None);
    };
    let Some(raw_gitdir) = first_line
        .trim()
        .strip_prefix("gitdir:")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };

    let git_dir_candidate = resolve_relative_to(wt_root, raw_gitdir)?;
    if !git_dir_candidate.is_dir() {
        return Ok(None);
    }
    let commondir_file = git_dir_candidate.join("commondir");
    let parent_is_worktrees = git_dir_candidate
        .parent()
        .and_then(|p| p.file_name())
        .is_some_and(|name| name == OsStr::new("worktrees"));
    if !commondir_file.is_file() || !parent_is_worktrees {
        return Ok(None);
    }

    let commondir_raw = std::fs::read_to_string(&commondir_file)
        .map_err(|e| GuanlanError::Internal(format!("读取 commondir 失败：{e}")))?;
    let commondir_rel = commondir_raw.trim();
    if commondir_rel.is_empty() {
        return Ok(None);
    }
    let common_git_dir = resolve_relative_to(&git_dir_candidate, commondir_rel)?;
    if !common_git_dir.join("HEAD").is_file() {
        return Ok(None);
    }
    let Some(main_repo_root) = common_git_dir.parent().map(Path::to_path_buf) else {
        return Ok(None);
    };
    if !main_repo_root.is_dir() {
        return Ok(None);
    }
    let branch = read_head_branch(&git_dir_candidate.join("HEAD"));
    let worktree_name = git_dir_candidate
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "worktree".to_owned());

    Ok(Some((
        main_repo_root,
        WorktreeMeta {
            worktree_root: wt_root.to_path_buf(),
            branch,
            worktree_name,
        },
    )))
}

fn read_head_branch(head_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(head_path).ok()?;
    let trimmed = raw.trim();
    if let Some(ref_path) = trimmed.strip_prefix("ref:") {
        let ref_trimmed = ref_path.trim();
        return Some(
            ref_trimmed
                .strip_prefix("refs/heads/")
                .unwrap_or(ref_trimmed)
                .to_owned(),
        );
    }
    if trimmed.is_empty() {
        return None;
    }
    let short: String = trimmed.chars().take(7).collect();
    Some(format!("detached:{short}"))
}

/// 将外部传入的文件路径（支持 Worktree 绝对路径、主仓绝对路径、`guanlan://` 或相对路径）
/// 统一归一化为安全的 `/` 分隔工作区相对路径，并执行双根逃逸与敏感凭据拦截。
pub fn remap_dual_root_path(
    input: &str,
    target: &ResolvedWorkspaceTarget,
) -> Result<String, GuanlanError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(GuanlanError::BadRequest(
            "PATH_ESCAPE_DENIED: 路径不能为空".to_owned(),
        ));
    }
    if trimmed.contains('\0') || trimmed.chars().any(|c| c.is_control()) {
        return Err(GuanlanError::BadRequest(
            "PATH_ESCAPE_DENIED: 路径包含空字节或控制字符".to_owned(),
        ));
    }
    let stripped = trimmed.strip_prefix("guanlan://").unwrap_or(trimmed).trim();
    let lower = stripped.to_ascii_lowercase();
    if lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%00")
    {
        return Err(GuanlanError::BadRequest(format!(
            "PATH_ESCAPE_DENIED: 禁止编码型路径穿越序列：{trimmed}"
        )));
    }

    let rel_path = if is_absolute_input(stripped) {
        let candidate = strip_verbatim(lexical_normalize_abs(Path::new(
            &stripped.replace('\\', "/"),
        ))?);
        let stripped_rel = target
            .worktree_meta
            .as_ref()
            .and_then(|wt| strip_root_prefix(&candidate, &wt.worktree_root))
            .or_else(|| strip_root_prefix(&candidate, &target.main_repo_root))
            .ok_or_else(|| {
                GuanlanError::BadRequest(format!(
                    "PATH_OUTSIDE_WORKSPACE: 绝对路径不在当前工作区或 Worktree 内：{trimmed}"
                ))
            })?;
        stripped_rel
    } else {
        if stripped.contains(':') {
            return Err(GuanlanError::BadRequest(format!(
                "PATH_ESCAPE_DENIED: 禁止盘符前缀或冒号：{trimmed}"
            )));
        }
        lexical_normalize_rel(stripped)?
    };

    if rel_path == ".git" || rel_path.starts_with(".git/") {
        return Err(GuanlanError::BadRequest(format!(
            "PATH_ESCAPE_DENIED: 禁止读取或修改 .git 元数据目录：{rel_path}"
        )));
    }

    ensure_no_symlink_escape(&rel_path, target)?;
    guanlan_core::storage::sandbox::validate_mcp_rel_path(&rel_path)
}

/// 将检索接口的 `path_prefix` 在双根上下文中归一化（允许空串表示全库检索）。
pub fn remap_dual_root_dir_prefix(
    input: &str,
    target: &ResolvedWorkspaceTarget,
) -> Result<String, GuanlanError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let stripped = trimmed.strip_prefix("guanlan://").unwrap_or(trimmed).trim();
    if stripped.is_empty() {
        return Ok(String::new());
    }
    let rel = if is_absolute_input(stripped) {
        let candidate = strip_verbatim(lexical_normalize_abs(Path::new(
            &stripped.replace('\\', "/"),
        ))?);
        target
            .worktree_meta
            .as_ref()
            .and_then(|wt| strip_root_prefix(&candidate, &wt.worktree_root))
            .or_else(|| strip_root_prefix(&candidate, &target.main_repo_root))
            .ok_or_else(|| {
                GuanlanError::BadRequest(format!(
                    "PATH_OUTSIDE_WORKSPACE: 目录前缀不在当前工作区或 Worktree 内：{trimmed}"
                ))
            })?
    } else {
        lexical_normalize_rel(stripped)?
    };
    if rel.is_empty() {
        return Ok(String::new());
    }
    if rel == ".git" || rel.starts_with(".git/") {
        return Err(GuanlanError::BadRequest(format!(
            "PATH_ESCAPE_DENIED: 禁止检索 .git 元数据目录：{rel}"
        )));
    }
    ensure_no_symlink_escape(&rel, target)?;
    guanlan_core::storage::sandbox::validate_mcp_dir_prefix(&rel)
}

fn is_absolute_input(raw: &str) -> bool {
    if raw.starts_with('/') || raw.starts_with('\\') {
        return true;
    }
    let bytes = raw.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn resolve_relative_to(base: &Path, raw: &str) -> Result<PathBuf, GuanlanError> {
    let normalized_raw = raw.replace('\\', "/");
    let raw_path = Path::new(&normalized_raw);
    let combined = if raw_path.is_absolute() {
        raw_path.to_path_buf()
    } else {
        base.join(raw_path)
    };
    Ok(strip_verbatim(lexical_normalize_abs(&combined)?))
}

fn lexical_normalize_abs(path: &Path) -> Result<PathBuf, GuanlanError> {
    let raw = path.to_string_lossy().replace('\\', "/");
    let replaced = PathBuf::from(raw);
    let mut out = PathBuf::new();
    let mut depth = 0usize;
    let mut has_root_or_prefix = false;

    for comp in replaced.components() {
        match comp {
            Component::Prefix(p) => {
                out.push(p.as_os_str());
                has_root_or_prefix = true;
            }
            Component::RootDir => {
                out.push(comp.as_os_str());
                has_root_or_prefix = true;
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if depth == 0 {
                    if has_root_or_prefix {
                        return Err(GuanlanError::BadRequest(format!(
                            "PATH_OUTSIDE_WORKSPACE: 路径尝试越出根目录：{}",
                            path.display()
                        )));
                    }
                    out.push("..");
                } else {
                    out.pop();
                    depth -= 1;
                }
            }
            Component::Normal(seg) => {
                out.push(seg);
                depth += 1;
            }
        }
    }
    Ok(out)
}

fn lexical_normalize_rel(raw: &str) -> Result<String, GuanlanError> {
    let normalized = raw.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in normalized.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return Err(GuanlanError::BadRequest(format!(
                        "PATH_TRAVERSAL_DENIED: 相对路径尝试向上穿越父目录：{raw}"
                    )));
                }
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return Err(GuanlanError::BadRequest(
            "PATH_ESCAPE_DENIED: 规范化后相对路径为空".to_owned(),
        ));
    }
    Ok(parts.join("/"))
}

fn strip_root_prefix(candidate: &Path, root: &Path) -> Option<String> {
    let cand_comps: Vec<String> = candidate.components().map(component_key).collect();
    let root_comps: Vec<String> = root.components().map(component_key).collect();
    if root_comps.is_empty() || cand_comps.len() < root_comps.len() {
        return None;
    }
    if cand_comps[..root_comps.len()] != root_comps[..] {
        return None;
    }
    let rel_parts: Vec<String> = candidate
        .components()
        .skip(root_comps.len())
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    Some(rel_parts.join("/"))
}

fn component_key(comp: Component<'_>) -> String {
    let raw = comp.as_os_str().to_string_lossy();
    #[cfg(windows)]
    {
        raw.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        raw.into_owned()
    }
}

fn strip_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

fn ensure_no_symlink_escape(
    rel_path: &str,
    target: &ResolvedWorkspaceTarget,
) -> Result<(), GuanlanError> {
    let mut roots: Vec<&Path> = Vec::new();
    if let Some(wt) = &target.worktree_meta {
        roots.push(wt.worktree_root.as_path());
    }
    roots.push(target.main_repo_root.as_path());

    for root in roots {
        let Ok(canon_root) = std::fs::canonicalize(root) else {
            continue;
        };
        let candidate = root.join(rel_path);
        let probe = if candidate.exists() {
            Some(candidate)
        } else {
            find_deepest_existing_ancestor(&candidate, root)
        };
        if let Some(existing) = probe {
            if let Ok(canon_target) = std::fs::canonicalize(&existing) {
                if !canon_target.starts_with(&canon_root) {
                    return Err(GuanlanError::BadRequest(format!(
                        "PATH_ESCAPE_DENIED: 路径经过符号链接指向工作区外部：{rel_path}"
                    )));
                }
            }
        }
    }
    Ok(())
}

fn find_deepest_existing_ancestor(candidate: &Path, stop_at: &Path) -> Option<PathBuf> {
    let mut cursor = candidate.parent();
    while let Some(dir) = cursor {
        if dir.exists() {
            return Some(dir.to_path_buf());
        }
        if dir == stop_at {
            break;
        }
        cursor = dir.parent();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "guanlan-wt-{}-{}-{tag}",
                std::process::id(),
                crate::runtime::registry::now_epoch_ms_u64()
            ));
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
    fn resolves_main_repo_and_non_git_dir() {
        let tmp = TempDir::new("main_nongit");
        let main_repo = tmp.0.join("repo");
        let sub_dir = main_repo.join("docs").join("specs");
        std::fs::create_dir_all(main_repo.join(".git")).expect("建 .git 目录");
        std::fs::create_dir_all(&sub_dir).expect("建子目录");

        let from_sub = resolve_workspace_target(&sub_dir, false).expect("从子目录解析主仓");
        let from_root = resolve_workspace_target(&main_repo, false).expect("从主仓根解析");
        assert_eq!(from_sub.main_repo_root, from_root.main_repo_root);
        assert_eq!(from_sub.root_key, from_root.root_key);
        assert!(from_sub.worktree_meta.is_none());

        let non_git = tmp.0.join("notes");
        std::fs::create_dir_all(&non_git).expect("建普通目录");
        let resolved_notes = resolve_workspace_target(&non_git, false).expect("解析普通目录");
        assert_eq!(
            resolved_notes.root_key,
            crate::runtime::workspace_root_key(&non_git.to_string_lossy()).unwrap()
        );
        assert!(resolved_notes.worktree_meta.is_none());
    }

    #[test]
    fn resolves_sibling_and_nested_worktree_to_main_root_key() {
        let tmp = TempDir::new("worktree");
        let main_repo = tmp.0.join("项目 研发").join("guanlan-repo");
        let git_common = main_repo.join(".git");
        let wt_admin_sib = git_common.join("worktrees").join("feat-x");
        let wt_admin_nest = git_common.join("worktrees").join("feat-y");
        std::fs::create_dir_all(&wt_admin_sib).expect("建 sibling admin");
        std::fs::create_dir_all(&wt_admin_nest).expect("建 nested admin");
        std::fs::write(git_common.join("HEAD"), "ref: refs/heads/main\n").expect("写主 HEAD");

        std::fs::write(wt_admin_sib.join("commondir"), "../..\n").expect("写 commondir");
        std::fs::write(wt_admin_sib.join("HEAD"), "ref: refs/heads/feat/x\n").expect("写 wt HEAD");
        std::fs::write(wt_admin_nest.join("commondir"), "../..\n").expect("写 nested commondir");
        std::fs::write(wt_admin_nest.join("HEAD"), "abcdef1234567890\n").expect("写 detached HEAD");

        let sibling_wt = tmp
            .0
            .join("项目 研发")
            .join("guanlan-repo.worktrees")
            .join("feat-x");
        std::fs::create_dir_all(&sibling_wt).expect("建平级 worktree");
        std::fs::write(
            sibling_wt.join(".git"),
            format!(
                "gitdir: {}\n",
                wt_admin_sib.to_string_lossy().replace('\\', "/")
            ),
        )
        .expect("写平级 .git 文件");

        let nested_wt = main_repo.join(".worktrees").join("feat-y");
        std::fs::create_dir_all(&nested_wt).expect("建嵌套 worktree");
        std::fs::write(
            nested_wt.join(".git"),
            "gitdir: ../../.git/worktrees/feat-y\n",
        )
        .expect("写嵌套 .git 文件");

        let main_res = resolve_workspace_target(&main_repo, false).expect("主仓");
        let sib_res = resolve_workspace_target(&sibling_wt, false).expect("平级 worktree");
        let nest_res = resolve_workspace_target(&nested_wt, false).expect("嵌套 worktree");

        assert_eq!(sib_res.root_key, main_res.root_key);
        assert_eq!(nest_res.root_key, main_res.root_key);
        assert_eq!(
            sib_res
                .worktree_meta
                .as_ref()
                .and_then(|w| w.branch.as_deref()),
            Some("feat/x")
        );
        assert_eq!(
            nest_res
                .worktree_meta
                .as_ref()
                .and_then(|w| w.branch.as_deref()),
            Some("detached:abcdef1")
        );

        let exact = resolve_workspace_target(&sibling_wt, true).expect("exact_root");
        assert_ne!(exact.root_key, main_res.root_key);
        assert!(exact.worktree_meta.is_none());
    }

    #[test]
    fn submodule_never_penetrates_parent_repo() {
        let tmp = TempDir::new("submodule");
        let parent_repo = tmp.0.join("parent");
        let sub_module_git = parent_repo.join(".git").join("modules").join("sub");
        let sub_work = parent_repo.join("vendor").join("sub");
        std::fs::create_dir_all(&sub_module_git).expect("建 modules/sub");
        std::fs::create_dir_all(&sub_work).expect("建 sub 工作目录");
        std::fs::write(
            parent_repo.join(".git").join("HEAD"),
            "ref: refs/heads/main\n",
        )
        .unwrap();
        std::fs::write(sub_module_git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(sub_work.join(".git"), "gitdir: ../../.git/modules/sub\n")
            .expect("写 submodule .git 文件");

        let parent_res = resolve_workspace_target(&parent_repo, false).expect("父仓");
        let sub_res = resolve_workspace_target(&sub_work, false).expect("子模块");
        assert_ne!(
            sub_res.root_key, parent_res.root_key,
            "Git Submodule 绝不允许穿透合并进父仓库 root_key"
        );
        assert_eq!(sub_res.main_repo_root, sub_work);
        assert!(sub_res.worktree_meta.is_none());
    }

    #[test]
    fn dual_root_remap_normalizes_paths_and_blocks_escapes() {
        let tmp = TempDir::new("remap");
        let main_repo = tmp.0.join("项目 研发").join("main");
        let git_common = main_repo.join(".git");
        let wt_admin = git_common.join("worktrees").join("wt1");
        let wt_dir = tmp.0.join("项目 研发").join("wt1");
        std::fs::create_dir_all(&wt_admin).unwrap();
        std::fs::create_dir_all(wt_dir.join("docs")).unwrap();
        std::fs::create_dir_all(main_repo.join("docs")).unwrap();
        std::fs::write(git_common.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(wt_admin.join("commondir"), "../..\n").unwrap();
        std::fs::write(wt_admin.join("HEAD"), "ref: refs/heads/feat/doc\n").unwrap();
        std::fs::write(
            wt_dir.join(".git"),
            format!(
                "gitdir: {}\n",
                wt_admin.to_string_lossy().replace('\\', "/")
            ),
        )
        .unwrap();
        std::fs::write(wt_dir.join("docs").join("说明.md"), "# 规范\n").unwrap();

        let target = resolve_workspace_target(&wt_dir, false).expect("解析双根");

        let wt_abs = wt_dir.join("docs").join("说明.md");
        assert_eq!(
            remap_dual_root_path(&wt_abs.to_string_lossy(), &target).unwrap(),
            "docs/说明.md"
        );
        let main_abs = main_repo.join("docs").join("说明.md");
        assert_eq!(
            remap_dual_root_path(&main_abs.to_string_lossy(), &target).unwrap(),
            "docs/说明.md"
        );
        assert_eq!(
            remap_dual_root_path("docs/说明.md", &target).unwrap(),
            "docs/说明.md"
        );
        assert_eq!(
            remap_dual_root_path(".env.example", &target).unwrap(),
            ".env.example"
        );

        let err_secret = remap_dual_root_path(".env", &target).expect_err("拦截 .env");
        assert!(err_secret.to_string().contains("SECRET_PATH_DENIED"));

        let err_wt_secret = remap_dual_root_path(&wt_dir.join(".env").to_string_lossy(), &target)
            .expect_err("拦截 worktree .env");
        assert!(err_wt_secret.to_string().contains("SECRET_PATH_DENIED"));

        let err_outside =
            remap_dual_root_path(&tmp.0.join("outside.md").to_string_lossy(), &target)
                .expect_err("拦截外部绝对路径");
        assert!(err_outside.to_string().contains("PATH_OUTSIDE_WORKSPACE"));

        let err_trav =
            remap_dual_root_path("../outside.md", &target).expect_err("拦截相对路径穿越");
        assert!(err_trav.to_string().contains("PATH_TRAVERSAL_DENIED"));

        let err_git = remap_dual_root_path(".git/config", &target).expect_err("拦截 .git");
        assert!(err_git.to_string().contains("PATH_ESCAPE_DENIED"));
    }
}
