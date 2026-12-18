//! 派单中心本地 CLI 分发适配器探测与安全派发执行器（MA-07）。
//!
//! 护栏与红线：
//! - 严格使用 `Command::new(program).args(args)` 直调目标可执行体，严禁经由 `sh -c`
//!   或 `cmd /c` 拼接命令行字符串；
//! - `branch_slug` 强制收敛为 ASCII `[a-z0-9/-]`（上限 48 字符），阻断恶意标题注入；
//! - `{{brief_file}}` 仅允许落盘至系统临时目录 `%TEMP%/guanlan-dispatches/<id>.json`，
//!   绝不写入用户工作区。

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use guanlan_core::dto::{DispatchDetailResponse, TransitionDispatchRequest};
use guanlan_core::error::GuanlanError;

const ADAPTER_CACHE_TTL: Duration = Duration::from_secs(60);
const ORCA_STATUS_CACHE_TTL: Duration = Duration::from_secs(20);
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(15);
const WAKE_TIMEOUT: Duration = Duration::from_secs(5);
const OPEN_ORCA_TIMEOUT: Duration = Duration::from_secs(5);
const WAKE_COOLDOWN: Duration = Duration::from_secs(10);
const MAX_CAPTURE_BYTES: usize = 64 * 1024;
const MAX_SLUG_TOTAL_LEN: usize = 48;
const MAX_WORKTREE_NAME_LEN: usize = 40;

type AdapterCacheEntry = (Instant, Vec<DispatchAdapterInfo>);
type OrcaStatusCacheEntry = (Instant, OrcaStatusResponse);

static ADAPTER_CACHE: OnceLock<Mutex<Option<AdapterCacheEntry>>> = OnceLock::new();
static ORCA_STATUS_CACHE: OnceLock<Mutex<Option<OrcaStatusCacheEntry>>> = OnceLock::new();
static WAKE_COOLDOWN_LOCK: OnceLock<Mutex<std::collections::HashMap<String, Instant>>> =
    OnceLock::new();

/// Orca 已安装智能体条目（来自 `orca agent installed --json`）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OrcaInstalledAgent {
    pub id: String,
    pub name: String,
    #[serde(rename = "default")]
    pub is_default: bool,
}

/// `GET /api/v1/orca/status` 响应体。
#[derive(Debug, Clone, Serialize)]
pub struct OrcaStatusResponse {
    pub ok: bool,
    pub cached: bool,
    pub installed: bool,
    pub running: bool,
    pub runtime_ready: bool,
    pub executable: Option<String>,
    pub app_version: Option<String>,
    pub default_agent: Option<String>,
    pub agents: Vec<OrcaInstalledAgent>,
    pub hint: String,
}

/// 单个本地分发展开适配器探测信息（`GET /api/v1/dispatch/adapters` 列表项）。
#[derive(Debug, Clone, Serialize)]
pub struct DispatchAdapterInfo {
    pub id: String,
    pub label: String,
    pub available: bool,
    pub executable: Option<String>,
    pub version: Option<String>,
    pub supports_worktree: bool,
    pub hint: String,
}

/// `GET /api/v1/dispatch/adapters` 响应体。
#[derive(Debug, Clone, Serialize)]
pub struct DispatchAdaptersResponse {
    pub ok: bool,
    pub cached: bool,
    pub adapters: Vec<DispatchAdapterInfo>,
}

/// `POST /api/v1/dispatches/{dispatch_id}/launch` 请求体。
#[derive(Debug, Clone, Deserialize)]
pub struct LaunchDispatchRequest {
    pub adapter: String,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub custom_command: Option<Vec<String>>,
    #[serde(default)]
    pub prompt_override: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
}

/// 自定义命令行模板占位符展开变量。
#[derive(Debug, Clone)]
pub struct LaunchTemplateVars {
    pub dispatch_id: String,
    pub root: String,
    pub branch_slug: String,
    pub brief_file: String,
}

/// 探测本机可用的分发展开 CLI 适配器（结果缓存 60 秒，`force_refresh=true` 强制重新探测）。
pub fn probe_adapters(force_refresh: bool) -> DispatchAdaptersResponse {
    let lock = ADAPTER_CACHE.get_or_init(|| Mutex::new(None));
    if !force_refresh {
        if let Ok(guard) = lock.lock() {
            if let Some((captured_at, ref items)) = *guard {
                if captured_at.elapsed() < ADAPTER_CACHE_TTL {
                    return DispatchAdaptersResponse {
                        ok: true,
                        cached: true,
                        adapters: items.clone(),
                    };
                }
            }
        }
    }

    let specs = [
        (
            "orca",
            "Orca（隔离 Worktree）",
            true,
            "检测到 Orca CLI，可直接创建隔离 Worktree 并拉起会话",
            "未检测到 orca CLI，可复制 3 行短令到任意终端启动",
        ),
        (
            "claude",
            "Claude Code CLI",
            false,
            "检测到 claude CLI，可带任务单短令直达启动",
            "未检测到 claude CLI",
        ),
        (
            "codex",
            "Codex CLI",
            false,
            "检测到 codex CLI，可带任务单短令直达启动",
            "未检测到 codex CLI",
        ),
    ];

    let mut items = Vec::with_capacity(specs.len());
    for (id, label, supports_worktree, ok_hint, miss_hint) in specs {
        let probed = probe_single_cli(id);
        let available = probed.is_some();
        let (executable, version) = match probed {
            Some((exe, ver)) => (Some(exe), ver),
            None => (None, None),
        };
        items.push(DispatchAdapterInfo {
            id: id.to_owned(),
            label: label.to_owned(),
            available,
            executable,
            version,
            supports_worktree,
            hint: if available { ok_hint } else { miss_hint }.to_owned(),
        });
    }

    if let Ok(mut guard) = lock.lock() {
        *guard = Some((Instant::now(), items.clone()));
    }

    DispatchAdaptersResponse {
        ok: true,
        cached: false,
        adapters: items,
    }
}

/// 将任意任务标题收敛为安全的 ASCII Git 分支后缀（严格匹配 `^[a-z0-9/-]+$`，总长 ≤48）。
pub fn sanitize_branch_slug(dispatch_id: &str, title: &str) -> String {
    let id_clean = collapse_ascii_alnum(dispatch_id, true);
    let id_final = if id_clean.is_empty() {
        "disp-001".to_owned()
    } else {
        id_clean
    };

    let title_clean = collapse_ascii_alnum(title, false);
    let prefix = format!("guanlan/{id_final}-");
    let max_tail = MAX_SLUG_TOTAL_LEN.saturating_sub(prefix.len()).max(4);
    let raw_tail = if title_clean.is_empty() {
        "task"
    } else {
        title_clean.as_str()
    };
    let tail: String = raw_tail.chars().take(max_tail).collect();
    let tail_trimmed = tail.trim_end_matches('-');
    let tail_final = if tail_trimmed.is_empty() {
        "task"
    } else {
        tail_trimmed
    };
    let mut combined = format!("{prefix}{tail_final}");
    if combined.len() > MAX_SLUG_TOTAL_LEN {
        combined.truncate(MAX_SLUG_TOTAL_LEN);
    }
    combined.trim_end_matches('-').to_owned()
}

/// 将任意任务标题收敛为安全的 ASCII Worktree 名称（严格匹配 `^[a-z0-9-]+$`，总长 ≤40）。
pub fn sanitize_worktree_name(dispatch_id: &str, title: &str) -> String {
    let id_clean = collapse_ascii_alnum(dispatch_id, true);
    let id_final = if id_clean.is_empty() {
        "disp-001".to_owned()
    } else {
        id_clean
    };
    let title_clean = collapse_ascii_alnum(title, false);
    let prefix = format!("{id_final}-");
    let max_tail = MAX_WORKTREE_NAME_LEN.saturating_sub(prefix.len()).max(4);
    let raw_tail = if title_clean.is_empty() {
        "task"
    } else {
        title_clean.as_str()
    };
    let tail: String = raw_tail.chars().take(max_tail).collect();
    let tail_trimmed = tail.trim_end_matches('-');
    let tail_final = if tail_trimmed.is_empty() {
        "task"
    } else {
        tail_trimmed
    };
    let mut combined = format!("{prefix}{tail_final}");
    if combined.len() > MAX_WORKTREE_NAME_LEN {
        combined.truncate(MAX_WORKTREE_NAME_LEN);
    }
    combined.trim_end_matches('-').to_owned()
}

fn collapse_ascii_alnum(input: &str, keep_hyphen: bool) -> String {
    let mut out = String::new();
    let mut prev_dash = true;
    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if ((keep_hyphen && ch == '-') || !prev_dash) && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').to_owned()
}

/// 展开自定义派发模板并校验禁止调用壳解释器，返回直达 `(program, args)`。
pub fn expand_launch_args(
    template: &[String],
    vars: &LaunchTemplateVars,
) -> Result<(String, Vec<String>), GuanlanError> {
    if template.is_empty() {
        return Err(GuanlanError::BadRequest(
            "自定义派发命令模板不能为空".to_owned(),
        ));
    }
    let raw_program = template[0].trim();
    if raw_program.is_empty() || raw_program.contains('\0') {
        return Err(GuanlanError::BadRequest(
            "自定义派发命令首个可执行程序名无效".to_owned(),
        ));
    }
    if is_shell_executable(raw_program) {
        return Err(GuanlanError::BadRequest(format!(
            "SECURITY_SHELL_BLOCKED: 禁止通过壳解释器「{raw_program}」间接执行派发模板，请直接填写目标可执行文件"
        )));
    }

    let mut args = Vec::with_capacity(template.len().saturating_sub(1));
    for token in &template[1..] {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return Err(GuanlanError::BadRequest(
                "自定义派发命令参数不可为空白字符串".to_owned(),
            ));
        }
        let replaced = trimmed
            .replace("{{dispatch_id}}", &vars.dispatch_id)
            .replace("{{root}}", &vars.root)
            .replace("{{branch_slug}}", &vars.branch_slug)
            .replace("{{brief_file}}", &vars.brief_file);
        if replaced.contains('\0') {
            return Err(GuanlanError::BadRequest(
                "展开后的命令行参数包含非法 NUL 字符".to_owned(),
            ));
        }
        args.push(replaced);
    }

    Ok((raw_program.to_owned(), args))
}

fn is_shell_executable(raw: &str) -> bool {
    let base = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(raw)
        .trim()
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "sh" | "bash"
            | "zsh"
            | "dash"
            | "fish"
            | "cmd"
            | "cmd.exe"
            | "powershell"
            | "powershell.exe"
            | "pwsh"
            | "pwsh.exe"
    )
}

/// 将任务单摘要 JSON 写入系统临时目录 `%TEMP%/guanlan-dispatches/<id>.json`（绝不写用户工作区）。
pub fn write_temp_brief_file(dispatch_id: &str, payload: &Value) -> Result<PathBuf, GuanlanError> {
    let clean_id = dispatch_id.trim();
    if clean_id.is_empty()
        || clean_id.contains('/')
        || clean_id.contains('\\')
        || clean_id.contains("..")
        || clean_id.contains('\0')
        || clean_id.chars().any(|c| c.is_control())
    {
        return Err(GuanlanError::BadRequest(format!(
            "任务单号包含非法字符：{dispatch_id}"
        )));
    }

    let dir = std::env::temp_dir().join("guanlan-dispatches");
    std::fs::create_dir_all(&dir)
        .map_err(|e| GuanlanError::Internal(format!("创建临时任务单简报目录失败：{e}")))?;
    let target = dir.join(format!("{clean_id}.json"));
    let serialized = serde_json::to_vec_pretty(payload)
        .map_err(|e| GuanlanError::Internal(format!("序列化任务单简报失败：{e}")))?;
    std::fs::write(&target, serialized)
        .map_err(|e| GuanlanError::Internal(format!("写入临时任务单简报失败：{e}")))?;
    Ok(target)
}

/// 构造三行跨平台任务单派发短令（与前端 `buildDispatchShortCommand` 语义一致）。
pub fn build_short_command(detail: &DispatchDetailResponse) -> String {
    let id = detail.dispatch.dispatch_id.trim();
    let title = if detail.dispatch.title.trim().is_empty() {
        "按任务单推进当前事项"
    } else {
        detail.dispatch.title.trim()
    };
    let rules: Vec<&str> = detail
        .dispatch
        .directory_rules
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .take(2)
        .collect();
    let line1 = format!(
        "请先通过观澜 MCP `get_dispatch_brief(dispatch_id=\"{id}\")`（或 CLI `guanlan agent context --dispatch {id} --json`）读取任务单目标、基准版本与主库现行铁律（含开工前与遇分歧时调用 `get_context_bundle` 对齐最新铁律）。"
    );
    let line2 = if rules.is_empty() {
        format!("任务目标：{title}。")
    } else {
        format!("任务目标：{title}。目录落点规矩：{}。", rules.join("；"))
    };
    let line3 = format!(
        "执行中如遇未决卡点，请调用 `report_dispatch_result(dispatch_id=\"{id}\", status=\"suspended_hitl\")` 暂停等待拍板；完成后通过 `report_dispatch_result(dispatch_id=\"{id}\", status=\"ready_for_review\")` 上报改动路径与摘要。"
    );
    format!("{line1}\n{line2}\n{line3}")
}

/// 按所选适配器构建可执行命令并运行（成功时解析 stdout 元数据并推进至 `in_progress`，失败时保持原状态返回回退短令）。
pub fn prepare_launch_plan(
    detail: &DispatchDetailResponse,
    workspace_root: &str,
    request: &LaunchDispatchRequest,
) -> Result<(String, Vec<String>, String, PathBuf, String), GuanlanError> {
    let branch_slug = sanitize_branch_slug(&detail.dispatch.dispatch_id, &detail.dispatch.title);
    let short_command = request
        .prompt_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| build_short_command(detail));

    let brief_payload = json!({
        "dispatch_id": detail.dispatch.dispatch_id,
        "title": detail.dispatch.title,
        "goal_summary": detail.dispatch.goal_summary,
        "branch_slug": branch_slug,
        "directory_rules": detail.dispatch.directory_rules,
        "constitution_rules": detail.constitution.rules,
        "short_command": short_command,
    });
    let brief_file = write_temp_brief_file(&detail.dispatch.dispatch_id, &brief_payload)?;
    let brief_str = brief_file.to_string_lossy().into_owned();

    let vars = LaunchTemplateVars {
        dispatch_id: detail.dispatch.dispatch_id.clone(),
        root: workspace_root.to_owned(),
        branch_slug: branch_slug.clone(),
        brief_file: brief_str,
    };

    let template: Vec<String> = match request.adapter.trim().to_ascii_lowercase().as_str() {
        "orca" => {
            let worktree_name =
                sanitize_worktree_name(&detail.dispatch.dispatch_id, &detail.dispatch.title);
            let explicit_agent = request
                .agent
                .as_deref()
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && s.chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                })
                .map(str::to_owned);
            let resolved_agent = if explicit_agent.is_some() {
                explicit_agent
            } else if !request.dry_run {
                probe_orca_status(false).default_agent
            } else {
                None
            };
            let mut args = vec![
                "orca".to_owned(),
                "worktree".to_owned(),
                "create".to_owned(),
                "--name".to_owned(),
                worktree_name,
                "--repo".to_owned(),
                format!("path:{workspace_root}"),
                "--branch".to_owned(),
                "{{branch_slug}}".to_owned(),
                "--no-parent".to_owned(),
                "--json".to_owned(),
            ];
            if let Some(agent_id) = resolved_agent {
                args.push("--agent".to_owned());
                args.push(agent_id);
            }
            args.push("--prompt".to_owned());
            args.push(short_command.clone());
            args
        }
        "claude" => vec!["claude".to_owned(), "-p".to_owned(), short_command.clone()],
        "codex" => vec!["codex".to_owned(), short_command.clone()],
        "custom" => request.custom_command.clone().ok_or_else(|| {
            GuanlanError::BadRequest("adapter=custom 必须提供 custom_command 参数数组".to_owned())
        })?,
        other => {
            return Err(GuanlanError::BadRequest(format!(
                "未知派发适配器「{other}」（支持 orca | claude | codex | custom）"
            )));
        }
    };

    let (program, args) = expand_launch_args(&template, &vars)?;
    Ok((program, args, branch_slug, brief_file, short_command))
}

/// 构建 `launch_dispatch` 阻塞子进程执行结果；不抛 Panic，将不可达/失败打包给 HTTP 层温和回退。
pub struct ProcessLaunchOutput {
    pub exit_ok: bool,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
    pub error_message: Option<String>,
    pub parsed_worktree_path: Option<String>,
    pub parsed_branch: Option<String>,
    pub parsed_session_id: Option<String>,
}

/// 以无壳 `Command::new` 同步拉起子进程并实施 10 秒硬超时控制。
pub fn execute_launch_process(program: &str, args: &[String], cwd: &Path) -> ProcessLaunchOutput {
    let resolved = resolve_executable(program).unwrap_or_else(|| PathBuf::from(program));
    let mut cmd = Command::new(&resolved);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return ProcessLaunchOutput {
                exit_ok: false,
                exit_code: None,
                timed_out: false,
                stdout: String::new(),
                stderr: String::new(),
                error_message: Some(format!("拉起「{program}」失败：{err}")),
                parsed_worktree_path: None,
                parsed_branch: None,
                parsed_session_id: None,
            };
        }
    };

    let deadline = Instant::now() + LAUNCH_TIMEOUT;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(err) => {
                return ProcessLaunchOutput {
                    exit_ok: false,
                    exit_code: None,
                    timed_out: false,
                    stdout: String::new(),
                    stderr: String::new(),
                    error_message: Some(format!("等待子进程状态失败：{err}")),
                    parsed_worktree_path: None,
                    parsed_branch: None,
                    parsed_session_id: None,
                };
            }
        }
    };

    let stdout_raw = read_capped(child.stdout.take());
    let stderr_raw = read_capped(child.stderr.take());
    let stdout = String::from_utf8_lossy(&stdout_raw).trim().to_owned();
    let stderr = String::from_utf8_lossy(&stderr_raw).trim().to_owned();

    if timed_out {
        return ProcessLaunchOutput {
            exit_ok: false,
            exit_code: None,
            timed_out: true,
            stdout,
            stderr,
            error_message: Some(format!(
                "派发器「{program}」执行超过 {} 秒超时（原任务单已保留为 issued，请复制 3 行短令手动启动）",
                LAUNCH_TIMEOUT.as_secs()
            )),
            parsed_worktree_path: None,
            parsed_branch: None,
            parsed_session_id: None,
        };
    }

    let exit_code = status.and_then(|s| s.code());
    let exit_ok = status.is_some_and(|s| s.success());
    let (parsed_worktree_path, parsed_branch, parsed_session_id) = if exit_ok {
        extract_launch_json_fields(&stdout)
    } else {
        (None, None, None)
    };

    let error_message = if exit_ok {
        None
    } else {
        Some(if stderr.is_empty() {
            format!("派发器「{program}」以退出码 {:?} 退出", exit_code)
        } else {
            format!("派发器「{program}」失败：{stderr}")
        })
    };

    ProcessLaunchOutput {
        exit_ok,
        exit_code,
        timed_out: false,
        stdout,
        stderr,
        error_message,
        parsed_worktree_path,
        parsed_branch,
        parsed_session_id,
    }
}

/// 基于子进程返回构造成功时给 `transition_dispatch` 的推进请求（回填 Worktree 与分支元数据）。
pub fn build_in_progress_transition(
    adapter: &str,
    default_branch: &str,
    output: &ProcessLaunchOutput,
) -> TransitionDispatchRequest {
    TransitionDispatchRequest {
        status: "in_progress".to_owned(),
        agent_platform: Some(adapter.trim().to_ascii_lowercase()),
        agent_name: None,
        worktree_path: output.parsed_worktree_path.clone(),
        branch: Some(
            output
                .parsed_branch
                .clone()
                .unwrap_or_else(|| default_branch.to_owned()),
        ),
        session_id: output.parsed_session_id.clone(),
        delivery_summary: None,
    }
}

/// 解析 `orca worktree create --json` 或扁平 JSON 返回体中的 worktree_path / branch / session_id。
pub fn extract_launch_json_fields(
    stdout: &str,
) -> (Option<String>, Option<String>, Option<String>) {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return (None, None, None);
    }
    let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
        return (None, None, None);
    };
    let clean_str = |val: Option<&Value>| -> Option<String> {
        val.and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let result = parsed.get("result");
    let worktree_obj = result.and_then(|r| r.get("worktree"));
    let worktree_path = clean_str(worktree_obj.and_then(|w| w.get("path")))
        .or_else(|| clean_str(result.and_then(|r| r.get("worktreePath"))))
        .or_else(|| clean_str(result.and_then(|r| r.get("path"))))
        .or_else(|| clean_str(parsed.get("worktree_path")))
        .or_else(|| clean_str(parsed.get("path")));
    let branch = clean_str(worktree_obj.and_then(|w| w.get("branch")))
        .or_else(|| clean_str(result.and_then(|r| r.get("branch"))))
        .or_else(|| clean_str(parsed.get("branch")))
        .map(|b| b.strip_prefix("refs/heads/").unwrap_or(&b).to_owned());
    let session_id = clean_str(
        result
            .and_then(|r| r.get("launch"))
            .and_then(|l| l.get("outcome"))
            .and_then(|o| o.get("handle")),
    )
    .or_else(|| clean_str(result.and_then(|r| r.get("agentTerminalHandle"))))
    .or_else(|| clean_str(result.and_then(|r| r.get("sessionId"))))
    .or_else(|| clean_str(parsed.get("session_id")));
    (worktree_path, branch, session_id)
}

/// 解析 `orca status --json` 返回体，产出 `(running, runtime_ready, app_version)`。
pub fn parse_orca_status_json(raw: &str) -> (bool, bool, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (false, false, None);
    }
    let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
        return (false, false, None);
    };
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        return (false, false, None);
    }
    let result = parsed.get("result");
    let running = result
        .and_then(|r| r.get("app"))
        .and_then(|a| a.get("running"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let runtime = result.and_then(|r| r.get("runtime"));
    let state = runtime
        .and_then(|rt| rt.get("state"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let reachable = runtime
        .and_then(|rt| rt.get("reachable"))
        .and_then(Value::as_bool)
        .unwrap_or(state == "ready");
    let runtime_ready = state == "ready" && reachable;
    let app_version = runtime
        .and_then(|rt| rt.get("appVersion"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    (running, runtime_ready, app_version)
}

/// 解析 `orca agent installed --json` 返回体，返回已装 Agent 列表与默认 Agent ID。
pub fn parse_orca_installed_agents_json(raw: &str) -> (Vec<OrcaInstalledAgent>, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (Vec::new(), None);
    }
    let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
        return (Vec::new(), None);
    };
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        return (Vec::new(), None);
    }
    let Some(items) = parsed
        .get("result")
        .and_then(|r| r.get("agents"))
        .and_then(Value::as_array)
    else {
        return (Vec::new(), None);
    };
    let mut agents = Vec::new();
    for item in items {
        let Some(id) = item
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        let is_default = item
            .get("default")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        agents.push(OrcaInstalledAgent {
            id: id.to_owned(),
            name: name.to_owned(),
            is_default,
        });
    }
    let default_agent = agents
        .iter()
        .find(|a| a.is_default)
        .or_else(|| agents.first())
        .map(|a| a.id.clone());
    (agents, default_agent)
}

fn run_command_captured(
    executable: &Path,
    args: &[&str],
    cwd: Option<&Path>,
    timeout: Duration,
) -> Result<(bool, String, String), String> {
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = cwd.filter(|p| p.is_dir()) {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("{e}"))?;
    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(err) => return Err(format!("{err}")),
        }
    };
    let stdout_raw = read_capped(child.stdout.take());
    let stderr_raw = read_capped(child.stderr.take());
    let stdout = String::from_utf8_lossy(&stdout_raw).trim().to_owned();
    let stderr = String::from_utf8_lossy(&stderr_raw).trim().to_owned();
    if timed_out {
        return Err("timeout".to_owned());
    }
    Ok((status.is_some_and(|s| s.success()), stdout, stderr))
}

/// 探活本地 Orca 桌面与运行时状态（绝不调用 `orca open`，结果带 20 秒缓存）。
pub fn probe_orca_status(force_refresh: bool) -> OrcaStatusResponse {
    let lock = ORCA_STATUS_CACHE.get_or_init(|| Mutex::new(None));
    if !force_refresh {
        if let Ok(guard) = lock.lock() {
            if let Some((captured_at, ref resp)) = *guard {
                if captured_at.elapsed() < ORCA_STATUS_CACHE_TTL {
                    let mut cached = resp.clone();
                    cached.cached = true;
                    return cached;
                }
            }
        }
    }

    let resp = match resolve_orca_executable() {
        None => OrcaStatusResponse {
            ok: true,
            cached: false,
            installed: false,
            running: false,
            runtime_ready: false,
            executable: None,
            app_version: None,
            default_agent: None,
            agents: Vec::new(),
            hint: "未检测到 Orca CLI，可在退化模式下复制交棒单".to_owned(),
        },
        Some(exe) => {
            let exe_str = exe.to_string_lossy().into_owned();
            match run_command_captured(&exe, &["status", "--json"], None, PROBE_TIMEOUT) {
                Ok((true, stdout, _)) => {
                    let (running, runtime_ready, app_version) = parse_orca_status_json(&stdout);
                    if running && runtime_ready {
                        let (agents, default_agent) = match run_command_captured(
                            &exe,
                            &["agent", "installed", "--json"],
                            None,
                            PROBE_TIMEOUT,
                        ) {
                            Ok((true, agent_out, _)) => {
                                parse_orca_installed_agents_json(&agent_out)
                            }
                            _ => (Vec::new(), None),
                        };
                        OrcaStatusResponse {
                            ok: true,
                            cached: false,
                            installed: true,
                            running: true,
                            runtime_ready: true,
                            executable: Some(exe_str),
                            app_version,
                            default_agent,
                            agents,
                            hint: "Orca 运行中，可直接创建隔离 Worktree 沙盒".to_owned(),
                        }
                    } else {
                        OrcaStatusResponse {
                            ok: true,
                            cached: false,
                            installed: true,
                            running,
                            runtime_ready,
                            executable: Some(exe_str),
                            app_version,
                            default_agent: None,
                            agents: Vec::new(),
                            hint: "已安装 Orca，但桌面客户端尚未运行".to_owned(),
                        }
                    }
                }
                _ => OrcaStatusResponse {
                    ok: true,
                    cached: false,
                    installed: true,
                    running: false,
                    runtime_ready: false,
                    executable: Some(exe_str),
                    app_version: None,
                    default_agent: None,
                    agents: Vec::new(),
                    hint: "已安装 Orca，但当前未响应 status 探活".to_owned(),
                },
            }
        }
    };

    if let Ok(mut guard) = lock.lock() {
        *guard = Some((Instant::now(), resp.clone()));
    }
    resp
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let path_obj = Path::new(name);
    if path_obj.components().count() > 1 {
        return path_obj.is_file().then(|| path_obj.to_path_buf());
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            for ext in ["exe", "cmd", "bat"] {
                let with_ext = dir.join(format!("{name}.{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
    }
    None
}

/// 按 Orca 规范解析本地 Orca CLI 可执行文件：`ORCA_CLI_COMMAND` → 平台名（Linux `orca-ide`）→ Windows 默认安装目录兜底。
pub fn resolve_orca_executable() -> Option<PathBuf> {
    if let Ok(override_cmd) = std::env::var("ORCA_CLI_COMMAND") {
        let trimmed = override_cmd.trim();
        if !trimmed.is_empty() {
            if let Some(found) = find_in_path(trimmed) {
                return Some(found);
            }
        }
    }

    #[cfg(target_os = "linux")]
    let default_name = "orca-ide";
    #[cfg(not(target_os = "linux"))]
    let default_name = "orca";

    if let Some(found) = find_in_path(default_name) {
        return Some(found);
    }

    #[cfg(windows)]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            for parts in [
                &["Programs", "orca", "resources", "bin", "orca.exe"][..],
                &["Programs", "orca", "resources", "bin", "orca.cmd"][..],
                &["Orca", "resources", "bin", "orca.exe"][..],
            ] {
                let mut candidate = base.clone();
                for part in parts {
                    candidate.push(part);
                }
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn probe_single_cli(bin_name: &str) -> Option<(String, Option<String>)> {
    let resolved = resolve_executable(bin_name)?;
    let mut cmd = Command::new(&resolved);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().ok()?;
    let deadline = Instant::now() + PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                if !st.success() {
                    return Some((resolved.to_string_lossy().into_owned(), None));
                }
                let raw = read_capped(child.stdout.take());
                let first_line = String::from_utf8_lossy(&raw)
                    .lines()
                    .next()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                return Some((resolved.to_string_lossy().into_owned(), first_line));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Some((resolved.to_string_lossy().into_owned(), None));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    }
}

fn resolve_executable(name: &str) -> Option<PathBuf> {
    if name.eq_ignore_ascii_case("orca") {
        return resolve_orca_executable();
    }
    find_in_path(name)
}

/// `POST /api/v1/dispatches/{dispatch_id}/wake` 请求体。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct WakeDispatchRequest {
    #[serde(default)]
    pub dry_run: bool,
}

/// 唤醒挂起终端的执行回执。
#[derive(Debug, Clone, Serialize)]
pub struct WakeDispatchOutcome {
    pub ok: bool,
    pub delivered: bool,
    pub idempotent_skipped: bool,
    pub dry_run: bool,
    pub adapter: String,
    pub dispatch_id: String,
    pub detail: String,
    pub fallback_prompt: String,
}

/// 尝试获取同一 `dispatch_id` 在 10 秒窗口内的外部唤醒幂等令牌。
pub fn try_acquire_wake_cooldown(dispatch_id: &str) -> bool {
    let lock = WAKE_COOLDOWN_LOCK.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    let Ok(mut guard) = lock.lock() else {
        return false;
    };
    let now = Instant::now();
    if let Some(prev) = guard.get(dispatch_id) {
        if now.saturating_duration_since(*prev) < WAKE_COOLDOWN {
            return false;
        }
    }
    guard.insert(dispatch_id.to_owned(), now);
    true
}

/// 按 Orca 会话句柄类型构造真实唤醒命令参数（Chat 走 `agent send`，终端走 `terminal send`）。
pub fn build_orca_wake_args(session_id: Option<&str>, prompt: &str) -> Result<Vec<String>, String> {
    let sid = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "任务单缺少 Orca 会话句柄（orca_session_id 或 terminal handle），无法自动注入，请复制恢复短令手动发送".to_owned()
        })?;
    if sid.starts_with("orca_session_id:") {
        Ok(vec![
            "agent".to_owned(),
            "send".to_owned(),
            sid.to_owned(),
            prompt.to_owned(),
            "--json".to_owned(),
        ])
    } else {
        Ok(vec![
            "terminal".to_owned(),
            "send".to_owned(),
            "--terminal".to_owned(),
            sid.to_owned(),
            "--text".to_owned(),
            prompt.to_owned(),
            "--enter".to_owned(),
            "--json".to_owned(),
        ])
    }
}

/// 经参数化 `orca` CLI（无 shell、5 秒硬超时）向已解锁挂起终端或对话发送恢复短令；离线或缺少句柄时诚实返回回退短令。
pub fn wake_orca_session(
    dispatch_id: &str,
    worktree_path: Option<&str>,
    session_id: Option<&str>,
    dry_run: bool,
) -> WakeDispatchOutcome {
    let fallback_prompt = crate::unblock_engine::build_recovery_prompt(dispatch_id);
    if !dry_run && !try_acquire_wake_cooldown(dispatch_id) {
        return WakeDispatchOutcome {
            ok: true,
            delivered: false,
            idempotent_skipped: true,
            dry_run,
            adapter: "orca".to_owned(),
            dispatch_id: dispatch_id.to_owned(),
            detail: "同一任务单在 10 秒冷却期内已投递过唤醒指令，本次幂等跳过".to_owned(),
            fallback_prompt,
        };
    }

    let args_res = build_orca_wake_args(session_id, &fallback_prompt);
    if dry_run {
        let detail = match &args_res {
            Ok(args) => format!("dry_run 预览将调用 orca {}", args.join(" ")),
            Err(reason) => format!("dry_run 预览：{reason}"),
        };
        return WakeDispatchOutcome {
            ok: true,
            delivered: false,
            idempotent_skipped: false,
            dry_run: true,
            adapter: "orca".to_owned(),
            dispatch_id: dispatch_id.to_owned(),
            detail,
            fallback_prompt,
        };
    }

    let args = match args_res {
        Ok(v) => v,
        Err(reason) => {
            return WakeDispatchOutcome {
                ok: false,
                delivered: false,
                idempotent_skipped: false,
                dry_run: false,
                adapter: "orca".to_owned(),
                dispatch_id: dispatch_id.to_owned(),
                detail: reason,
                fallback_prompt,
            };
        }
    };

    let Some(orca_exe) = resolve_executable("orca") else {
        return WakeDispatchOutcome {
            ok: false,
            delivered: false,
            idempotent_skipped: false,
            dry_run: false,
            adapter: "orca".to_owned(),
            dispatch_id: dispatch_id.to_owned(),
            detail: "本机未检测到 orca CLI，请复制恢复短令手动注入对应终端".to_owned(),
            fallback_prompt,
        };
    };

    let cwd = worktree_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new);
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    match run_command_captured(&orca_exe, &arg_refs, cwd, WAKE_TIMEOUT) {
        Ok((true, stdout, _)) => WakeDispatchOutcome {
            ok: true,
            delivered: true,
            idempotent_skipped: false,
            dry_run: false,
            adapter: "orca".to_owned(),
            dispatch_id: dispatch_id.to_owned(),
            detail: if stdout.is_empty() {
                format!("已向 Orca 会话投递 {dispatch_id} 恢复短令")
            } else {
                stdout
            },
            fallback_prompt,
        },
        Ok((false, _, stderr)) => WakeDispatchOutcome {
            ok: false,
            delivered: false,
            idempotent_skipped: false,
            dry_run: false,
            adapter: "orca".to_owned(),
            dispatch_id: dispatch_id.to_owned(),
            detail: if stderr.is_empty() {
                "Orca 终端/会话当前不可注入（离线或会话已关闭），请复制恢复短令".to_owned()
            } else {
                format!("Orca 唤醒返回错误：{stderr}")
            },
            fallback_prompt,
        },
        Err(reason) => WakeDispatchOutcome {
            ok: false,
            delivered: false,
            idempotent_skipped: false,
            dry_run: false,
            adapter: "orca".to_owned(),
            dispatch_id: dispatch_id.to_owned(),
            detail: if reason == "timeout" {
                "orca 唤醒命令执行超过 5 秒超时".to_owned()
            } else {
                format!("启动 orca 唤醒进程失败：{reason}")
            },
            fallback_prompt,
        },
    }
}

/// `POST /api/v1/dispatches/{dispatch_id}/open-in-orca` 请求体。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct OpenInOrcaRequest {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
}

/// 在 Orca 中打开对应工作树或变更标签页的执行回执。
#[derive(Debug, Clone, Serialize)]
pub struct OpenInOrcaOutcome {
    pub ok: bool,
    pub opened: bool,
    pub dry_run: bool,
    pub command_preview: String,
    pub detail: String,
}

/// 构造「跳去车间」Orca CLI 参数：`activate`（聚焦工作树）或 `diff`（打开变更 Diff 标签页）。
pub fn build_orca_open_args(
    worktree_path: Option<&str>,
    branch: Option<&str>,
    mode: &str,
) -> Result<Vec<String>, String> {
    let selector = worktree_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|p| format!("path:{p}"))
        .or_else(|| {
            branch
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|b| format!("branch:{}", b.strip_prefix("refs/heads/").unwrap_or(b)))
        })
        .ok_or_else(|| "该任务单尚未绑定 Orca Worktree 路径或分支".to_owned())?;

    if mode.eq_ignore_ascii_case("diff") {
        Ok(vec![
            "file".to_owned(),
            "open-changed".to_owned(),
            "--mode".to_owned(),
            "diff".to_owned(),
            "--worktree".to_owned(),
            selector,
            "--focus".to_owned(),
            "--json".to_owned(),
        ])
    } else {
        Ok(vec![
            "worktree".to_owned(),
            "activate".to_owned(),
            "--worktree".to_owned(),
            selector,
            "--json".to_owned(),
        ])
    }
}

/// 通过 Orca CLI 激活并聚焦指定任务单对应的 Worktree 或变更标签页（不修改工作区文件）。
pub fn open_dispatch_in_orca(
    worktree_path: Option<&str>,
    branch: Option<&str>,
    mode: Option<&str>,
    dry_run: bool,
) -> OpenInOrcaOutcome {
    let resolved_mode = mode
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("activate");
    let args = match build_orca_open_args(worktree_path, branch, resolved_mode) {
        Ok(v) => v,
        Err(reason) => {
            return OpenInOrcaOutcome {
                ok: false,
                opened: false,
                dry_run,
                command_preview: String::new(),
                detail: reason,
            };
        }
    };
    let preview = format!("orca {}", args.join(" "));
    if dry_run {
        return OpenInOrcaOutcome {
            ok: true,
            opened: false,
            dry_run: true,
            command_preview: preview,
            detail: "dry_run 预览完成".to_owned(),
        };
    }

    let Some(orca_exe) = resolve_executable("orca") else {
        return OpenInOrcaOutcome {
            ok: false,
            opened: false,
            dry_run: false,
            command_preview: preview,
            detail: "本机未检测到 orca CLI，请手动切换到 Orca 查看".to_owned(),
        };
    };

    let cwd = worktree_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new);
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    match run_command_captured(&orca_exe, &arg_refs, cwd, OPEN_ORCA_TIMEOUT) {
        Ok((true, _, _)) => OpenInOrcaOutcome {
            ok: true,
            opened: true,
            dry_run: false,
            command_preview: preview,
            detail: "已在 Orca 中定位到对应工作树".to_owned(),
        },
        Ok((false, _, stderr)) => OpenInOrcaOutcome {
            ok: false,
            opened: false,
            dry_run: false,
            command_preview: preview,
            detail: if stderr.is_empty() {
                "Orca 未完成工作树聚焦，请确认 Orca 桌面端正在运行".to_owned()
            } else {
                format!("Orca 聚焦失败：{stderr}")
            },
        },
        Err(reason) => OpenInOrcaOutcome {
            ok: false,
            opened: false,
            dry_run: false,
            command_preview: preview,
            detail: format!("启动 Orca 聚焦命令失败：{reason}"),
        },
    }
}

fn read_capped<R: Read>(reader: Option<R>) -> Vec<u8> {
    let Some(r) = reader else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let _ = r.take(MAX_CAPTURE_BYTES as u64).read_to_end(&mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_orca_status_json_handles_ready_offline_and_malformed() {
        let ready = r#"{
            "ok": true,
            "result": {
                "app": { "running": true, "pid": 80708 },
                "runtime": { "state": "ready", "reachable": true, "appVersion": "1.4.312" }
            }
        }"#;
        assert_eq!(
            parse_orca_status_json(ready),
            (true, true, Some("1.4.312".to_owned()))
        );

        let offline = r#"{
            "ok": true,
            "result": {
                "app": { "running": false },
                "runtime": { "state": "stopped", "reachable": false }
            }
        }"#;
        assert_eq!(parse_orca_status_json(offline), (false, false, None));
        assert_eq!(parse_orca_status_json("{not json"), (false, false, None));
    }

    #[test]
    fn parse_orca_installed_agents_json_picks_default() {
        let raw = r#"{
            "ok": true,
            "result": {
                "agents": [
                    { "id": "codex", "name": "Codex", "default": false },
                    { "id": "antigravity", "name": "Antigravity", "default": true }
                ]
            }
        }"#;
        let (agents, def) = parse_orca_installed_agents_json(raw);
        assert_eq!(agents.len(), 2);
        assert_eq!(def.as_deref(), Some("antigravity"));
    }

    #[test]
    fn extract_launch_json_fields_reads_nested_orca_1_4_result_and_flat_legacy() {
        let nested = r#"{
            "ok": true,
            "result": {
                "worktree": {
                    "path": "C:/orca/ws/disp-001",
                    "branch": "refs/heads/guanlan/disp-001-task"
                },
                "launch": {
                    "outcome": {
                        "kind": "chat",
                        "handle": "orca_session_id:3540ecf3-47c3-4876-b825-81bf5d6b3595"
                    }
                }
            }
        }"#;
        assert_eq!(
            extract_launch_json_fields(nested),
            (
                Some("C:/orca/ws/disp-001".to_owned()),
                Some("guanlan/disp-001-task".to_owned()),
                Some("orca_session_id:3540ecf3-47c3-4876-b825-81bf5d6b3595".to_owned()),
            )
        );

        let flat = r#"{"worktree_path":"F:/wt","branch":"feat-x","session_id":"term_9"}"#;
        assert_eq!(
            extract_launch_json_fields(flat),
            (
                Some("F:/wt".to_owned()),
                Some("feat-x".to_owned()),
                Some("term_9".to_owned()),
            )
        );
    }

    #[test]
    fn build_orca_wake_args_routes_chat_vs_terminal_and_never_uses_session_send() {
        let chat =
            build_orca_wake_args(Some("orca_session_id:abc-123"), "continue").expect("chat args");
        assert_eq!(
            chat,
            vec![
                "agent",
                "send",
                "orca_session_id:abc-123",
                "continue",
                "--json"
            ]
        );

        let term = build_orca_wake_args(Some("term_42"), "continue").expect("term args");
        assert_eq!(
            term,
            vec![
                "terminal",
                "send",
                "--terminal",
                "term_42",
                "--text",
                "continue",
                "--enter",
                "--json"
            ]
        );
        assert!(build_orca_wake_args(None, "continue").is_err());
    }

    #[test]
    fn build_orca_open_args_supports_activate_and_diff() {
        let act = build_orca_open_args(Some("F:/wt/1"), Some("guanlan/d1"), "activate")
            .expect("activate");
        assert_eq!(
            act,
            vec![
                "worktree",
                "activate",
                "--worktree",
                "path:F:/wt/1",
                "--json"
            ]
        );

        let diff = build_orca_open_args(None, Some("refs/heads/guanlan/d1"), "diff").expect("diff");
        assert_eq!(
            diff,
            vec![
                "file",
                "open-changed",
                "--mode",
                "diff",
                "--worktree",
                "branch:guanlan/d1",
                "--focus",
                "--json"
            ]
        );

        assert!(build_orca_open_args(None, None, "activate").is_err());
    }
}
