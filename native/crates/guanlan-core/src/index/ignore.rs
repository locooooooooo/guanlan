//! `.gitignore` 解析与匹配（全文件类型采集的忽略纪律）。
//!
//! 「工作区内什么算资料」由两条规则共同决定：
//!
//! 1. **系统/依赖目录黑名单**（[`crate::index::collector::DEFAULT_EXCLUDED`]）：
//!    `node_modules` / `.git` / `target` / `__pycache__` 等——这些目录里的东西
//!    不是用户的资料，是构建产物或依赖缓存。
//! 2. **`.gitignore`**：用户在仓库里亲手声明过的忽略规则。尊重它是「不擅自
//!    猜测用户意图」的底线——被 ignore 的构建产物、大模型权重、临时缓存不该
//!    混进时间主干。
//!
//! 实现对齐 git 的语义要点：
//!
//! - 逐目录读取：根目录与**每一层子目录**的 `.gitignore` 都生效，规则按
//!   「越深越优先」结算（最后命中的规则说了算）。
//! - `!` 取反、`#` 注释、空行忽略、`\` 转义。
//! - 尾部 `/` = 仅目录；含 `/`（或以 `/` 开头）的模式锚定在规则所在目录，
//!   否则匹配任意层级的同名项。
//! - `*` 不跨 `/`、`?` 匹配单字符、`**` 跨目录、`[abc]` / `[a-z]` 字符类。
//!
//! **不实现**的 git 细节（刻意取舍，避免过度工程）：`\` 之外的完整转义体系、
//! `core.excludesFile` 全局忽略、`.git/info/exclude`、索引内的忽略规则。
//! 这些只影响「少看几个文件」，不会造成错误入库。
//!
//! 一条规则要和工作区里的每个路径各比对一次，所以模式在 [`Gitignore::parse`]
//! 时编译成记号，匹配时只借用切片、不分配内存。

use std::sync::Arc;

/// 单条忽略规则。
#[derive(Debug, Clone)]
pub struct IgnoreRule {
    base: String,
    segments: Vec<GlobSegment>,
    dir_only: bool,
    negated: bool,
    anchored: bool,
}

impl IgnoreRule {
    fn matches(&self, rel_path: &str, is_dir: bool) -> bool {
        if self.dir_only && !is_dir {
            return false;
        }
        let relative = if self.base.is_empty() {
            rel_path
        } else {
            match rel_path
                .strip_prefix(self.base.as_str())
                .and_then(|rest| rest.strip_prefix('/'))
            {
                Some(rest) => rest,
                None => return false,
            }
        };
        if relative.is_empty() {
            return false;
        }
        if self.anchored {
            match_path(&self.segments, Some(relative))
        } else {
            let name = match relative.rfind('/') {
                Some(idx) => &relative[idx + 1..],
                None => relative,
            };
            debug_assert_eq!(self.segments.len(), 1);
            match_at(&self.segments[0].tokens, 0, name, 0)
        }
    }
}

/// 一组忽略规则（通常是某个目录下的 `.gitignore` 解析结果）。
#[derive(Debug, Clone, Default)]
pub struct Gitignore {
    rules: Vec<IgnoreRule>,
}

impl Gitignore {
    /// 解析一份 `.gitignore` 内容。`base` 是该文件所在目录（相对工作区根）。
    pub fn parse(base: &str, content: &str) -> Self {
        let mut rules = Vec::new();
        for raw_line in content.lines() {
            let line = raw_line.trim_end_matches('\r');
            let line = trim_trailing_spaces(line);
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let mut pattern = line.to_owned();
            let mut negated = false;
            if let Some(rest) = pattern.strip_prefix('!') {
                negated = true;
                pattern = rest.to_owned();
            }
            if pattern.starts_with('\\') && pattern.len() > 1 {
                pattern = pattern[1..].to_owned();
            }
            let mut dir_only = false;
            if pattern.ends_with('/') {
                dir_only = true;
                pattern.pop();
            }
            if pattern.is_empty() {
                continue;
            }
            let anchored = pattern.contains('/');
            let pattern = pattern.strip_prefix('/').unwrap_or(&pattern).to_owned();
            rules.push(IgnoreRule {
                base: base.to_owned(),
                segments: pattern.split('/').map(compile_segment).collect(),
                dir_only,
                negated,
                anchored,
            });
        }
        Self { rules }
    }

    /// 规则是否为空（空则整个工作区不做 `.gitignore` 过滤）。
    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// 判定路径是否被忽略。**最后命中的规则说了算**（越深的规则越晚加入，
    /// 因此越深越优先——与 git 一致）。
    pub fn is_ignored(&self, rel_path: &str, is_dir: bool) -> bool {
        let mut ignored = false;
        for rule in &self.rules {
            if rule.matches(rel_path, is_dir) {
                ignored = !rule.negated;
            }
        }
        ignored
    }
}

/// 忽略规则栈：父目录规则在前、子目录规则在后（后者优先）。
#[derive(Debug, Clone, Default)]
pub struct IgnoreStack {
    layers: Vec<Arc<Gitignore>>,
}

impl IgnoreStack {
    /// 压入一层规则（进入某个目录时）。仅非空层入栈；返回是否实际入栈，
    /// 调用方据此决定离开目录时是否 `pop`，避免子目录空 `.gitignore` 误弹父层。
    pub fn push(&mut self, layer: Gitignore) -> bool {
        self.push_shared(Arc::new(layer))
    }

    /// 压入一层已解析的共享规则，语义同 [`Self::push`]；缓存命中的层不必再克隆。
    pub fn push_shared(&mut self, layer: Arc<Gitignore>) -> bool {
        if layer.is_empty() {
            return false;
        }
        self.layers.push(layer);
        true
    }

    /// 弹出最近压入的一层（离开某个目录时）。
    pub fn pop(&mut self) {
        self.layers.pop();
    }

    /// 判定路径是否被忽略（遍历所有层，最后命中者说了算）。
    pub fn is_ignored(&self, rel_path: &str, is_dir: bool) -> bool {
        let mut ignored = false;
        for layer in &self.layers {
            for rule in &layer.rules {
                if rule.matches(rel_path, is_dir) {
                    ignored = !rule.negated;
                }
            }
        }
        ignored
    }

    /// 栈是否为空。
    pub fn is_empty(&self) -> bool {
        self.layers.is_empty()
    }
}

fn trim_trailing_spaces(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1] == b' ' {
        if end >= 2 && bytes[end - 2] == b'\\' {
            break;
        }
        end -= 1;
    }
    &line[..end]
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum GlobToken {
    Literal(char),
    AnyChar,
    Class {
        negated: bool,
        items: Vec<(char, char)>,
    },
    Star,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct GlobSegment {
    double_star: bool,
    tokens: Vec<GlobToken>,
}

fn compile_segment(pattern: &str) -> GlobSegment {
    let chars: Vec<char> = pattern.chars().collect();
    let mut tokens = Vec::new();
    let mut pi = 0usize;
    while pi < chars.len() {
        match chars[pi] {
            '*' => {
                tokens.push(GlobToken::Star);
                pi += 1;
            }
            '?' => {
                tokens.push(GlobToken::AnyChar);
                pi += 1;
            }
            '[' => {
                let Some(close) = (pi + 1..chars.len()).find(|&idx| chars[idx] == ']') else {
                    tokens.push(GlobToken::Literal('['));
                    pi += 1;
                    continue;
                };
                let negated = matches!(chars.get(pi + 1), Some('!') | Some('^'));
                let mut items = Vec::new();
                let mut idx = if negated { pi + 2 } else { pi + 1 };
                while idx < close {
                    if idx + 2 < close && chars[idx + 1] == '-' {
                        items.push((chars[idx], chars[idx + 2]));
                        idx += 3;
                    } else {
                        items.push((chars[idx], chars[idx]));
                        idx += 1;
                    }
                }
                tokens.push(GlobToken::Class { negated, items });
                pi = close + 1;
            }
            c => {
                tokens.push(GlobToken::Literal(c));
                pi += 1;
            }
        }
    }
    GlobSegment {
        double_star: pattern == "**",
        tokens,
    }
}

fn char_at(text: &str, idx: usize) -> Option<char> {
    text.get(idx..).and_then(|rest| rest.chars().next())
}

fn boundary_after(text: &str, idx: usize) -> Option<usize> {
    char_at(text, idx).map(|c| idx + c.len_utf8())
}

fn match_at(tokens: &[GlobToken], mut pi: usize, text: &str, mut ti: usize) -> bool {
    while let Some(token) = tokens.get(pi) {
        match token {
            GlobToken::Star => {
                let mut skip = ti;
                loop {
                    if match_at(tokens, pi + 1, text, skip) {
                        return true;
                    }
                    match boundary_after(text, skip) {
                        Some(next) => skip = next,
                        None => return false,
                    }
                }
            }
            GlobToken::AnyChar => match boundary_after(text, ti) {
                Some(next) => ti = next,
                None => return false,
            },
            GlobToken::Class { negated, items } => {
                let Some(c) = char_at(text, ti) else {
                    return false;
                };
                let matched = items.iter().any(|(lo, hi)| c >= *lo && c <= *hi);
                if matched == *negated {
                    return false;
                }
                ti = boundary_after(text, ti).unwrap_or(text.len());
            }
            GlobToken::Literal(expected) => {
                let Some(c) = char_at(text, ti) else {
                    return false;
                };
                if c != *expected {
                    return false;
                }
                ti = boundary_after(text, ti).unwrap_or(text.len());
            }
        }
        pi += 1;
    }
    ti == text.len()
}

fn split_segment(path: &str) -> (&str, Option<&str>) {
    match path.find('/') {
        Some(idx) => (&path[..idx], Some(&path[idx + 1..])),
        None => (path, None),
    }
}

fn match_path(pattern: &[GlobSegment], path: Option<&str>) -> bool {
    if pattern.is_empty() {
        return path.is_none();
    }
    if pattern[0].double_star {
        let mut rest = path;
        loop {
            if match_path(&pattern[1..], rest) {
                return true;
            }
            match rest {
                Some(current) => {
                    let (_, tail) = split_segment(current);
                    rest = tail;
                }
                None => return false,
            }
        }
    }
    let Some(path) = path else {
        return false;
    };
    let (head, tail) = split_segment(path);
    if !match_at(&pattern[0].tokens, 0, head, 0) {
        return false;
    }
    match_path(&pattern[1..], tail)
}

/// 路径级 glob 匹配（支持 `**` 跨目录）。
pub fn glob_match_path(pattern: &str, path: &str) -> bool {
    let segments: Vec<GlobSegment> = pattern.split('/').map(compile_segment).collect();
    match_path(&segments, Some(path))
}

/// 单路径段 glob 匹配：`*`（不跨 `/`）、`?`、`[abc]` / `[a-z]` / `[!abc]`。
pub fn glob_match_segment(pattern: &str, text: &str) -> bool {
    match_at(&compile_segment(pattern).tokens, 0, text, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_name_matches_any_depth() {
        let gi = Gitignore::parse("", "*.log\nbuild\n");
        assert!(gi.is_ignored("a.log", false));
        assert!(gi.is_ignored("deep/nested/a.log", false));
        assert!(!gi.is_ignored("a.txt", false));
        assert!(!gi.is_ignored("logs/a.txt", false));
    }

    #[test]
    fn anchored_pattern_only_matches_from_base() {
        let gi = Gitignore::parse("sub", "/root-only.txt\n");
        assert!(gi.is_ignored("sub/root-only.txt", false));
        assert!(!gi.is_ignored("other/root-only.txt", false));
        assert!(!gi.is_ignored("sub/deep/root-only.txt", false));
    }

    #[test]
    fn directory_only_pattern() {
        let gi = Gitignore::parse("", "cache/\n");
        assert!(gi.is_ignored("cache", true));
        assert!(!gi.is_ignored("cache", false));
        assert!(!gi.is_ignored("cache/file.txt", false));
    }

    #[test]
    fn negation_re_includes() {
        let gi = Gitignore::parse("", "*.log\n!keep.log\n");
        assert!(gi.is_ignored("a.log", false));
        assert!(!gi.is_ignored("keep.log", false));
    }

    #[test]
    fn comments_and_blank_lines_are_skipped() {
        let gi = Gitignore::parse("", "# 注释\n\n   \n*.tmp\n");
        assert_eq!(gi.rules.len(), 1);
        assert!(gi.is_ignored("x.tmp", false));
    }

    #[test]
    fn double_star_crosses_directories() {
        assert!(glob_match_path("a/**/b", "a/x/y/b"));
        assert!(glob_match_path("a/**/b", "a/b"));
        assert!(glob_match_path("**/foo", "x/y/foo"));
        assert!(glob_match_path("a/**", "a/b/c"));
        assert!(!glob_match_path("a/**/b", "a/x/y/c"));
        assert!(!glob_match_path("a/*/b", "a/x/y/b"));
    }

    #[test]
    fn segment_glob_features() {
        assert!(glob_match_segment("*.log", "a.log"));
        assert!(!glob_match_segment("*.log", "a.log.txt"));
        assert!(glob_match_segment("a?c", "abc"));
        assert!(glob_match_segment("[abc]d", "bd"));
        assert!(!glob_match_segment("[!abc]d", "bd"));
        assert!(glob_match_segment("[a-z]d", "md"));
        assert!(!glob_match_segment("[a-z]d", "Zd"));
    }

    #[test]
    fn segment_glob_verdicts_match_the_original_matcher() {
        assert!(glob_match_segment("*a*b*", "a-b"));
        assert!(!glob_match_segment("*a*b*", "xb-a"));
        assert!(!glob_match_segment("*a*b*", "b-a"));
        assert!(glob_match_segment("a*b*c", "abc"));
        assert!(glob_match_segment("a*b*c", "aXbYc"));
        assert!(!glob_match_segment("a*b*c", "acb"));
        assert!(glob_match_segment("a**b", "ab"));
        assert!(glob_match_segment("a**b", "axxxb"));
        assert!(!glob_match_segment("?", ""));
        assert!(glob_match_segment("?", "文"));
        assert!(!glob_match_segment("??", "文"));
        assert!(glob_match_segment("a?c", "abc"));
        assert!(!glob_match_segment("a?c", "ac"));
        assert!(glob_match_segment("a?c", "a文c"));
        assert!(glob_match_segment("[abc]", "b"));
        assert!(!glob_match_segment("[abc]", "d"));
        assert!(glob_match_segment("[!abc]", "d"));
        assert!(!glob_match_segment("[!abc]", "b"));
        assert!(glob_match_segment("[^abc]", "d"));
        assert!(!glob_match_segment("[^abc]", "a"));
        assert!(glob_match_segment("[a-z]", "m"));
        assert!(!glob_match_segment("[a-z]", "Z"));
        assert!(glob_match_segment("[a-]", "-"));
        assert!(glob_match_segment("[a-]", "a"));
        assert!(glob_match_segment("[-a]", "-"));
        assert!(!glob_match_segment("[]a]", "]"));
        assert!(!glob_match_segment("[]a]", "a]"));
        assert!(!glob_match_segment("[]a]", "a"));
        assert!(glob_match_segment("[abc", "[abc"));
        assert!(!glob_match_segment("[abc", "x[abc"));
        assert!(!glob_match_segment("[abc", "abc"));
        assert!(glob_match_segment("[文]", "文"));
        assert!(glob_match_segment("[a-c]", "b"));
        assert!(!glob_match_segment("[z-a]", "m"));
        assert!(!glob_match_segment("[a", "a"));
        assert!(glob_match_segment("[", "["));
        assert!(!glob_match_segment("[", "x"));
        assert!(glob_match_segment("a]", "a]"));
        assert!(glob_match_segment("a!", "a!"));
        assert!(glob_match_segment("a^b", "a^b"));
        assert!(glob_match_segment("[a!]b", "!b"));
        assert!(glob_match_segment("[a!]b", "ab"));
        assert!(glob_match_segment("x[0-9]y", "x7y"));
        assert!(!glob_match_segment("x[0-9]y", "xWy"));
        assert!(glob_match_segment("a?*b", "a-b"));
        assert!(!glob_match_segment("a?*b", "ab"));
        assert!(glob_match_segment("a*b*c*", "abc"));
        assert!(glob_match_segment("*a*a*", "aa"));
        assert!(glob_match_segment("*.log", "a.log"));
        assert!(glob_match_segment("*.log", ".log"));
        assert!(!glob_match_segment("*.log", "a.log.txt"));
        assert!(glob_match_segment("*文*", "前文后"));
        assert!(glob_match_segment("笔记*", "笔记一"));
        assert!(glob_match_segment("*", ""));
        assert!(glob_match_segment("", ""));
        assert!(!glob_match_segment("", "a"));
        assert!(glob_match_segment("abc", "abc"));
        assert!(!glob_match_segment("abc", "abcd"));
    }

    #[test]
    fn path_glob_verdicts_match_the_original_matcher() {
        assert!(glob_match_path("a/**/b", "a/x/y/b"));
        assert!(glob_match_path("a/**/b", "a/b"));
        assert!(!glob_match_path("a/**/b", "b"));
        assert!(glob_match_path("a/**", "a/b/c"));
        assert!(glob_match_path("a/**", "a"));
        assert!(!glob_match_path("a/**", ""));
        assert!(glob_match_path("**", "a/b"));
        assert!(glob_match_path("**", ""));
        assert!(!glob_match_path("**/", "a"));
        assert!(glob_match_path("a/**/b/**/c", "a/b/x/c"));
        assert!(!glob_match_path("a/*/b", "a/x/y/b"));
        assert!(glob_match_path("a/*/b", "a//b"));
        assert!(glob_match_path("a//b", "a//b"));
        assert!(!glob_match_path("a//b", "a/b"));
        assert!(glob_match_path("a/", "a/"));
        assert!(!glob_match_path("a/", "a"));
        assert!(glob_match_path("/a", "/a"));
        assert!(!glob_match_path("/a", "a"));
        assert!(glob_match_path("", ""));
        assert!(!glob_match_path("", "a"));
        assert!(!glob_match_path("*", "a/b"));
        assert!(glob_match_path("*.b", "x.b"));
        assert!(glob_match_path("[ab]/c", "b/c"));
        assert!(glob_match_path("a**b/c", "axxb/c"));
        assert!(glob_match_path("a?/c", "ab/c"));
        assert!(glob_match_path("a/**/**/b", "a/x/b"));
        assert!(glob_match_path("**/a", "a"));
        assert!(glob_match_path("**/a", "b/a"));
        assert!(!glob_match_path("a**", "a/b"));
    }

    #[test]
    fn gitignore_rule_verdicts_match_the_original_matcher() {
        assert!(Gitignore::parse("", "cache/").is_ignored("cache", true));
        assert!(!Gitignore::parse("", "cache/").is_ignored("cache", false));
        assert!(!Gitignore::parse("", "cache/").is_ignored("cache/file", false));
        assert!(Gitignore::parse("sub", "/root.md").is_ignored("sub/root.md", false));
        assert!(!Gitignore::parse("sub", "/root.md").is_ignored("sub/deep/root.md", false));
        assert!(!Gitignore::parse("sub", "/root.md").is_ignored("root.md", false));
        assert!(Gitignore::parse("sub", "root.md").is_ignored("sub/deep/root.md", false));
        assert!(!Gitignore::parse("sub", "root.md").is_ignored("sub", false));
        assert!(Gitignore::parse("", "*.log\n!keep.log").is_ignored("sub/a.log", false));
        assert!(!Gitignore::parse("", "*.log\n!keep.log").is_ignored("sub/keep.log", false));
        assert!(Gitignore::parse("", "**/logs/").is_ignored("a/logs", true));
        assert!(!Gitignore::parse("", "**/logs/").is_ignored("a/logs", false));
        assert!(Gitignore::parse("", "a/**").is_ignored("a", true));
        assert!(Gitignore::parse("", "a/**").is_ignored("a", false));
        assert!(!Gitignore::parse("", "a/**").is_ignored("ab", false));
        assert!(Gitignore::parse("", "!*.keep\n*.keep").is_ignored("a.keep", false));
        assert!(Gitignore::parse("", "# c\n\n  \n*.tmp  ").is_ignored("x.tmp", false));
        assert!(Gitignore::parse("", "\\#odd").is_ignored("#odd", false));
        assert!(Gitignore::parse("", "[Bb]uild/").is_ignored("Build", true));
    }

    #[test]
    fn ignore_stack_verdicts_match_the_original_matcher() {
        let mut stack = IgnoreStack::default();
        stack.push(Gitignore::parse("", "*.txt\n"));
        stack.push(Gitignore::parse("sub", "!a.txt\n*.tmp\n"));
        assert!(stack.is_ignored("a.txt", false));
        assert!(!stack.is_ignored("sub/a.txt", false));
        assert!(stack.is_ignored("sub/b.txt", false));
        assert!(stack.is_ignored("sub/x.tmp", false));
        assert!(!stack.is_ignored("x.tmp", false));
    }

    #[test]
    fn nested_layers_apply_deeper_first() {
        let mut stack = IgnoreStack::default();
        stack.push(Gitignore::parse("", "*.txt\n"));
        assert!(stack.is_ignored("a.txt", false));
        stack.push(Gitignore::parse("sub", "!a.txt\n"));
        assert!(!stack.is_ignored("sub/a.txt", false));
        assert!(stack.is_ignored("sub/b.txt", false));
        stack.pop();
        assert!(stack.is_ignored("sub/a.txt", false));
    }
}
