//! MA-09 散落新建文件确定性检测、`file_ops::move_file` 身份连续性与冲突拦截、回收站二次确认测试。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use guanlan_core::domain::candidate_weaver::{detect_stray_artifacts, StrayCandidateInput};
use guanlan_core::error::GuanlanError;
use guanlan_core::index::file_ops::{
    move_file, trash_file_with, MoveFileInput, TrashDriver, TrashFileInput,
};
use guanlan_core::index::{reconcile, ReconcileOptions, Writer};
use guanlan_core::query;
use guanlan_core::storage::ReadonlyStore;

static SEQ: AtomicU64 = AtomicU64::new(0);

struct TempDirEnv {
    root: PathBuf,
    prev_data_dir: Option<std::ffi::OsString>,
}

impl TempDirEnv {
    fn new(tag: &str) -> Self {
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!(
            "guanlan-ma09-{tag}-{}-{seq}-{nanos}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let ws = root.join("ws");
        let data_dir = root.join("data");
        std::fs::create_dir_all(&ws).expect("mkdir ws");
        std::fs::create_dir_all(&data_dir).expect("mkdir data");
        let prev_data_dir = std::env::var_os("GUANLAN_DATA_DIR");
        std::env::set_var("GUANLAN_DATA_DIR", &data_dir);
        Self {
            root,
            prev_data_dir,
        }
    }

    fn ws_dir(&self) -> PathBuf {
        self.root.join("ws")
    }
}

impl Drop for TempDirEnv {
    fn drop(&mut self) {
        if let Some(prev) = &self.prev_data_dir {
            std::env::set_var("GUANLAN_DATA_DIR", prev);
        } else {
            std::env::remove_var("GUANLAN_DATA_DIR");
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

struct MockTrashDriver {
    bin_dir: PathBuf,
}

impl TrashDriver for MockTrashDriver {
    fn move_to_trash(&self, abs_path: &Path) -> Result<&'static str, GuanlanError> {
        std::fs::create_dir_all(&self.bin_dir)
            .map_err(|e| GuanlanError::Internal(format!("创建模拟回收站失败：{e}")))?;
        let name = abs_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("trashed");
        let dest = self.bin_dir.join(name);
        std::fs::rename(abs_path, &dest)
            .map_err(|e| GuanlanError::Internal(format!("移入模拟回收站失败：{e}")))?;
        Ok("mock_trash")
    }
}

#[test]
fn detect_stray_artifacts_flags_root_docs_and_temp_files_while_respecting_whitelist() {
    let inputs = vec![
        StrayCandidateInput {
            rel_path: "PLAN_V2.md".to_owned(),
            change_kind: "added".to_owned(),
            in_main_worktree: true,
        },
        StrayCandidateInput {
            rel_path: "DEBUG_REPORT.md".to_owned(),
            change_kind: "added".to_owned(),
            in_main_worktree: true,
        },
        StrayCandidateInput {
            rel_path: "src/temp_check.mjs".to_owned(),
            change_kind: "added".to_owned(),
            in_main_worktree: true,
        },
        StrayCandidateInput {
            rel_path: "README.md".to_owned(),
            change_kind: "added".to_owned(),
            in_main_worktree: true,
        },
        StrayCandidateInput {
            rel_path: "AGENTS.md".to_owned(),
            change_kind: "added".to_owned(),
            in_main_worktree: true,
        },
        StrayCandidateInput {
            rel_path: "unmerged_draft.md".to_owned(),
            change_kind: "added".to_owned(),
            in_main_worktree: false,
        },
    ];
    let existing = vec![
        "docs/specs/arch.md".to_owned(),
        "docs/specs/api.md".to_owned(),
    ];
    let rules = vec!["设计文档放在 docs/specs 目录".to_owned()];

    let suggestions = detect_stray_artifacts(&inputs, &existing, &rules);
    assert_eq!(suggestions.len(), 3);
    assert_eq!(suggestions[0].rel_path, "PLAN_V2.md");
    assert_eq!(suggestions[0].recommended_action, "move");
    assert_eq!(
        suggestions[0].recommended_dir.as_deref(),
        Some("docs/specs")
    );

    assert_eq!(suggestions[1].rel_path, "DEBUG_REPORT.md");
    assert_eq!(suggestions[1].recommended_action, "trash");

    assert_eq!(suggestions[2].rel_path, "src/temp_check.mjs");
    assert_eq!(suggestions[2].recommended_action, "trash");
}

#[test]
fn move_file_preserves_file_id_and_revisions_and_rejects_conflict() {
    let env = TempDirEnv::new("move");
    let ws = env.ws_dir();
    let ws_str = ws.to_string_lossy().into_owned();

    std::fs::create_dir_all(ws.join("docs/specs")).expect("mkdir docs/specs");
    std::fs::write(ws.join("PLAN_V2.md"), "# Plan V1\n内容一。\n").expect("write v1");
    std::fs::write(ws.join("docs/specs/CONFLICT.md"), "# 已有文档\n保留。\n")
        .expect("write conflict");

    {
        let mut writer = Writer::open(&ws_str).expect("open writer");
        reconcile(&mut writer, &ReconcileOptions::default()).expect("reconcile v1");
    }
    std::fs::write(ws.join("PLAN_V2.md"), "# Plan V2\n内容二。\n").expect("write v2");
    {
        let mut writer = Writer::open(&ws_str).expect("open writer");
        reconcile(&mut writer, &ReconcileOptions::default()).expect("reconcile v2");
    }

    let writer_check = Writer::open(&ws_str).expect("open writer before");
    let ws_id = writer_check.workspace().expect("ws row").workspace_id;
    let files_before = writer_check
        .list_files(&ws_id, false)
        .expect("list files before");
    let plan_before = files_before
        .iter()
        .find(|f| f.current_path == "PLAN_V2.md")
        .expect("plan file");
    let original_file_id = plan_before.file_id.clone();
    drop(writer_check);

    let store_before = ReadonlyStore::open_for_root(&ws_str).expect("open readonly before");
    let history_before = query::file_revisions(
        &store_before,
        &original_file_id,
        &query::FileRevisionsQuery::default(),
    )
    .expect("revisions before");
    assert_eq!(history_before.revisions.len(), 2);
    drop(store_before);

    let mut writer = Writer::open(&ws_str).expect("open writer move");
    let moved = move_file(
        &mut writer,
        &MoveFileInput {
            file_id: original_file_id.clone(),
            target_dir: "docs/archive/sub".to_owned(),
            new_name: None,
        },
    )
    .expect("move_file should succeed");
    assert_eq!(moved.file_id, original_file_id);
    assert_eq!(
        moved.new_path.as_deref(),
        Some("docs/archive/sub/PLAN_V2.md")
    );

    let conflict_err = move_file(
        &mut writer,
        &MoveFileInput {
            file_id: original_file_id.clone(),
            target_dir: "docs/specs".to_owned(),
            new_name: Some("CONFLICT.md".to_owned()),
        },
    )
    .expect_err("冲突目标必须拒绝覆盖");
    assert!(
        conflict_err.to_string().contains("TARGET_ALREADY_EXISTS"),
        "冲突报错须携带 TARGET_ALREADY_EXISTS，实得：{conflict_err}"
    );
    drop(writer);

    let store_after = ReadonlyStore::open_for_root(&ws_str).expect("open readonly after");
    let history_after = query::file_revisions(
        &store_after,
        &original_file_id,
        &query::FileRevisionsQuery::default(),
    )
    .expect("revisions after");
    assert_eq!(
        history_after.revisions.len(),
        2,
        "移动后历史版本链必须 100% 连续"
    );
    let conflict_content =
        std::fs::read_to_string(ws.join("docs/specs/CONFLICT.md")).expect("read conflict");
    assert!(
        conflict_content.contains("保留"),
        "冲突目标内容绝不可被覆盖"
    );

    let mut writer_trash = Writer::open(&ws_str).expect("open writer trash");
    let driver = MockTrashDriver {
        bin_dir: env.root.join("mock_bin"),
    };
    let reject_unconfirmed = trash_file_with(
        &mut writer_trash,
        &TrashFileInput {
            file_id: original_file_id.clone(),
            confirm: false,
        },
        &driver,
    )
    .expect_err("confirm=false 必须拒绝移入回收站");
    assert!(reject_unconfirmed.to_string().contains("confirm=true"));

    let trashed = trash_file_with(
        &mut writer_trash,
        &TrashFileInput {
            file_id: original_file_id,
            confirm: true,
        },
        &driver,
    )
    .expect("confirm=true 应安全移入模拟回收站");
    assert_eq!(trashed.status, "trashed");
    assert!(trashed.trash_recoverable);
    assert!(env.root.join("mock_bin/PLAN_V2.md").is_file());
}
