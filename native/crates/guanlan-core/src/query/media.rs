//! 视频媒体只读查询：当前媒体上下文与封面就绪判定。
//!
//! 纪律：这里提供的都是「当前」视图——媒体流端点只服务当前磁盘内容，
//! 绝不冒充历史版本（历史版本视频保持仅元数据的诚实口径）。

use std::path::PathBuf;

use rusqlite::params;

use crate::error::GuanlanError;
use crate::index::file_format::{FileFormat, FormatClass, VIDEO_TOKENS};
use crate::index::writer::{MEDIA_DERIVED_RULE_VERSION, MEDIA_KIND_POSTER};
use crate::storage::{internal_sql, ReadonlyStore, RevisionRow};

/// 流式播放 / 封面所需的文件当前态
pub struct CurrentMediaContext {
    pub file_id: String,
    pub relative_path: String,
    pub format_token: String,
    /// 文件最新版本的内容哈希（封面按它寻址；播放端 ETag 由它加磁盘 mtime 组成）
    pub content_hash: String,
    pub root_path: String,
    pub data_dir: PathBuf,
}

impl CurrentMediaContext {
    /// 是否视频类（播放端点的准入判定；音频后续接入同一通道）
    pub fn is_video(&self) -> bool {
        FileFormat::parse(&self.format_token).is_some_and(|f| f.class() == FormatClass::Video)
    }

    /// 流式响应的 Content-Type（MIME 映射与采集侧同源）
    pub fn mime_type(&self) -> &'static str {
        FileFormat::parse(&self.format_token)
            .map(|f| f.mime_type())
            .unwrap_or("application/octet-stream")
    }
}

/// 按 file_id 解析当前媒体上下文（主键点查 + 最新版本回退，与 file_detail_tx 同一口径）
pub fn current_media_context(
    store: &ReadonlyStore,
    file_id: &str,
) -> Result<CurrentMediaContext, GuanlanError> {
    let ws = store.workspace()?.clone();
    let file = store
        .file_by_id(file_id)?
        .ok_or_else(|| GuanlanError::NotFound(format!("未找到文件 {file_id}")))?;
    let rev: RevisionRow = match file.last_revision_id.as_deref() {
        Some(last_id) => store.revision_by_id(last_id)?.ok_or_else(|| {
            GuanlanError::NotFound(format!("文件 {file_id} 的最新版本行缺失：{last_id}"))
        })?,
        None => {
            let mut stmt = store
                .conn()
                .prepare("SELECT * FROM revisions WHERE file_id = ? ORDER BY seq DESC LIMIT 1")
                .map_err(internal_sql)?;
            stmt.query_row([file_id], crate::storage::revision_row)
                .map_err(|e| match e {
                    rusqlite::Error::QueryReturnedNoRows => {
                        GuanlanError::NotFound(format!("文件 {file_id} 没有任何版本"))
                    }
                    other => internal_sql(other),
                })?
        }
    };
    Ok(CurrentMediaContext {
        file_id: file.file_id,
        relative_path: file.current_path,
        format_token: file.format,
        content_hash: rev.content_hash,
        root_path: ws.root_path,
        data_dir: store.data_dir().to_path_buf(),
    })
}

/// 该内容哈希是否已有就绪封面（旧库缺 media_derived 表时视为无，不报错）
pub fn poster_ready(store: &ReadonlyStore, content_hash: &str) -> bool {
    store
        .conn()
        .query_row(
            "SELECT 1 FROM media_derived
             WHERE content_hash = ? AND kind = ? AND rule_version = ? AND status = 'ready'",
            params![
                content_hash,
                MEDIA_KIND_POSTER,
                MEDIA_DERIVED_RULE_VERSION as i64
            ],
            |_| Ok(()),
        )
        .is_ok()
}

/// 封面工件在磁盘上的路径（非法哈希返回错误，不让进程崩在 UTF-8 边界）
pub fn poster_artifact(store: &ReadonlyStore, content_hash: &str) -> Result<PathBuf, GuanlanError> {
    crate::storage::poster_artifact_path(store.data_dir(), content_hash)
}

/// 媒体端点可服务的格式全集（视频；与派生候选查询同一来源）
pub fn is_media_format(token: &str) -> bool {
    VIDEO_TOKENS.contains(&token)
}
