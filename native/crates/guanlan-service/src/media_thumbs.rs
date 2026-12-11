//! 视频封面派生管线：写线程空闲窗口逐个视频抽帧（L4A 空闲排空同款）。
//!
//! - 每个视频一个短命 ffmpeg 子进程：堆碎片随进程退出归还系统，解析崩溃不波及写线程；
//! - 输入端关键帧跳读：`-ss` 放在 `-i` 之前只解 1 帧，80GB 原盘与 2MB 短片同为毫秒级出图；
//! - 硬上限：单文件超时（默认 15s，`GUANLAN_MEDIA_FFMPEG_TIMEOUT_MS` 可调，1–120s）、
//!   输出文件 ≤512 KiB——超出按失败清理，不把不可信输出当工件；
//! - ffmpeg 定位：`GUANLAN_FFMPEG_PATH` → 程序同目录 → PATH；缺失时整条管线静默停用
//!   （不写 failed 行，装好 ffmpeg 后下一轮扫描自然开始生成）；
//! - 失败是终态（`status='failed'`）：损坏/超时的视频不会在每个空闲窗口反复重试；
//!   内容变化产生新 content_hash 时自然重生成。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use guanlan_core::index::writer::Writer;
use guanlan_core::index::writer::{
    MediaDerivedRow, MediaPosterCandidate, MEDIA_DERIVED_RULE_VERSION, MEDIA_KIND_POSTER,
};
use guanlan_core::storage::poster_artifact_path;

use crate::index_jobs::SseNotice;

const FFMPEG_TIMEOUT_MS: u64 = 15_000;
const MAX_POSTER_BYTES: u64 = 512 * 1024;
const POSTER_SCALE_FILTER: &str = "scale=w=480:h=360:force_original_aspect_ratio=decrease";

fn ffmpeg_timeout() -> Duration {
    let from_env = std::env::var("GUANLAN_MEDIA_FFMPEG_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|ms| (1_000..=120_000).contains(ms));
    Duration::from_millis(from_env.unwrap_or(FFMPEG_TIMEOUT_MS))
}

/// ffmpeg 可执行文件定位（进程内只解析一次；`GUANLAN_FFMPEG_PATH` 优先）。
pub fn resolve_ffmpeg() -> Option<PathBuf> {
    static RESOLVED: OnceLock<Option<PathBuf>> = OnceLock::new();
    RESOLVED
        .get_or_init(|| {
            if let Ok(explicit) = std::env::var("GUANLAN_FFMPEG_PATH") {
                let candidate = PathBuf::from(explicit);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
            if let Ok(exe) = std::env::current_exe() {
                if let Some(dir) = exe.parent() {
                    let candidate = dir.join("ffmpeg.exe");
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
            let via_path = Command::new("ffmpeg")
                .arg("-version")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags_no_window()
                .output()
                .ok()
                .filter(|out| out.status.success())
                .map(|_| PathBuf::from("ffmpeg"));
            via_path
        })
        .clone()
}

fn resolve_ffprobe(ffmpeg: &Path) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("GUANLAN_FFPROBE_PATH") {
        let candidate = PathBuf::from(explicit);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let sibling = ffmpeg.with_file_name("ffprobe.exe");
    if sibling.is_file() {
        return Some(sibling);
    }
    if ffmpeg.file_name().and_then(|n| n.to_str()) == Some("ffmpeg") {
        return Some(PathBuf::from("ffprobe"));
    }
    None
}

trait NoWindowCommand {
    fn creation_flags_no_window(&mut self) -> &mut Command;
}

impl NoWindowCommand for Command {
    #[cfg(windows)]
    fn creation_flags_no_window(&mut self) -> &mut Command {
        use std::os::windows::process::CommandExt;
        self.creation_flags(0x0800_0000)
    }

    #[cfg(not(windows))]
    fn creation_flags_no_window(&mut self) -> &mut Command {
        self
    }
}

struct ChildOutcome {
    exit_ok: bool,
    timed_out: bool,
    shutdown: bool,
    stderr: String,
}

fn run_with_deadline(
    mut cmd: Command,
    timeout: Duration,
    shutting_down: &AtomicBool,
) -> Result<ChildOutcome, String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags_no_window();
    let mut child = cmd
        .spawn()
        .map_err(|err| format!("拉起子进程失败：{err}"))?;

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if shutting_down.load(Ordering::Acquire) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok(ChildOutcome {
                        exit_ok: false,
                        timed_out: false,
                        shutdown: true,
                        stderr: String::new(),
                    });
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok(ChildOutcome {
                        exit_ok: false,
                        timed_out: true,
                        shutdown: false,
                        stderr: String::new(),
                    });
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(err) => return Err(format!("等待子进程状态失败：{err}")),
        }
    };
    let stderr_raw = read_capped(child.stderr.take(), 8 * 1024);
    let exit_ok = status.is_some_and(|st| st.success());
    Ok(ChildOutcome {
        exit_ok,
        timed_out: false,
        shutdown: false,
        stderr: String::from_utf8_lossy(&stderr_raw).trim().to_owned(),
    })
}

fn read_capped<R: std::io::Read>(reader: Option<R>, cap: usize) -> Vec<u8> {
    let Some(mut reader) = reader else {
        return Vec::new();
    };
    let mut buf = Vec::with_capacity(cap.min(4096));
    let mut chunk = [0u8; 4096];
    while buf.len() < cap {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n.min(cap - buf.len())]);
            }
        }
    }
    buf
}

/// 封面生成结果
pub struct PosterOutcome {
    pub duration_ms: u64,
}

fn probe_duration_ms(ffprobe: &Path, source: &Path, timeout: Duration) -> Option<u64> {
    let mut cmd = Command::new(ffprobe);
    cmd.arg("-v")
        .arg("error")
        .arg("-show_entries")
        .arg("format=duration")
        .arg("-of")
        .arg("default=noprint_wrappers=1:nokey=1")
        .arg(source);
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags_no_window()
        .spawn()
        .ok()?;
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => return None,
        }
    };
    if !status.success() {
        return None;
    }
    let out = child.stdout.take()?;
    let mut buf = Vec::new();
    use std::io::Read;
    out.take(256).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf).trim().to_owned();
    let secs: f64 = text.parse().ok()?;
    if !secs.is_finite() || secs < 0.0 {
        return None;
    }
    Some((secs * 1000.0) as u64)
}

fn generate_poster(
    ffmpeg: &Path,
    ffprobe: Option<&Path>,
    source: &Path,
    out_path: &Path,
    shutting_down: &AtomicBool,
) -> Result<PosterOutcome, String> {
    let timeout = ffmpeg_timeout();
    let duration_ms = ffprobe.and_then(|p| probe_duration_ms(p, source, timeout));
    let seek_secs = match duration_ms {
        Some(ms) if ms >= 2_000 => (ms as f64 * 0.25 / 1000.0).to_string(),
        _ => "0".to_owned(),
    };

    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-ss")
        .arg(&seek_secs)
        .arg("-i")
        .arg(source)
        .arg("-frames:v")
        .arg("1")
        .arg("-vf")
        .arg(POSTER_SCALE_FILTER)
        .arg("-c:v")
        .arg("libwebp")
        .arg("-q:v")
        .arg("70")
        .arg("-y")
        .arg(out_path);
    let outcome = run_with_deadline(cmd, timeout, shutting_down)?;
    if outcome.shutdown {
        return Err("服务停机，抽帧中止".to_owned());
    }
    if outcome.timed_out {
        let _ = std::fs::remove_file(out_path);
        return Err(format!(
            "抽帧超过 {}s 硬超时，已中止",
            FFMPEG_TIMEOUT_MS / 1000
        ));
    }
    if !outcome.exit_ok {
        let _ = std::fs::remove_file(out_path);
        let reason = outcome.stderr;
        let reason = if reason.is_empty() {
            "ffmpeg 非零退出且无错误输出".to_owned()
        } else {
            let shown: String = reason.chars().take(200).collect();
            shown
        };
        return Err(reason);
    }
    let Ok(meta) = std::fs::metadata(out_path) else {
        return Err("ffmpeg 报告成功但输出文件不存在".to_owned());
    };
    if meta.len() == 0 {
        let _ = std::fs::remove_file(out_path);
        return Err("ffmpeg 输出为空（可能是不含视频流的文件）".to_owned());
    }
    if meta.len() > MAX_POSTER_BYTES {
        let _ = std::fs::remove_file(out_path);
        return Err(format!(
            "输出 {} 字节超过 {} 字节上限，已按不可信输出清理",
            meta.len(),
            MAX_POSTER_BYTES
        ));
    }
    Ok(PosterOutcome {
        duration_ms: duration_ms.unwrap_or(0),
    })
}

/// 当前工作区是否还有待生成封面的视频（ffmpeg 未就位时恒 false：整条管线停用）。
pub fn has_pending_media(writer: &mut Writer) -> bool {
    if resolve_ffmpeg().is_none() {
        return false;
    }
    let Ok(ws) = writer.workspace() else {
        return false;
    };
    writer
        .list_media_poster_candidates(&ws.workspace_id, MEDIA_DERIVED_RULE_VERSION, 1)
        .map(|rows| !rows.is_empty())
        .unwrap_or(false)
}

fn generate_one_candidate(
    writer: &mut Writer,
    root_path: &Path,
    candidate: &MediaPosterCandidate,
    shutting_down: &AtomicBool,
) -> Result<MediaDerivedRow, String> {
    let rel = Path::new(&candidate.relative_path);
    if rel
        .components()
        .any(|c| c == std::path::Component::ParentDir)
    {
        return Err("相对路径含 ..，拒绝读取".to_owned());
    }
    let source = root_path.join(rel);
    let Ok(out_path) = poster_artifact_path(writer.data_dir(), &candidate.content_hash) else {
        return Err("content_hash 形态非法，无法定位工件路径".to_owned());
    };
    let Some(ffmpeg) = resolve_ffmpeg() else {
        return Err("ffmpeg 未就位".to_owned());
    };
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|err| format!("创建封面目录 {} 失败：{err}", parent.display()))?;
    }
    let ffprobe = resolve_ffprobe(&ffmpeg);
    let generated = generate_poster(
        &ffmpeg,
        ffprobe.as_deref(),
        &source,
        &out_path,
        shutting_down,
    );
    let now = guanlan_core::index::clock::now_iso();
    let row = match generated {
        Ok(poster) => MediaDerivedRow {
            content_hash: candidate.content_hash.clone(),
            kind: MEDIA_KIND_POSTER.to_owned(),
            file_rel_path: candidate.relative_path.clone(),
            width: 0,
            height: 0,
            duration_ms: poster.duration_ms,
            rule_version: MEDIA_DERIVED_RULE_VERSION,
            status: "ready".to_owned(),
            error_reason: None,
            updated_at: now,
        },
        Err(reason) => MediaDerivedRow {
            content_hash: candidate.content_hash.clone(),
            kind: MEDIA_KIND_POSTER.to_owned(),
            file_rel_path: candidate.relative_path.clone(),
            width: 0,
            height: 0,
            duration_ms: 0,
            rule_version: MEDIA_DERIVED_RULE_VERSION,
            status: "failed".to_owned(),
            error_reason: Some(reason),
            updated_at: now,
        },
    };
    writer
        .upsert_media_derived(
            &row.content_hash,
            &row.kind,
            &row.file_rel_path,
            row.width,
            row.height,
            row.duration_ms,
            row.rule_version,
            &row.status,
            row.error_reason.as_deref(),
            &row.updated_at,
        )
        .map_err(|err| format!("落封面索引行失败：{err}"))?;
    Ok(row)
}

/// 写线程空闲窗口的一次抽帧步：取 1 个候选生成封面并发 SSE 通知。
/// 返回处理后是否仍有待生成候选（false → 调用方退出空闲排空）。
pub fn drain_media_idle_step(
    writer: &mut Writer,
    notices: &Option<std::sync::mpsc::Sender<SseNotice>>,
    shutting_down: &AtomicBool,
) -> bool {
    let Ok(ws) = writer.workspace() else {
        return false;
    };
    let candidates = writer
        .list_media_poster_candidates(&ws.workspace_id, MEDIA_DERIVED_RULE_VERSION, 1)
        .unwrap_or_default();
    let Some(candidate) = candidates.into_iter().next() else {
        return false;
    };
    let _ = generate_one_candidate(writer, Path::new(&ws.root_path), &candidate, shutting_down);
    if let Some(sender) = notices {
        let _ = sender.send(SseNotice {
            index_generation: None,
            new_events: 0,
            new_revisions: 0,
            at: guanlan_core::index::clock::now_iso(),
            kinds: vec!["media".to_owned()],
            event_name: Some("media.updated".to_owned()),
            dispatch: None,
        });
    }
    writer
        .list_media_poster_candidates(&ws.workspace_id, MEDIA_DERIVED_RULE_VERSION, 1)
        .map(|rows| !rows.is_empty())
        .unwrap_or(false)
}

/// 批量步（`media_thumbnails` 任务的执行体）：一次处理至多 `limit` 个候选。
/// 返回 (生成数, 失败数)。
pub fn generate_media_batch(
    writer: &mut Writer,
    shutting_down: &AtomicBool,
    limit: usize,
) -> Result<(usize, usize), String> {
    if resolve_ffmpeg().is_none() {
        return Err("ffmpeg 未就位，跳过封面生成（可用 GUANLAN_FFMPEG_PATH 指定路径）".to_owned());
    }
    let Ok(ws) = writer.workspace() else {
        return Err("当前无活动工作区".to_owned());
    };
    let candidates = writer
        .list_media_poster_candidates(&ws.workspace_id, MEDIA_DERIVED_RULE_VERSION, limit.max(1))
        .map_err(|err| format!("取封面候选失败：{err}"))?;
    let mut generated = 0usize;
    let mut failed = 0usize;
    for candidate in &candidates {
        if shutting_down.load(Ordering::Acquire) {
            break;
        }
        match generate_one_candidate(writer, Path::new(&ws.root_path), candidate, shutting_down) {
            Ok(row) if row.status == "ready" => generated += 1,
            _ => failed += 1,
        }
    }
    Ok((generated, failed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poster_path_rejects_malformed_hash() {
        let dir = std::env::temp_dir().join("guanlan-media-thumb-tests");
        let err = poster_artifact_path(&dir, "短哈希");
        assert!(err.is_err(), "非法哈希必须拒绝而非 panic");
        let ok = poster_artifact_path(
            &dir,
            "6e4395e88ff1a0b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a",
        )
        .expect("合法哈希应成功");
        let text = ok.to_string_lossy().replace('\\', "/");
        assert!(text.contains("thumbnails/6e/"));
        assert!(text.ends_with(".webp"));
    }

    #[test]
    fn relative_path_parent_dir_is_rejected() {
        let components = Path::new("../escape.mp4")
            .components()
            .any(|c| c == std::path::Component::ParentDir);
        assert!(
            components,
            ".. 分量必须能被识别（generate_one_candidate 的前置检查依据）"
        );
    }
}
