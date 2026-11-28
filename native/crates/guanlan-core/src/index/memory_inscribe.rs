//! 拍板入宪：把已确认的决策沉淀为项目长期记忆条目（写线程执行体）。
//!
//! 这是**第七条写路径**（见 docs/subsystems/workspace-writes.md）：
//! - 载体定位：工作区里语义上属于「智能体记忆」的 Markdown——根级 AGENTS.md 优先，
//!   其次任意深度的 AGENTS.md，再其次 CLAUDE.md；都没有则**新建根级 AGENTS.md**
//!   并写入确定性模板（零捏造：模板只写标题、生成时间与空小节）；
//! - CAS 乐观锁：磁盘内容哈希必须等于该载体最新版本的 content_hash，不等即返回
//!   冲突并且**不写文件**（与拍板回写同口径，冲突不覆盖）；
//! - 幂等：条目行带 `<!-- guanlan-decision:<decision_id> -->` 隐式锚，已存在即
//!   直接返回 already_present，不重复追加；
//! - 小节定位：`## 架构与工程决策` 存在则追加到该小节末尾，缺失则在文末新建。

use std::path::PathBuf;

use crate::domain::sha256_hex;
use crate::error::GuanlanError;
use crate::index::clock;
use crate::index::writeback::CasConflict;
use crate::index::writer::Writer;
use crate::index::{reconcile_paths, ReconcileOptions};

/// 入宪载荷（HTTP 层解析后传入）
#[derive(Debug, Clone)]
pub struct MemoryInscribeInput {
    pub decision_id: String,
    pub decision: String,
    pub confirmer: String,
    /// YYYY-MM-DD
    pub effective_date: Option<String>,
    /// 决策原文所在相对路径（写进溯源锚）
    pub source_path: Option<String>,
    /// 决策原文起始行（1-based）
    pub source_line: Option<i64>,
}

/// 入宪结果（进 job report.memory）
#[derive(Debug, Clone, Default)]
pub struct MemoryInscribeOutcome {
    pub ok: bool,
    pub path: String,
    pub created_file: bool,
    pub already_present: bool,
    pub cas_conflict: Option<CasConflict>,
    pub new_revision_id: Option<String>,
}

pub const MEMORY_SECTION_TITLE: &str = "## 架构与工程决策";

const MEMORY_TEMPLATE: &str = "# 项目长期记忆\n\n\
> 由观澜生成。这里记录本项目的长期约定与工程决策；观澜只追加「已拍板」条目，\
> 不修改你手写的任何内容。\n\n\
## 架构与工程决策\n";

fn marker_of(decision_id: &str) -> String {
    format!("<!-- guanlan-decision:{decision_id} -->")
}

fn entry_line(input: &MemoryInscribeInput) -> String {
    let date = input
        .effective_date
        .clone()
        .unwrap_or_else(|| clock::now_iso()[..10].to_owned());
    let mut line = format!(
        "- {date} · {}（确认人：{}",
        input.decision.trim(),
        input.confirmer.trim()
    );
    if let Some(path) = input.source_path.as_deref().filter(|p| !p.is_empty()) {
        match input.source_line {
            Some(n) if n > 0 => line.push_str(&format!("；来源：{path}#L{n}")),
            _ => line.push_str(&format!("；来源：{path}")),
        }
    }
    line.push_str(&format!("） {}", marker_of(&input.decision_id)));
    line
}

fn append_entry(content: &str, entry: &str) -> String {
    let mut lines: Vec<String> = content.lines().map(|l| l.to_owned()).collect();
    let section_idx = lines.iter().position(|l| l.trim() == MEMORY_SECTION_TITLE);
    match section_idx {
        Some(start) => {
            let mut insert_at = lines.len();
            for (idx, line) in lines.iter().enumerate().skip(start + 1) {
                if line.starts_with("## ") {
                    insert_at = idx;
                    break;
                }
            }
            while insert_at > start + 1 && lines[insert_at - 1].trim().is_empty() {
                insert_at -= 1;
            }
            lines.insert(insert_at, entry.to_owned());
        }
        None => {
            if !lines.last().map(|l| l.trim().is_empty()).unwrap_or(true) {
                lines.push(String::new());
            }
            lines.push(MEMORY_SECTION_TITLE.to_owned());
            lines.push(entry.to_owned());
        }
    }
    let mut out = lines.join("\n");
    if content.ends_with('\n') {
        out.push('\n');
    }
    out
}

fn carrier_candidates(writer: &Writer) -> Result<Vec<(String, String)>, GuanlanError> {
    let workspace_id = writer.workspace()?.workspace_id;
    let files = writer.list_files(&workspace_id, false)?;
    let mut root_agents: Option<(String, String)> = None;
    let mut any_agents: Option<(String, String)> = None;
    let mut any_claude: Option<(String, String)> = None;
    for row in files {
        let path = row.current_path.replace('\\', "/");
        let base = path.rsplit('/').next().unwrap_or("");
        let is_root = !path.contains('/');
        if base.eq_ignore_ascii_case("AGENTS.md") {
            if is_root && root_agents.is_none() {
                root_agents = Some((row.file_id.clone(), row.current_path.clone()));
            } else if any_agents.is_none() {
                any_agents = Some((row.file_id.clone(), row.current_path.clone()));
            }
        } else if base.eq_ignore_ascii_case("CLAUDE.md") && any_claude.is_none() {
            any_claude = Some((row.file_id.clone(), row.current_path.clone()));
        }
    }
    Ok([root_agents, any_agents, any_claude]
        .into_iter()
        .flatten()
        .collect())
}

fn write_atomic(target: &std::path::Path, content: &[u8]) -> Result<(), GuanlanError> {
    let tmp = target.with_extension(format!(
        "md.guanlan-tmp-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::write(&tmp, content)
        .map_err(|e| GuanlanError::Internal(format!("写入临时文件失败：{e}")))?;
    std::fs::rename(&tmp, target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        GuanlanError::Internal(format!("替换工作区文件失败：{e}"))
    })
}

/// 拍板入宪执行体（写线程调用；事务边界与拍板回写同口径）。
pub fn apply_memory_inscription(
    writer: &mut Writer,
    input: &MemoryInscribeInput,
) -> Result<MemoryInscribeOutcome, GuanlanError> {
    if input.decision.trim().is_empty() || input.confirmer.trim().is_empty() {
        return Err(GuanlanError::BadRequest(
            "入宪需要 decision 与 confirmer".to_owned(),
        ));
    }
    let workspace = writer.workspace()?;
    let root = PathBuf::from(&workspace.root_path);
    let entry = entry_line(input);
    let marker = marker_of(&input.decision_id);

    let carrier = carrier_candidates(writer)?.into_iter().next();
    if let Some((file_id, rel_path)) = carrier {
        let disk_path = crate::storage::sandbox::resolve_workspace_file_in_jail(
            &workspace.root_path,
            &rel_path,
        )?;
        let disk = std::fs::read(&disk_path).map_err(|e| {
            GuanlanError::Internal(format!("读取记忆载体失败 {}：{e}", disk_path.display()))
        })?;
        let disk_content = String::from_utf8_lossy(&disk).into_owned();
        if disk_content.contains(&marker) {
            return Ok(MemoryInscribeOutcome {
                ok: true,
                path: rel_path,
                already_present: true,
                ..Default::default()
            });
        }
        let disk_hash = sha256_hex(&disk);
        let latest = writer.latest_revision(&file_id)?;
        if let Some(latest) = latest {
            if latest.content_hash != disk_hash {
                return Ok(MemoryInscribeOutcome {
                    ok: false,
                    path: rel_path,
                    cas_conflict: Some(CasConflict {
                        expected_content_hash: latest.content_hash,
                        disk_content_hash: disk_hash,
                    }),
                    ..Default::default()
                });
            }
        }
        let next = append_entry(&disk_content, &entry);
        let next_hash = sha256_hex(next.as_bytes());
        write_atomic(&disk_path, next.as_bytes())?;
        let options = ReconcileOptions {
            observed_at: Some(clock::now_iso()),
            ..ReconcileOptions::default()
        };
        reconcile_paths(writer, &options, std::slice::from_ref(&rel_path))?;
        let new_revision_id = writer
            .latest_revision(&file_id)?
            .filter(|row| row.content_hash == next_hash)
            .map(|row| row.revision_id);
        return Ok(MemoryInscribeOutcome {
            ok: true,
            path: rel_path,
            new_revision_id,
            ..Default::default()
        });
    }

    let rel_path = "AGENTS.md".to_owned();
    let target = root.join("AGENTS.md");
    if target.exists() {
        return Ok(MemoryInscribeOutcome {
            ok: false,
            path: rel_path,
            cas_conflict: Some(CasConflict {
                expected_content_hash: String::new(),
                disk_content_hash: sha256_hex(&std::fs::read(&target).unwrap_or_default()),
            }),
            ..Default::default()
        });
    }
    let content = format!("{MEMORY_TEMPLATE}{entry}\n");
    write_atomic(&target, content.as_bytes())?;
    let options = ReconcileOptions {
        observed_at: Some(clock::now_iso()),
        ..ReconcileOptions::default()
    };
    reconcile_paths(writer, &options, std::slice::from_ref(&rel_path))?;
    Ok(MemoryInscribeOutcome {
        ok: true,
        path: rel_path,
        created_file: true,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_entry_goes_into_existing_section_before_next_heading() {
        let content = "# 记忆\n\n## 架构与工程决策\n\n- 旧条目\n\n## 其他\n\n正文\n";
        let out = append_entry(content, "- 新条目");
        let lines: Vec<&str> = out.lines().collect();
        let new_idx = lines.iter().position(|l| *l == "- 新条目").expect("新条目");
        let other_idx = lines
            .iter()
            .position(|l| *l == "## 其他")
            .expect("其他小节");
        let old_idx = lines.iter().position(|l| *l == "- 旧条目").expect("旧条目");
        assert!(old_idx < new_idx && new_idx < other_idx, "{out}");
    }

    #[test]
    fn append_entry_creates_section_when_missing() {
        let out = append_entry("# 记忆\n\n正文\n", "- 新条目");
        assert!(out.contains(MEMORY_SECTION_TITLE), "{out}");
        assert!(out.ends_with("- 新条目\n"), "{out}");
    }

    #[test]
    fn marker_and_entry_are_deterministic() {
        let input = MemoryInscribeInput {
            decision_id: "dec_1".to_owned(),
            decision: "采用两阶段状态锁".to_owned(),
            confirmer: "架构组".to_owned(),
            effective_date: Some("2026-11-28".to_owned()),
            source_path: Some("docs/决策.md".to_owned()),
            source_line: Some(12),
        };
        let line = entry_line(&input);
        assert_eq!(
            line,
            "- 2026-11-28 · 采用两阶段状态锁（确认人：架构组；来源：docs/决策.md#L12） <!-- guanlan-decision:dec_1 -->"
        );
        assert!(line.contains(&marker_of("dec_1")));
    }
}
