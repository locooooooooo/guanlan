//! `guanlan://` 安全深链协议解析与白名单校验器（MA-12）。
//!
//! 安全红线：
//! - 仅放行 `guanlan://open?...` 纯视图路由动作，严禁表达写入、删除或外部磁盘扫描；
//! - 查询参数仅放行 `root_key | dispatch | path | line | decision` 五项白名单；
//! - `path` 参数严格拦截 `..`、`.`、绝对路径、UNC、盘符及凭据敏感路径。

use guanlan_core::application::context::is_sensitive_secret_path;
use guanlan_core::error::GuanlanError;
use serde::{Deserialize, Serialize};

use crate::mcp::validate_identifier_segment;

const MAX_DEEP_LINK_LEN: usize = 2_048;
const MAX_LINE_NUMBER: u32 = 1_000_000;

/// 经过严格白名单校验后的安全深链导航意图。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GuanlanDeepLink {
    pub action: String,
    pub root_key: Option<String>,
    pub dispatch: Option<String>,
    pub path: Option<String>,
    pub line: Option<u32>,
    pub decision: Option<String>,
}

/// 校验深链中的相对工作区路径：拒绝空值、绝对路径、盘符、`..`/`.` 穿越段及敏感凭据文件。
pub fn validate_deep_link_rel_path(raw: &str) -> Result<String, GuanlanError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return Err(GuanlanError::BadRequest(
            "DEEP_LINK_INVALID_PATH: path 为空或超长".to_owned(),
        ));
    }
    if trimmed.bytes().any(|b| b == 0 || b < 0x20 || b == 0x7f) {
        return Err(GuanlanError::BadRequest(
            "DEEP_LINK_INVALID_PATH: path 含非法控制字符".to_owned(),
        ));
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err(GuanlanError::BadRequest(
            "DEEP_LINK_INVALID_PATH: 禁止绝对或 UNC 路径".to_owned(),
        ));
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(GuanlanError::BadRequest(
            "DEEP_LINK_INVALID_PATH: 禁止盘符路径".to_owned(),
        ));
    }

    let mut clean_parts: Vec<&str> = Vec::new();
    for seg in trimmed.split(['/', '\\']) {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(GuanlanError::BadRequest(format!(
                "DEEP_LINK_PATH_TRAVERSAL: 拒绝非法路径段「{seg}」"
            )));
        }
        clean_parts.push(seg);
    }

    let normalized = clean_parts.join("/");
    if is_sensitive_secret_path(&normalized) {
        return Err(GuanlanError::CrossWorkspaceForbidden(format!(
            "DEEP_LINK_SECRET_PATH_DENIED: 禁止深链定位敏感凭据路径「{normalized}」"
        )));
    }
    Ok(normalized)
}

/// 解析并校验 `guanlan://open?...` 深链，拒绝任意未知动词、未知参数及路径穿越攻击。
pub fn parse_guanlan_deep_link(raw: &str) -> Result<GuanlanDeepLink, GuanlanError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_DEEP_LINK_LEN {
        return Err(GuanlanError::BadRequest(
            "DEEP_LINK_INVALID: 深链为空或超出长度上限".to_owned(),
        ));
    }
    if trimmed
        .bytes()
        .any(|b| b == 0 || b < 0x20 || b == 0x7f || b == b' ')
    {
        return Err(GuanlanError::BadRequest(
            "DEEP_LINK_INVALID: 深链包含非法空白或控制字符".to_owned(),
        ));
    }
    if trimmed.contains('#') {
        return Err(GuanlanError::BadRequest(
            "DEEP_LINK_INVALID: 禁止携带 fragment 片段".to_owned(),
        ));
    }

    let Some(scheme_pos) = trimmed.find("://") else {
        return Err(GuanlanError::BadRequest(
            "DEEP_LINK_INVALID: 缺少 guanlan:// 协议头".to_owned(),
        ));
    };
    let scheme = &trimmed[..scheme_pos];
    if !scheme.eq_ignore_ascii_case("guanlan") {
        return Err(GuanlanError::BadRequest(format!(
            "DEEP_LINK_INVALID: 不支持的协议「{scheme}」"
        )));
    }

    let rest = &trimmed[scheme_pos + 3..];
    let (authority_and_path, query_part) = match rest.split_once('?') {
        Some((head, q)) => (head, Some(q)),
        None => (rest, None),
    };
    let clean_target = authority_and_path.trim_end_matches('/');
    if clean_target != "open" {
        return Err(GuanlanError::BadRequest(format!(
            "DEEP_LINK_FORBIDDEN_ACTION: 仅允许 guanlan://open 只读导航，拒绝「{clean_target}」"
        )));
    }

    let mut root_key: Option<String> = None;
    let mut dispatch: Option<String> = None;
    let mut path: Option<String> = None;
    let mut line: Option<u32> = None;
    let mut decision: Option<String> = None;

    if let Some(q) = query_part {
        for pair in q.split('&') {
            if pair.is_empty() {
                continue;
            }
            let Some((raw_k, raw_v)) = pair.split_once('=') else {
                return Err(GuanlanError::BadRequest(
                    "DEEP_LINK_INVALID: 查询参数缺少 = 分隔".to_owned(),
                ));
            };
            let key = raw_k.trim();
            let val = percent_decode(raw_v)?;
            match key {
                "root_key" => {
                    let rk = val.trim().to_ascii_lowercase();
                    if rk.len() != 16 || !rk.bytes().all(|b| b.is_ascii_hexdigit()) {
                        return Err(GuanlanError::BadRequest(
                            "DEEP_LINK_INVALID: root_key 必须为 16 位十六进制".to_owned(),
                        ));
                    }
                    root_key = Some(rk);
                }
                "dispatch" => {
                    let clean = validate_identifier_segment("dispatch", &val)
                        .map_err(GuanlanError::BadRequest)?;
                    dispatch = Some(clean);
                }
                "decision" => {
                    let clean = validate_identifier_segment("decision", &val)
                        .map_err(GuanlanError::BadRequest)?;
                    decision = Some(clean);
                }
                "path" => {
                    path = Some(validate_deep_link_rel_path(&val)?);
                }
                "line" => {
                    let parsed = val.trim().parse::<u32>().map_err(|_| {
                        GuanlanError::BadRequest("DEEP_LINK_INVALID: line 必须为正整数".to_owned())
                    })?;
                    if parsed == 0 || parsed > MAX_LINE_NUMBER {
                        return Err(GuanlanError::BadRequest(
                            "DEEP_LINK_INVALID: line 超出合理行号范围".to_owned(),
                        ));
                    }
                    line = Some(parsed);
                }
                other => {
                    return Err(GuanlanError::BadRequest(format!(
                        "DEEP_LINK_UNKNOWN_PARAM: 拒绝未知深链参数「{other}」"
                    )));
                }
            }
        }
    }

    if root_key.is_none() && dispatch.is_none() && path.is_none() && decision.is_none() {
        return Err(GuanlanError::BadRequest(
            "DEEP_LINK_INVALID: 缺少有效目标参数（dispatch / path / decision / root_key）"
                .to_owned(),
        ));
    }

    Ok(GuanlanDeepLink {
        action: "open".to_owned(),
        root_key,
        dispatch,
        path,
        line,
        decision,
    })
}

fn percent_decode(raw: &str) -> Result<String, GuanlanError> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = bytes.get(i + 1).copied();
            let lo = bytes.get(i + 2).copied();
            let (Some(h), Some(l)) = (hi, lo) else {
                return Err(GuanlanError::BadRequest(
                    "DEEP_LINK_INVALID: 非法百分号转义".to_owned(),
                ));
            };
            let hex = [h, l];
            let hex_str = std::str::from_utf8(&hex).map_err(|_| {
                GuanlanError::BadRequest("DEEP_LINK_INVALID: 转义字节非法".to_owned())
            })?;
            let decoded = u8::from_str_radix(hex_str, 16).map_err(|_| {
                GuanlanError::BadRequest("DEEP_LINK_INVALID: 转义十六进制非法".to_owned())
            })?;
            out.push(decoded);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out)
        .map_err(|_| GuanlanError::BadRequest("DEEP_LINK_INVALID: UTF-8 解码失败".to_owned()))
}
