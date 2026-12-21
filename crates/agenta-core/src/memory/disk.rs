use super::{CachedFile, GLOBAL_SCOPE_ID};
use crate::{new_id, Store};
use agenta_protocol::{AddMemoryParams, Memory, MemoryMode, MemoryScope, UpdateMemoryParams};
use anyhow::{bail, ensure, Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_SCOPE_ID_BYTES: usize = 200;
const MAX_SLUG_CHARS: usize = 48;
const DERIVED_TITLE_CHARS: usize = 80;
const MAX_FRONTMATTER_BYTES: usize = 64 * 1024;

pub(crate) fn scope_id_is_safe(scope_id: &str) -> bool {
    scope_id == scope_id.trim()
        && !scope_id.is_empty()
        && scope_id.len() <= MAX_SCOPE_ID_BYTES
        && !scope_id.starts_with('.')
        && scope_id
            .chars()
            .all(|ch| !ch.is_control() && ch != '/' && ch != '\\')
}

pub(super) fn normalize_scope_id(scope: MemoryScope, scope_id: &str) -> Result<String> {
    if scope == MemoryScope::Global {
        return Ok(GLOBAL_SCOPE_ID.to_string());
    }
    let trimmed = scope_id.trim();
    ensure!(!trimmed.is_empty(), "记忆作用域 ID 不能为空");
    ensure!(scope_id_is_safe(trimmed), "记忆作用域 ID 非法");
    Ok(trimmed.to_string())
}

pub(super) fn memory_root(store: &Store) -> PathBuf {
    store.home().join("memory")
}

fn normalize_title(title: &str) -> String {
    title.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(value: &str, max_chars: usize) -> String {
    match value.char_indices().nth(max_chars) {
        Some((index, _)) => format!("{}…", value[..index].trim_end()),
        None => value.trim().to_string(),
    }
}

fn derive_title(content: &str) -> String {
    let first = content
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let cleaned = first.trim_start_matches(['#', '>', ' ']);
    let cleaned = cleaned
        .strip_prefix("- ")
        .or_else(|| cleaned.strip_prefix("* "))
        .or_else(|| cleaned.strip_prefix("+ "))
        .unwrap_or(cleaned)
        .trim();
    let title = truncate_chars(cleaned, DERIVED_TITLE_CHARS);
    if title.is_empty() {
        "未命名记忆".to_string()
    } else {
        normalize_title(&title)
    }
}

fn slugify(title: &str) -> String {
    let mut out = String::new();
    for ch in title.trim().chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    let capped: String = out.trim_matches('-').chars().take(MAX_SLUG_CHARS).collect();
    let capped = capped.trim_end_matches('-');
    if capped.is_empty() {
        "memory".to_string()
    } else {
        capped.to_string()
    }
}

fn compact_id(id: &str) -> String {
    id.chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

fn short_id(id: &str) -> String {
    let compact = compact_id(id);
    if compact.is_empty() {
        "id".to_string()
    } else {
        compact.chars().take(8).collect()
    }
}

fn parse_mode(value: Option<&str>) -> MemoryMode {
    match value.map(str::trim) {
        Some("always") => MemoryMode::Always,
        _ => MemoryMode::OnDemand,
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileFrontmatter<'a> {
    id: &'a str,
    title: &'a str,
    mode: MemoryMode,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_session_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scope: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scope_id: Option<&'a str>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawFrontmatter {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    created_at: Option<DateTime<Utc>>,
    #[serde(default)]
    updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    source_session_id: Option<String>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    scope_id: Option<String>,
}

fn trim_ascii_line(line: &[u8]) -> &[u8] {
    let mut start = 0;
    let mut end = line.len();
    while start < end && line[start].is_ascii_whitespace() {
        start += 1;
    }
    while end > start && line[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    &line[start..end]
}

/// Locate `(frontmatter_start, frontmatter_end, body_start)` by scanning line
/// delimiters as bytes. This works even when a read buffer ends in the middle
/// of a multibyte body character.
fn frontmatter_bounds(bytes: &[u8]) -> Option<(usize, usize, usize)> {
    let base = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        3
    } else {
        0
    };
    let text = &bytes[base..];
    let mut index = 0usize;
    let mut frontmatter_start = None;
    while index < text.len() {
        let end = text[index..]
            .iter()
            .position(|&byte| byte == b'\n')
            .map_or(text.len(), |relative| index + relative + 1);
        let trimmed = trim_ascii_line(&text[index..end]);
        if let Some(start) = frontmatter_start {
            if trimmed == b"---" || trimmed == b"..." {
                return Some((base + start, base + index, base + end));
            }
        } else if trimmed == b"---" {
            frontmatter_start = Some(end);
        } else if !trimmed.is_empty() {
            return None;
        }
        index = end;
    }
    None
}

fn split_frontmatter(raw: &str) -> Option<(&str, &str)> {
    let (start, end, body_start) = frontmatter_bounds(raw.as_bytes())?;
    Some((&raw[start..end], &raw[body_start..]))
}

fn compose_markdown(frontmatter: &str, content: &str) -> String {
    let yaml = frontmatter.trim_start_matches("---\n");
    let mut out = String::from("---\n");
    out.push_str(yaml);
    if !out.ends_with('\n') {
        out.push('\n');
    }
    // One blank separator line, then the body verbatim plus one framing
    // newline. `parse_memory_file` removes exactly those framing characters so
    // indentation and trailing newlines survive a round trip.
    out.push_str("---\n\n");
    out.push_str(content);
    out.push('\n');
    out
}

fn parse_memory_file(
    text: &str,
    fallback_time: DateTime<Utc>,
    scope: MemoryScope,
    scope_id: &str,
    file_path: &Path,
) -> Option<Memory> {
    let (frontmatter, body) = split_frontmatter(text)?;
    let raw: RawFrontmatter = serde_yaml::from_str(frontmatter).ok()?;
    let id = raw.id?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    let body = body
        .strip_prefix("\r\n")
        .or_else(|| body.strip_prefix('\n'))
        .unwrap_or(body);
    let content = body.strip_suffix('\n').unwrap_or(body).to_string();
    let title = raw
        .title
        .as_deref()
        .map(normalize_title)
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| derive_title(&content));
    let mode = parse_mode(raw.mode.as_deref());
    let created_at = raw.created_at.unwrap_or(fallback_time);
    let updated_at = raw.updated_at.unwrap_or(created_at);
    let source_session_id = raw
        .source_session_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    Some(Memory {
        id,
        scope,
        scope_id: scope_id.to_string(),
        title,
        mode,
        file_path: file_path.to_string_lossy().to_string(),
        content,
        source_session_id,
        created_at,
        updated_at,
    })
}

fn render_memory(
    memory: &Memory,
    legacy_scope: Option<&str>,
    legacy_scope_id: Option<&str>,
) -> Result<String> {
    let frontmatter = FileFrontmatter {
        id: &memory.id,
        title: &memory.title,
        mode: memory.mode,
        created_at: memory.created_at,
        updated_at: memory.updated_at,
        source_session_id: memory.source_session_id.as_deref(),
        scope: legacy_scope,
        scope_id: legacy_scope_id,
    };
    let yaml = serde_yaml::to_string(&frontmatter)?;
    Ok(compose_markdown(&yaml, &memory.content))
}

async fn write_temp(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .await?;
    file.write_all(bytes).await?;
    file.sync_all().await?;
    Ok(())
}

async fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().context("记忆文件缺少父目录")?;
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("memory");
    let temp = dir.join(format!(".{name}.tmp-{}", new_id()));
    if let Err(error) = write_temp(&temp, bytes).await {
        let _ = tokio::fs::remove_file(&temp).await;
        return Err(error).with_context(|| format!("write memory file {}", path.display()));
    }
    if let Err(error) = tokio::fs::rename(&temp, path).await {
        let _ = tokio::fs::remove_file(&temp).await;
        return Err(error).with_context(|| format!("replace memory file {}", path.display()));
    }
    Ok(())
}

async fn check_root(root: &Path, create: bool) -> Result<Option<PathBuf>> {
    match tokio::fs::symlink_metadata(root).await {
        Ok(meta) => {
            ensure!(!meta.file_type().is_symlink(), "记忆目录不能是符号链接");
            ensure!(meta.is_dir(), "记忆目录不是文件夹");
            let canonical = tokio::fs::canonicalize(root)
                .await
                .with_context(|| format!("canonicalize memory root {}", root.display()))?;
            Ok(Some(canonical))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if !create {
                return Ok(None);
            }
            tokio::fs::create_dir_all(root)
                .await
                .with_context(|| format!("create memory root {}", root.display()))?;
            let meta = tokio::fs::symlink_metadata(root).await?;
            ensure!(!meta.file_type().is_symlink(), "记忆目录不能是符号链接");
            ensure!(meta.is_dir(), "记忆目录不是文件夹");
            Ok(Some(tokio::fs::canonicalize(root).await?))
        }
        Err(error) => Err(error).with_context(|| format!("inspect memory root {}", root.display())),
    }
}

/// Resolve a scope directory, creating it when requested. Every component
/// below `<AGENTA_HOME>/memory` is checked for symlinks and the canonical
/// result must stay inside the canonical root.
async fn resolve_scope_dir(
    store: &Store,
    scope: MemoryScope,
    scope_id: &str,
    create: bool,
) -> Result<Option<(PathBuf, PathBuf)>> {
    ensure!(
        scope == MemoryScope::Global || scope_id_is_safe(scope_id),
        "记忆作用域 ID 非法"
    );
    let root = memory_root(store);
    let Some(canonical_root) = check_root(&root, create).await? else {
        return Ok(None);
    };
    let components: Vec<&str> = match scope {
        MemoryScope::Global => vec!["global"],
        MemoryScope::Project => vec!["projects", scope_id],
        MemoryScope::Todo => vec!["todos", scope_id],
    };
    let mut current = canonical_root.clone();
    for component in components {
        current.push(component);
        match tokio::fs::symlink_metadata(&current).await {
            Ok(meta) => {
                ensure!(!meta.file_type().is_symlink(), "记忆目录不能是符号链接");
                ensure!(meta.is_dir(), "记忆路径不是文件夹");
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                match tokio::fs::create_dir(&current).await {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                        let meta = tokio::fs::symlink_metadata(&current).await?;
                        ensure!(!meta.file_type().is_symlink(), "记忆目录不能是符号链接");
                        ensure!(meta.is_dir(), "记忆路径不是文件夹");
                    }
                    Err(error) => {
                        return Err(error).with_context(|| {
                            format!("create memory directory {}", current.display())
                        })
                    }
                }
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("inspect memory directory {}", current.display()))
            }
        }
    }
    let canonical = tokio::fs::canonicalize(&current).await?;
    ensure!(
        canonical.starts_with(&canonical_root),
        "记忆目录超出允许范围"
    );
    Ok(Some((canonical_root, canonical)))
}

async fn list_scope_ids(store: &Store, scope: MemoryScope) -> Result<Vec<String>> {
    let parent_name = match scope {
        MemoryScope::Project => "projects",
        MemoryScope::Todo => "todos",
        _ => return Ok(Vec::new()),
    };
    let root = memory_root(store);
    let Some(canonical_root) = check_root(&root, false).await? else {
        return Ok(Vec::new());
    };
    let parent = canonical_root.join(parent_name);
    match tokio::fs::symlink_metadata(&parent).await {
        Ok(meta) => {
            ensure!(!meta.file_type().is_symlink(), "记忆目录不能是符号链接");
            ensure!(meta.is_dir(), "记忆路径不是文件夹");
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    }
    let mut ids = Vec::new();
    let mut entries = tokio::fs::read_dir(&parent).await?;
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !scope_id_is_safe(name) {
            continue;
        }
        let meta = match tokio::fs::symlink_metadata(entry.path()).await {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            tracing::warn!(path = %entry.path().display(), "skip symlinked memory directory");
            continue;
        }
        if meta.is_dir() {
            ids.push(name.to_string());
        }
    }
    ids.sort();
    Ok(ids)
}

fn modified_stamp(meta: &std::fs::Metadata) -> Option<(u64, u32)> {
    let modified = meta.modified().ok()?;
    let duration = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some((duration.as_secs(), duration.subsec_nanos()))
}

fn fallback_time(meta: &std::fs::Metadata) -> DateTime<Utc> {
    match modified_stamp(meta) {
        Some((secs, _)) => {
            DateTime::from_timestamp_millis((secs as i64).saturating_mul(1000)).unwrap_or_default()
        }
        None => DateTime::from_timestamp_millis(0).unwrap_or_default(),
    }
}

fn cache_lookup(store: &Store, path: &Path) -> Option<CachedFile> {
    let cache = store
        .memory
        .cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.get(path).cloned()
}

fn cache_store(store: &Store, path: PathBuf, file: CachedFile) {
    let mut cache = store
        .memory
        .cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.insert(path, file);
}

fn invalidate_cache(store: &Store, path: &Path) {
    let mut cache = store
        .memory
        .cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.remove(path);
}

fn prune_cache(store: &Store, dir: &Path, seen: &HashSet<PathBuf>) {
    let mut cache = store
        .memory
        .cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.retain(|path, _| !path.starts_with(dir) || seen.contains(path));
}

async fn scan_dir(
    store: &Store,
    root: &Path,
    dir: &Path,
    scope: MemoryScope,
    scope_id: &str,
) -> Result<Vec<Memory>> {
    let mut memories = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut entries = match tokio::fs::read_dir(dir).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            prune_cache(store, dir, &seen);
            return Ok(Vec::new());
        }
        Err(error) => {
            return Err(error).with_context(|| format!("read memory directory {}", dir.display()))
        }
    };
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with('.')
            || name == "index.md"
            || entry.path().extension().and_then(|ext| ext.to_str()) != Some("md")
        {
            continue;
        }
        let path = entry.path();
        let meta = match tokio::fs::symlink_metadata(&path).await {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            tracing::warn!(path = %path.display(), "skip symlinked memory file");
            continue;
        }
        if !meta.is_file() {
            continue;
        }
        let canonical = match tokio::fs::canonicalize(&path).await {
            Ok(path) => path,
            Err(_) => continue,
        };
        if !canonical.starts_with(root) {
            tracing::warn!(path = %canonical.display(), "skip memory file outside root");
            continue;
        }
        seen.insert(canonical.clone());
        let stamp = modified_stamp(&meta);
        let len = meta.len();
        if let Some(cached) = cache_lookup(store, &canonical) {
            if cached.modified == stamp && cached.len == len {
                if let Some(memory) = cached.memory {
                    memories.push(memory);
                }
                continue;
            }
        }
        let bytes = match tokio::fs::read(&canonical).await {
            Ok(bytes) => bytes,
            Err(_) => continue,
        };
        let parsed = match std::str::from_utf8(&bytes) {
            Ok(text) => parse_memory_file(text, fallback_time(&meta), scope, scope_id, &canonical),
            Err(_) => None,
        };
        cache_store(
            store,
            canonical,
            CachedFile {
                modified: stamp,
                len,
                memory: parsed.clone(),
            },
        );
        if let Some(memory) = parsed {
            memories.push(memory);
        }
    }
    prune_cache(store, dir, &seen);
    memories.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| right.id.cmp(&left.id))
    });
    Ok(memories)
}

pub(super) async fn list_scope_unlocked(
    store: &Store,
    scope: MemoryScope,
    scope_id: &str,
) -> Result<Vec<Memory>> {
    let Some((root, dir)) = resolve_scope_dir(store, scope, scope_id, false).await? else {
        return Ok(Vec::new());
    };
    scan_dir(store, &root, &dir, scope, scope_id).await
}

pub(super) async fn all_unlocked(store: &Store) -> Result<Vec<Memory>> {
    let mut memories = list_scope_unlocked(store, MemoryScope::Global, GLOBAL_SCOPE_ID).await?;
    for scope in [MemoryScope::Project, MemoryScope::Todo] {
        for scope_id in list_scope_ids(store, scope).await? {
            memories.extend(list_scope_unlocked(store, scope, &scope_id).await?);
        }
    }
    memories.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| right.id.cmp(&left.id))
    });
    Ok(memories)
}

fn filename_matches_short_id(name: &str, short: &str) -> bool {
    let Some(stem) = name.strip_suffix(".md") else {
        return false;
    };
    let Some((_, tail)) = stem.rsplit_once("--") else {
        return false;
    };
    tail == short
        || tail
            .strip_prefix(short)
            .and_then(|rest| rest.strip_prefix('-'))
            .is_some_and(|suffix| {
                !suffix.is_empty() && suffix.chars().all(|ch| ch.is_ascii_digit())
            })
}

async fn parse_cached_file(
    store: &Store,
    canonical: &Path,
    meta: &std::fs::Metadata,
    scope: MemoryScope,
    scope_id: &str,
) -> Option<Memory> {
    let stamp = modified_stamp(meta);
    let len = meta.len();
    let bytes = tokio::fs::read(canonical).await.ok()?;
    let parsed = match std::str::from_utf8(&bytes) {
        Ok(text) => parse_memory_file(text, fallback_time(meta), scope, scope_id, canonical),
        Err(_) => None,
    };
    cache_store(
        store,
        canonical.to_path_buf(),
        CachedFile {
            modified: stamp,
            len,
            memory: parsed.clone(),
        },
    );
    parsed
}

async fn load_memory_at(
    store: &Store,
    root: &Path,
    path: &Path,
    scope: MemoryScope,
    scope_id: &str,
) -> Option<Memory> {
    let meta = tokio::fs::symlink_metadata(path).await.ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let canonical = tokio::fs::canonicalize(path).await.ok()?;
    if !canonical.starts_with(root) {
        return None;
    }
    if let Some(cached) = cache_lookup(store, &canonical) {
        if cached.modified == modified_stamp(&meta) && cached.len == meta.len() {
            return cached.memory;
        }
    }
    parse_cached_file(store, &canonical, &meta, scope, scope_id).await
}

async fn find_in_scope_dir(
    store: &Store,
    root: &Path,
    dir: &Path,
    scope: MemoryScope,
    scope_id: &str,
    id: &str,
) -> Result<Option<Memory>> {
    let short = short_id(id);
    let mut entries = match tokio::fs::read_dir(dir).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("read memory directory {}", dir.display()))
        }
    };
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with('.') || name == "index.md" || !filename_matches_short_id(name, &short) {
            continue;
        }
        if let Some(memory) = load_memory_at(store, root, &entry.path(), scope, scope_id).await {
            if memory.id == id {
                return Ok(Some(memory));
            }
        }
    }
    Ok(None)
}

/// Slow path for files renamed externally: read only frontmatter prefixes
/// until the matching id is found, never whole document bodies.
async fn find_in_scope_dir_by_frontmatter(
    store: &Store,
    root: &Path,
    dir: &Path,
    scope: MemoryScope,
    scope_id: &str,
    id: &str,
) -> Result<Option<Memory>> {
    let mut entries = match tokio::fs::read_dir(dir).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with('.')
            || name == "index.md"
            || entry.path().extension().and_then(|ext| ext.to_str()) != Some("md")
        {
            continue;
        }
        let path = entry.path();
        let meta = match tokio::fs::symlink_metadata(&path).await {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let canonical = match tokio::fs::canonicalize(&path).await {
            Ok(path) => path,
            Err(_) => continue,
        };
        if !canonical.starts_with(root) {
            continue;
        }
        if read_file_id(&canonical).await.as_deref() == Some(id) {
            if let Some(memory) = load_memory_at(store, root, &canonical, scope, scope_id).await {
                return Ok(Some(memory));
            }
        }
    }
    Ok(None)
}

pub(super) async fn get_unlocked(store: &Store, id: &str) -> Result<Option<Memory>> {
    let id = id.trim();
    if id.is_empty() {
        return Ok(None);
    }
    let root = memory_root(store);
    let Some(canonical_root) = check_root(&root, false).await? else {
        return Ok(None);
    };
    let mut dirs: Vec<(MemoryScope, String, PathBuf)> = Vec::new();
    if let Some((_, dir)) =
        resolve_scope_dir(store, MemoryScope::Global, GLOBAL_SCOPE_ID, false).await?
    {
        dirs.push((MemoryScope::Global, GLOBAL_SCOPE_ID.to_string(), dir));
    }
    for scope in [MemoryScope::Project, MemoryScope::Todo] {
        for scope_id in list_scope_ids(store, scope).await? {
            if let Some((_, dir)) = resolve_scope_dir(store, scope, &scope_id, false).await? {
                dirs.push((scope, scope_id, dir));
            }
        }
    }
    for (scope, scope_id, dir) in &dirs {
        if let Some(memory) =
            find_in_scope_dir(store, &canonical_root, dir, *scope, scope_id, id).await?
        {
            return Ok(Some(memory));
        }
    }
    for (scope, scope_id, dir) in &dirs {
        if let Some(memory) =
            find_in_scope_dir_by_frontmatter(store, &canonical_root, dir, *scope, scope_id, id)
                .await?
        {
            return Ok(Some(memory));
        }
    }
    Ok(None)
}

pub(super) async fn search_unlocked(
    store: &Store,
    scopes: &[(MemoryScope, String)],
    query: Option<&str>,
    limit: u32,
) -> Result<Vec<Memory>> {
    let limit = limit.clamp(1, 50) as usize;
    let needle = query
        .map(str::trim)
        .filter(|query| !query.is_empty())
        .map(str::to_lowercase);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (scope, scope_id) in scopes {
        let scope = *scope;
        let normalized = normalize_scope_id(scope, scope_id.as_str())?;
        for memory in list_scope_unlocked(store, scope, &normalized).await? {
            if !seen.insert(memory.id.clone()) {
                continue;
            }
            if let Some(needle) = &needle {
                let matches = memory.title.to_lowercase().contains(needle)
                    || memory.content.to_lowercase().contains(needle);
                if !matches {
                    continue;
                }
            }
            out.push(memory);
        }
    }
    out.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| right.id.cmp(&left.id))
    });
    out.truncate(limit);
    Ok(out)
}

struct Located {
    memory: Memory,
    path: PathBuf,
}

async fn find_unlocked(store: &Store, id: &str) -> Result<Option<Located>> {
    let Some(memory) = get_unlocked(store, id).await? else {
        return Ok(None);
    };
    let path = PathBuf::from(&memory.file_path);
    Ok(Some(Located { memory, path }))
}

/// Read only the frontmatter prefix so id/scope lookups do not pull large
/// on-demand handbooks into memory. Never follows symlinks and never requires
/// the whole buffered prefix (including partial body bytes) to be UTF-8.
async fn read_frontmatter_meta(path: &Path) -> Option<RawFrontmatter> {
    let meta = tokio::fs::symlink_metadata(path).await.ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let mut file = tokio::fs::File::open(path).await.ok()?;
    let mut data = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        if data.len() >= MAX_FRONTMATTER_BYTES {
            return None;
        }
        let read = file.read(&mut chunk).await.ok()?;
        if read > 0 {
            data.extend_from_slice(&chunk[..read]);
        }
        if let Some((start, end, _)) = frontmatter_bounds(&data) {
            let frontmatter = std::str::from_utf8(&data[start..end]).ok()?;
            return serde_yaml::from_str(frontmatter).ok();
        }
        if read == 0 {
            return None;
        }
    }
}

async fn read_file_id(path: &Path) -> Option<String> {
    let raw = read_frontmatter_meta(path).await?;
    raw.id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
}

async fn occupied_by_other(path: &Path, id: &str) -> Result<bool> {
    match tokio::fs::symlink_metadata(path).await {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Ok(true);
            }
            match read_file_id(path).await {
                Some(existing) => Ok(existing != id),
                None => Ok(true),
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

async fn resolve_memory_path(dir: &Path, id: &str, title: &str) -> Result<PathBuf> {
    let slug = slugify(title);
    let compact = compact_id(id);
    let base = if compact.is_empty() {
        short_id(id)
    } else {
        compact
    };
    let mut shorts = vec![short_id(id)];
    for length in [12usize, 16, 24, 48] {
        if base.len() > length {
            let candidate: String = base.chars().take(length).collect();
            if !shorts.contains(&candidate) {
                shorts.push(candidate);
            }
        }
    }
    if !shorts.contains(&base) {
        shorts.push(base);
    }
    for short in &shorts {
        let path = dir.join(format!("{slug}--{short}.md"));
        if !occupied_by_other(&path, id).await? {
            return Ok(path);
        }
    }
    let short = &shorts[0];
    for suffix in 2..10_000u32 {
        let path = dir.join(format!("{slug}--{short}-{suffix}.md"));
        if !occupied_by_other(&path, id).await? {
            return Ok(path);
        }
    }
    bail!("无法为记忆分配文件名")
}

async fn write_memory_at_unlocked(
    store: &Store,
    mut memory: Memory,
    path: &Path,
    legacy_scope: Option<&str>,
    legacy_scope_id: Option<&str>,
) -> Result<Memory> {
    let rendered = render_memory(&memory, legacy_scope, legacy_scope_id)?;
    write_atomic(path, rendered.as_bytes()).await?;
    let canonical = tokio::fs::canonicalize(path).await?;
    memory.file_path = canonical.to_string_lossy().to_string();
    invalidate_cache(store, &canonical);
    Ok(memory)
}

async fn write_memory_unlocked(
    store: &Store,
    memory: Memory,
    dir: &Path,
    legacy_scope: Option<&str>,
    legacy_scope_id: Option<&str>,
) -> Result<Memory> {
    let path = resolve_memory_path(dir, &memory.id, &memory.title).await?;
    write_memory_at_unlocked(store, memory, &path, legacy_scope, legacy_scope_id).await
}

#[cfg(test)]
thread_local! {
    static FAIL_NEXT_INDEX_WRITE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub(super) fn fail_next_index_write() {
    FAIL_NEXT_INDEX_WRITE.with(|flag| flag.set(true));
}

#[cfg(test)]
fn take_injected_index_write_failure() -> bool {
    FAIL_NEXT_INDEX_WRITE.with(|flag| flag.replace(false))
}

/// Whether two paths refer to the same file. Case-insensitive volumes can
/// expose the same inode under different spellings, so path equality alone
/// must never decide that a rename is a cross-file move.
pub(super) async fn same_file_identity(first: &Path, second: &Path) -> bool {
    if first == second {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let (Ok(first_meta), Ok(second_meta)) = (
            tokio::fs::symlink_metadata(first).await,
            tokio::fs::symlink_metadata(second).await,
        ) else {
            return false;
        };
        first_meta.dev() == second_meta.dev() && first_meta.ino() == second_meta.ino()
    }
    #[cfg(not(unix))]
    {
        match (
            tokio::fs::canonicalize(first).await,
            tokio::fs::canonicalize(second).await,
        ) {
            (Ok(first), Ok(second)) => first == second,
            _ => false,
        }
    }
}

enum IndexSnapshot {
    Missing,
    File(Vec<u8>),
}

async fn ensure_index_replaceable(dir: &Path) -> Result<()> {
    let path = dir.join("index.md");
    match tokio::fs::symlink_metadata(&path).await {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => Ok(()),
        Ok(_) => bail!("记忆索引路径不是可替换文件: {}", path.display()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

async fn snapshot_index(dir: &Path) -> Result<IndexSnapshot> {
    let path = dir.join("index.md");
    match tokio::fs::symlink_metadata(&path).await {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {
            Ok(IndexSnapshot::File(tokio::fs::read(&path).await?))
        }
        Ok(_) => bail!("记忆索引路径不是可替换文件: {}", path.display()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(IndexSnapshot::Missing),
        Err(error) => Err(error.into()),
    }
}

async fn restore_index(dir: &Path, snapshot: &IndexSnapshot) {
    let path = dir.join("index.md");
    match snapshot {
        IndexSnapshot::File(bytes) => {
            if let Err(error) = write_atomic(&path, bytes).await {
                tracing::warn!(path = %path.display(), %error, "failed to restore memory index");
            }
        }
        IndexSnapshot::Missing => {
            if let Err(error) = tokio::fs::remove_file(&path).await {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(path = %path.display(), %error, "failed to clear memory index");
                }
            }
        }
    }
}

pub(super) struct PendingMove {
    old_path: PathBuf,
    staged_old: PathBuf,
    target_path: PathBuf,
    backup: Option<PathBuf>,
}

impl PendingMove {
    async fn commit(self, store: &Store) {
        invalidate_cache(store, &self.old_path);
        if let Err(error) = tokio::fs::remove_file(&self.staged_old).await {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(
                    path = %self.staged_old.display(),
                    %error,
                    "failed to remove staged memory file"
                );
            }
        }
        if let Some(backup) = self.backup.as_deref() {
            if let Err(error) = tokio::fs::remove_file(backup).await {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(
                        path = %backup.display(),
                        %error,
                        "failed to remove memory rollback backup"
                    );
                }
            }
        }
        invalidate_cache(store, &self.target_path);
    }

    async fn rollback(self, store: &Store) {
        invalidate_cache(store, &self.target_path);
        let _ = tokio::fs::remove_file(&self.target_path).await;
        if let Some(backup) = self.backup.as_deref() {
            if let Err(error) = tokio::fs::rename(backup, &self.target_path).await {
                tracing::warn!(path = %self.target_path.display(), %error, "failed to restore memory target backup");
            }
        }
        if let Err(error) = tokio::fs::rename(&self.staged_old, &self.old_path).await {
            tracing::warn!(path = %self.old_path.display(), %error, "failed to restore staged memory file");
        }
        invalidate_cache(store, &self.old_path);
        invalidate_cache(store, &self.target_path);
    }
}

/// Publish an update that may rename or move the file. Same-file aliases are
/// updated in place. Real moves stage the source in its own directory, stage
/// any existing target, and keep the staged state alive until the caller
/// commits the move after rebuilding indexes; any failure rolls everything
/// back so a rejected operation never leaves a second readable copy.
pub(super) async fn relocate_memory_unlocked(
    store: &Store,
    memory: Memory,
    old_path: &Path,
    dir: &Path,
) -> Result<(Memory, Option<PendingMove>)> {
    let target_path = resolve_memory_path(dir, &memory.id, &memory.title).await?;
    if same_file_identity(old_path, &target_path).await {
        let saved = write_memory_at_unlocked(store, memory, &target_path, None, None).await?;
        invalidate_cache(store, old_path);
        return Ok((saved, None));
    }
    let old_dir = old_path.parent().context("记忆文件缺少父目录")?;
    ensure_index_replaceable(dir).await?;
    if old_dir != dir {
        ensure_index_replaceable(old_dir).await?;
    }
    let backup_path = dir.join(format!(".agenta-rollback-{}", new_id()));
    let backup = match tokio::fs::symlink_metadata(&target_path).await {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                bail!("目标记忆文件不可用");
            }
            tokio::fs::rename(&target_path, &backup_path)
                .await
                .with_context(|| format!("stage existing memory file {}", target_path.display()))?;
            Some(backup_path)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let staged_old = old_dir.join(format!(".agenta-move-{}", new_id()));
    if let Err(error) = tokio::fs::rename(old_path, &staged_old).await {
        if let Some(backup) = backup.as_deref() {
            let _ = tokio::fs::rename(backup, &target_path).await;
        }
        return Err(error).with_context(|| format!("stage source memory {}", old_path.display()));
    }
    invalidate_cache(store, old_path);
    let saved = match write_memory_at_unlocked(store, memory, &target_path, None, None).await {
        Ok(saved) => saved,
        Err(error) => {
            if let Err(restore_error) = tokio::fs::rename(&staged_old, old_path).await {
                tracing::warn!(path = %old_path.display(), %restore_error, "failed to restore staged memory file");
            }
            if let Some(backup) = backup.as_deref() {
                let _ = tokio::fs::rename(backup, &target_path).await;
            }
            invalidate_cache(store, old_path);
            return Err(error);
        }
    };
    Ok((
        saved,
        Some(PendingMove {
            old_path: old_path.to_path_buf(),
            staged_old,
            target_path,
            backup,
        }),
    ))
}

fn render_index(scope: MemoryScope, memories: &[Memory]) -> String {
    let label = match scope {
        MemoryScope::Global => "全局",
        MemoryScope::Project => "项目",
        MemoryScope::Todo => "Todo",
    };
    let mut out = format!("# {label}记忆索引\n\n> 由 Agenta 自动生成，请勿手动编辑。\n\n");
    for memory in memories {
        let file = Path::new(&memory.file_path)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("");
        let mode = match memory.mode {
            MemoryMode::Always => "always",
            MemoryMode::OnDemand => "on_demand",
        };
        out.push_str(&format!(
            "- [{mode}] {} · `{file}` · id=`{}` · updatedAt=`{}`\n",
            memory.title,
            memory.id,
            memory
                .updated_at
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        ));
    }
    out
}

async fn rebuild_index_unlocked(
    store: &Store,
    scope: MemoryScope,
    scope_id: &str,
    root: &Path,
    dir: &Path,
) -> Result<()> {
    #[cfg(test)]
    if take_injected_index_write_failure() {
        bail!("injected memory index write failure");
    }
    let memories = scan_dir(store, root, dir, scope, scope_id).await?;
    let text = render_index(scope, &memories);
    write_atomic(&dir.join("index.md"), text.as_bytes()).await?;
    Ok(())
}

async fn existing_memory_ids_in_dir(dir: &Path) -> Result<HashSet<String>> {
    let mut ids = HashSet::new();
    let mut entries = match tokio::fs::read_dir(dir).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(ids),
        Err(error) => return Err(error.into()),
    };
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with('.')
            || name == "index.md"
            || entry.path().extension().and_then(|ext| ext.to_str()) != Some("md")
        {
            continue;
        }
        let meta = match tokio::fs::symlink_metadata(entry.path()).await {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        if let Some(id) = read_file_id(&entry.path()).await {
            ids.insert(id);
        }
    }
    Ok(ids)
}

pub(super) async fn add_unlocked(
    store: &Store,
    params: AddMemoryParams,
    now: DateTime<Utc>,
) -> Result<Memory> {
    let AddMemoryParams {
        scope,
        scope_id: requested_scope_id,
        title: requested_title,
        mode: requested_mode,
        content,
    } = params;
    let scope_id = normalize_scope_id(scope, &requested_scope_id)?;
    // Preserve the user's Markdown verbatim; only reject blank bodies.
    ensure!(!content.trim().is_empty(), "记忆内容不能为空");
    let title = match requested_title.as_deref().map(normalize_title) {
        Some(title) if !title.is_empty() => title,
        _ => derive_title(&content),
    };
    let mode = requested_mode.unwrap_or_default();
    let Some((root, dir)) = resolve_scope_dir(store, scope, &scope_id, true).await? else {
        bail!("无法创建记忆目录");
    };
    let existing = scan_dir(store, &root, &dir, scope, &scope_id).await?;
    ensure!(
        !existing.iter().any(|memory| memory.content == content),
        "该作用域下已存在相同内容的记忆"
    );
    let index_snapshot = snapshot_index(&dir).await?;
    let memory = Memory {
        id: new_id(),
        scope,
        scope_id: scope_id.clone(),
        title,
        mode,
        file_path: String::new(),
        content,
        source_session_id: None,
        created_at: now,
        updated_at: now,
    };
    let memory = write_memory_unlocked(store, memory, &dir, None, None).await?;
    if let Err(error) = rebuild_index_unlocked(store, scope, &scope_id, &root, &dir).await {
        let path = PathBuf::from(&memory.file_path);
        let _ = tokio::fs::remove_file(&path).await;
        invalidate_cache(store, &path);
        restore_index(&dir, &index_snapshot).await;
        return Err(error);
    }
    Ok(memory)
}

pub(super) async fn remember_unlocked(
    store: &Store,
    scope: MemoryScope,
    scope_id: &str,
    content: &str,
    source_session_id: Option<&str>,
    now: DateTime<Utc>,
) -> Result<Memory> {
    let scope_id = normalize_scope_id(scope, scope_id)?;
    let content = content.trim().to_string();
    ensure!(!content.is_empty(), "记忆内容不能为空");
    let source_session_id = source_session_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let Some((root, dir)) = resolve_scope_dir(store, scope, &scope_id, true).await? else {
        bail!("无法创建记忆目录");
    };
    let existing = scan_dir(store, &root, &dir, scope, &scope_id).await?;
    if let Some(mut memory) = existing
        .into_iter()
        .find(|memory| memory.content == content)
    {
        let old_path = PathBuf::from(&memory.file_path);
        let original = memory.clone();
        let index_snapshot = snapshot_index(&dir).await?;
        memory.updated_at = now;
        if source_session_id.is_some() {
            memory.source_session_id = source_session_id;
        }
        let (memory, pending) = relocate_memory_unlocked(store, memory, &old_path, &dir).await?;
        match rebuild_index_unlocked(store, scope, &scope_id, &root, &dir).await {
            Ok(()) => {
                if let Some(pending) = pending {
                    pending.commit(store).await;
                }
                return Ok(memory);
            }
            Err(error) => {
                if let Some(pending) = pending {
                    pending.rollback(store).await;
                } else {
                    let _ = write_memory_at_unlocked(store, original, &old_path, None, None).await;
                }
                restore_index(&dir, &index_snapshot).await;
                return Err(error);
            }
        }
    }
    let index_snapshot = snapshot_index(&dir).await?;
    let memory = Memory {
        id: new_id(),
        scope,
        scope_id: scope_id.clone(),
        title: derive_title(&content),
        mode: MemoryMode::OnDemand,
        file_path: String::new(),
        content,
        source_session_id,
        created_at: now,
        updated_at: now,
    };
    let memory = write_memory_unlocked(store, memory, &dir, None, None).await?;
    if let Err(error) = rebuild_index_unlocked(store, scope, &scope_id, &root, &dir).await {
        let path = PathBuf::from(&memory.file_path);
        let _ = tokio::fs::remove_file(&path).await;
        invalidate_cache(store, &path);
        restore_index(&dir, &index_snapshot).await;
        return Err(error);
    }
    Ok(memory)
}

pub(super) async fn update_unlocked(
    store: &Store,
    params: UpdateMemoryParams,
    now: DateTime<Utc>,
) -> Result<Option<Memory>> {
    let UpdateMemoryParams {
        id,
        title: requested_title,
        mode: requested_mode,
        content,
        scope: requested_scope,
        scope_id: requested_scope_id,
    } = params;
    let Some(located) = find_unlocked(store, &id).await? else {
        return Ok(None);
    };
    let existing = located.memory;
    // Preserve the user's Markdown verbatim; only reject blank bodies.
    ensure!(!content.trim().is_empty(), "记忆内容不能为空");
    let next_scope = requested_scope.unwrap_or(existing.scope);
    let next_scope_id = if next_scope == MemoryScope::Global {
        GLOBAL_SCOPE_ID.to_string()
    } else if let Some(requested) = requested_scope_id.as_deref() {
        normalize_scope_id(next_scope, requested)?
    } else if requested_scope.is_none() || next_scope == existing.scope {
        normalize_scope_id(next_scope, &existing.scope_id)?
    } else {
        bail!("切换记忆作用域时必须提供目标 ID");
    };
    let title = match requested_title.as_deref().map(normalize_title) {
        Some(title) if !title.is_empty() => title,
        Some(_) => derive_title(&content),
        None => existing.title.clone(),
    };
    let mode = requested_mode.unwrap_or(existing.mode);
    let Some((root, dir)) = resolve_scope_dir(store, next_scope, &next_scope_id, true).await?
    else {
        bail!("无法创建记忆目录");
    };
    let target_memories = scan_dir(store, &root, &dir, next_scope, &next_scope_id).await?;
    ensure!(
        !target_memories
            .iter()
            .any(|memory| memory.id != existing.id && memory.content == content),
        "该作用域下已存在相同内容的记忆"
    );
    let old_path = PathBuf::from(&existing.file_path);
    let old_dir = old_path.parent().map(Path::to_path_buf);
    let old_scope = existing.scope;
    let old_scope_id = existing.scope_id.clone();
    let old_dir_changed = old_dir.as_deref() != Some(dir.as_path())
        || old_scope != next_scope
        || old_scope_id != next_scope_id;
    let target_index = snapshot_index(&dir).await?;
    let old_index = if old_dir_changed {
        match old_dir.as_deref() {
            Some(old_dir) => Some(snapshot_index(old_dir).await?),
            None => None,
        }
    } else {
        None
    };
    let original = existing.clone();
    let next = Memory {
        id: existing.id.clone(),
        scope: next_scope,
        scope_id: next_scope_id.clone(),
        title,
        mode,
        file_path: String::new(),
        content,
        source_session_id: existing.source_session_id.clone(),
        created_at: existing.created_at,
        updated_at: now,
    };
    let (saved, pending) = relocate_memory_unlocked(store, next, &old_path, &dir).await?;
    let index_result: Result<()> = async {
        rebuild_index_unlocked(store, next_scope, &next_scope_id, &root, &dir).await?;
        if old_dir_changed {
            if let Some(old_dir) = old_dir.as_deref() {
                if let Ok(meta) = tokio::fs::symlink_metadata(old_dir).await {
                    if meta.is_dir() && !meta.file_type().is_symlink() {
                        let old_root = check_root(&memory_root(store), false)
                            .await?
                            .unwrap_or_else(|| root.clone());
                        let old_dir_canon = tokio::fs::canonicalize(old_dir)
                            .await
                            .unwrap_or_else(|_| old_dir.to_path_buf());
                        ensure!(old_dir_canon.starts_with(&old_root), "记忆目录超出允许范围");
                        rebuild_index_unlocked(
                            store,
                            old_scope,
                            &old_scope_id,
                            &old_root,
                            &old_dir_canon,
                        )
                        .await?;
                    }
                }
            }
        }
        Ok::<(), anyhow::Error>(())
    }
    .await;
    match index_result {
        Ok(()) => {
            if let Some(pending) = pending {
                pending.commit(store).await;
            }
            Ok(Some(saved))
        }
        Err(error) => {
            if let Some(pending) = pending {
                pending.rollback(store).await;
            } else {
                let _ = write_memory_at_unlocked(store, original, &old_path, None, None).await;
            }
            restore_index(&dir, &target_index).await;
            if let (Some(old_dir), Some(old_index)) = (old_dir.as_deref(), old_index.as_ref()) {
                restore_index(old_dir, old_index).await;
            }
            Err(error)
        }
    }
}

pub(super) async fn delete_unlocked(store: &Store, id: &str) -> Result<bool> {
    let Some(located) = find_unlocked(store, id).await? else {
        return Ok(false);
    };
    let path = located.path;
    let memory = located.memory;
    let Some(dir) = path.parent().map(Path::to_path_buf) else {
        return Ok(false);
    };
    let index_snapshot = snapshot_index(&dir).await?;
    match tokio::fs::remove_file(&path).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => {
            return Err(error).with_context(|| format!("remove memory {}", path.display()))
        }
    }
    invalidate_cache(store, &path);
    if let Ok(meta) = tokio::fs::symlink_metadata(&dir).await {
        if meta.is_dir() && !meta.file_type().is_symlink() {
            if let Some(root) = check_root(&memory_root(store), false).await? {
                let dir_canon = tokio::fs::canonicalize(&dir)
                    .await
                    .unwrap_or_else(|_| dir.clone());
                if dir_canon.starts_with(&root) {
                    if let Err(error) = rebuild_index_unlocked(
                        store,
                        memory.scope,
                        &memory.scope_id,
                        &root,
                        &dir_canon,
                    )
                    .await
                    {
                        if let Err(restore_error) =
                            write_memory_at_unlocked(store, memory, &path, None, None).await
                        {
                            tracing::warn!(
                                path = %path.display(),
                                %restore_error,
                                "failed to restore memory after index failure"
                            );
                        }
                        restore_index(&dir_canon, &index_snapshot).await;
                        return Err(error);
                    }
                }
            }
        }
    }
    Ok(true)
}

pub(super) async fn delete_for_scope_unlocked(
    store: &Store,
    scope: MemoryScope,
    scope_id: &str,
) -> Result<u64> {
    let scope_id = normalize_scope_id(scope, scope_id)?;
    let Some((root, dir)) = resolve_scope_dir(store, scope, &scope_id, false).await? else {
        return Ok(0);
    };
    ensure!(dir.starts_with(&root), "记忆目录超出允许范围");
    let mut count = 0u64;
    if let Ok(mut entries) = tokio::fs::read_dir(&dir).await {
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if name.starts_with('.')
                || name == "index.md"
                || entry.path().extension().and_then(|ext| ext.to_str()) != Some("md")
            {
                continue;
            }
            let meta = match tokio::fs::symlink_metadata(entry.path()).await {
                Ok(meta) => meta,
                Err(_) => continue,
            };
            if meta.is_file() && !meta.file_type().is_symlink() {
                count += 1;
            }
        }
    }
    {
        let mut cache = store
            .memory
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.retain(|path, _| !path.starts_with(&dir));
    }
    match tokio::fs::remove_dir_all(&dir).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(error).with_context(|| format!("remove memory scope {}", dir.display()))
        }
    }
    Ok(count)
}

pub(super) async fn clear_unlocked(store: &Store) -> Result<()> {
    let root = memory_root(store);
    match tokio::fs::symlink_metadata(&root).await {
        Ok(meta) => {
            ensure!(!meta.file_type().is_symlink(), "记忆目录不能是符号链接");
            if meta.is_dir() {
                tokio::fs::remove_dir_all(&root)
                    .await
                    .with_context(|| format!("clear memory root {}", root.display()))?;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let mut cache = store
        .memory
        .cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.clear();
    Ok(())
}

pub(super) async fn referenced_by_session_unlocked(
    store: &Store,
    session_id: &str,
) -> Result<bool> {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return Ok(false);
    }
    let root = memory_root(store);
    let Some(canonical_root) = check_root(&root, false).await? else {
        return Ok(false);
    };
    let mut dirs = Vec::new();
    if let Some((_, dir)) =
        resolve_scope_dir(store, MemoryScope::Global, GLOBAL_SCOPE_ID, false).await?
    {
        dirs.push(dir);
    }
    for scope in [MemoryScope::Project, MemoryScope::Todo] {
        for scope_id in list_scope_ids(store, scope).await? {
            if let Some((_, dir)) = resolve_scope_dir(store, scope, &scope_id, false).await? {
                dirs.push(dir);
            }
        }
    }
    for dir in dirs {
        let mut entries = match tokio::fs::read_dir(&dir).await {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if name.starts_with('.')
                || name == "index.md"
                || entry.path().extension().and_then(|ext| ext.to_str()) != Some("md")
            {
                continue;
            }
            let path = entry.path();
            let meta = match tokio::fs::symlink_metadata(&path).await {
                Ok(meta) => meta,
                Err(_) => continue,
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let canonical = match tokio::fs::canonicalize(&path).await {
                Ok(path) => path,
                Err(_) => continue,
            };
            if !canonical.starts_with(&canonical_root) {
                continue;
            }
            if let Some(raw) = read_frontmatter_meta(&canonical).await {
                if raw
                    .source_session_id
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|source| source == session_id)
                {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

async fn collect_markdown_files(dir: &Path) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    let meta = match tokio::fs::symlink_metadata(dir).await {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(files),
        Err(error) => return Err(error.into()),
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Ok(files);
    }
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let mut entries = match tokio::fs::read_dir(&current).await {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if name.starts_with('.') || name == "index.md" {
                continue;
            }
            let path = entry.path();
            let meta = match tokio::fs::symlink_metadata(&path).await {
                Ok(meta) => meta,
                Err(_) => continue,
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() && path.extension().and_then(|ext| ext.to_str()) == Some("md")
            {
                files.push(path);
            }
        }
    }
    files.sort();
    Ok(files)
}

pub(super) async fn legacy_count_unlocked(store: &Store) -> Result<usize> {
    let root = memory_root(store);
    let Some(canonical_root) = check_root(&root, false).await? else {
        return Ok(0);
    };
    let legacy = canonical_root.join("_legacy");
    Ok(collect_markdown_files(&legacy).await?.len())
}

async fn ensure_child_dir(parent: &Path, child: &str) -> Result<PathBuf> {
    ensure!(scope_id_is_safe(child), "记忆目录名非法");
    let path = parent.join(child);
    match tokio::fs::symlink_metadata(&path).await {
        Ok(meta) => {
            ensure!(!meta.file_type().is_symlink(), "记忆目录不能是符号链接");
            ensure!(meta.is_dir(), "记忆路径不是文件夹");
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            tokio::fs::create_dir(&path).await?;
        }
        Err(error) => return Err(error.into()),
    }
    Ok(path)
}

async fn write_legacy_unlocked(
    store: &Store,
    dir: &Path,
    id: &str,
    title: &str,
    content: &str,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    source_session_id: Option<&str>,
    raw_scope: &str,
    raw_scope_id: &str,
) -> Result<()> {
    let path = resolve_memory_path(dir, id, title).await?;
    let frontmatter = FileFrontmatter {
        id,
        title,
        mode: MemoryMode::OnDemand,
        created_at,
        updated_at,
        source_session_id,
        scope: Some(raw_scope),
        scope_id: Some(raw_scope_id),
    };
    let yaml = serde_yaml::to_string(&frontmatter)?;
    let text = compose_markdown(&yaml, content);
    write_atomic(&path, text.as_bytes()).await?;
    let canonical = tokio::fs::canonicalize(&path).await?;
    invalidate_cache(store, &canonical);
    Ok(())
}

async fn rebuild_legacy_index_unlocked(legacy_dir: &Path) -> Result<()> {
    let files = collect_markdown_files(legacy_dir).await?;
    if files.is_empty() {
        return Ok(());
    }
    let mut out = String::from(
        "# 旧版记忆归档\n\n> 旧版 Agent / 小组记忆已归档于此，只读保留，不再注入会话。\n\n",
    );
    for path in &files {
        let relative = path
            .strip_prefix(legacy_dir)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");
        let parsed = read_frontmatter_meta(path).await.map(|raw| {
            let title = raw
                .title
                .map(|title| normalize_title(&title))
                .filter(|title| !title.is_empty())
                .unwrap_or_else(|| relative.clone());
            let label = match (raw.scope.as_deref(), raw.scope_id.as_deref()) {
                (Some(scope), Some(scope_id)) if !scope_id.is_empty() => {
                    format!("{scope}:{scope_id}")
                }
                (Some(scope), _) => scope.to_string(),
                _ => "legacy".to_string(),
            };
            (title, label)
        });
        let (title, label) = parsed.unwrap_or_else(|| (relative.clone(), "legacy".to_string()));
        out.push_str(&format!("- [{label}] {title} · `{relative}`\n"));
    }
    write_atomic(&legacy_dir.join("index.md"), out.as_bytes()).await?;
    Ok(())
}

pub(super) async fn migrate_unlocked(store: &Store) -> Result<()> {
    let version: Option<String> =
        sqlx::query_scalar("SELECT value FROM meta WHERE key = 'memory_store_version'")
            .fetch_optional(store.pool())
            .await?;
    if version
        .and_then(|value| value.trim().parse::<u32>().ok())
        .is_some_and(|version| version >= 1)
    {
        return Ok(());
    }
    let rows = sqlx::query(
        "SELECT id, scope, scope_id, content, source_session_id, created_at, updated_at
         FROM memories ORDER BY created_at ASC, rowid ASC",
    )
    .fetch_all(store.pool())
    .await?;
    let root = memory_root(store);
    let mut touched: HashSet<(MemoryScope, String)> = HashSet::new();
    let mut existing_by_dir: HashMap<PathBuf, HashSet<String>> = HashMap::new();
    for row in rows {
        let id: String = row.try_get("id")?;
        let raw_scope: String = row.try_get("scope")?;
        let raw_scope_id: String = row.try_get("scope_id")?;
        // Keep the legacy body verbatim: indentation and trailing newlines
        // are part of the user's Markdown.
        let content: String = row.try_get::<String, _>("content")?;
        if content.is_empty() {
            continue;
        }
        let source_session_id: Option<String> = row.try_get("source_session_id")?;
        let source_session_id = source_session_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let created_at =
            DateTime::from_timestamp_millis(row.try_get("created_at")?).unwrap_or_default();
        let updated_at =
            DateTime::from_timestamp_millis(row.try_get("updated_at")?).unwrap_or_default();
        let title = derive_title(&content);
        let parsed_scope = match raw_scope.as_str() {
            "global" => Some((MemoryScope::Global, GLOBAL_SCOPE_ID.to_string())),
            "todo" if scope_id_is_safe(raw_scope_id.trim()) => {
                Some((MemoryScope::Todo, raw_scope_id.trim().to_string()))
            }
            "project" if scope_id_is_safe(raw_scope_id.trim()) => {
                Some((MemoryScope::Project, raw_scope_id.trim().to_string()))
            }
            _ => None,
        };
        if let Some((scope, scope_id)) = parsed_scope {
            let Some((_, dir)) = resolve_scope_dir(store, scope, &scope_id, true).await? else {
                bail!("无法创建记忆目录");
            };
            if !existing_by_dir.contains_key(&dir) {
                let ids = existing_memory_ids_in_dir(&dir).await?;
                existing_by_dir.insert(dir.clone(), ids);
            }
            if existing_by_dir
                .get(&dir)
                .is_some_and(|ids| ids.contains(&id))
            {
                touched.insert((scope, scope_id));
                continue;
            }
            let memory_id = id.clone();
            let memory = Memory {
                id,
                scope,
                scope_id: scope_id.clone(),
                title,
                mode: MemoryMode::OnDemand,
                file_path: String::new(),
                content,
                source_session_id,
                created_at,
                updated_at,
            };
            write_memory_unlocked(store, memory, &dir, None, None).await?;
            if let Some(ids) = existing_by_dir.get_mut(&dir) {
                ids.insert(memory_id);
            }
            touched.insert((scope, scope_id));
        } else {
            let canonical_root = check_root(&root, true).await?.context("无法创建记忆目录")?;
            let legacy_root = ensure_child_dir(&canonical_root, "_legacy").await?;
            let scope_component = slugify(&raw_scope);
            let scope_id_component = slugify(&raw_scope_id);
            let scope_dir = ensure_child_dir(&legacy_root, &scope_component).await?;
            let legacy_dir = ensure_child_dir(&scope_dir, &scope_id_component).await?;
            if !existing_by_dir.contains_key(&legacy_dir) {
                let ids = existing_memory_ids_in_dir(&legacy_dir).await?;
                existing_by_dir.insert(legacy_dir.clone(), ids);
            }
            if existing_by_dir
                .get(&legacy_dir)
                .is_some_and(|ids| ids.contains(&id))
            {
                continue;
            }
            write_legacy_unlocked(
                store,
                &legacy_dir,
                &id,
                &title,
                &content,
                created_at,
                updated_at,
                source_session_id.as_deref(),
                &raw_scope,
                &raw_scope_id,
            )
            .await?;
            if let Some(ids) = existing_by_dir.get_mut(&legacy_dir) {
                ids.insert(id);
            }
        }
    }
    for (scope, scope_id) in touched {
        if let Some((canonical_root, dir)) =
            resolve_scope_dir(store, scope, &scope_id, false).await?
        {
            rebuild_index_unlocked(store, scope, &scope_id, &canonical_root, &dir).await?;
        }
    }
    if let Some(canonical_root) = check_root(&root, false).await? {
        let legacy_dir = canonical_root.join("_legacy");
        if !collect_markdown_files(&legacy_dir).await?.is_empty() {
            rebuild_legacy_index_unlocked(&legacy_dir).await?;
        }
    }
    sqlx::query(
        "INSERT INTO meta(key, value) VALUES('memory_store_version', '1')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .execute(store.pool())
    .await?;
    Ok(())
}
