//! Per-runtime proxy and environment variable resolution.
//!
//! Agenta lets each runtime opt into explicit
//! proxy or environment overrides via `AppSettings.runtime_env` or
//! `AGENTA_<RUNTIME>_*` process environment variables, without requiring global
//! shell proxy exports.

use agenta_protocol::{RuntimeKind, RuntimeSettings};
use std::collections::BTreeMap;

const PROXY_KEYS: [&str; 3] = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"];
const SCOPED_PROXY_SUFFIXES: [&str; 4] = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"];
const LOOPBACK_HOSTS: [&str; 3] = ["127.0.0.1", "localhost", "::1"];
fn configurable(key: &str) -> bool {
    RuntimeKind::ALL
        .into_iter()
        .any(|kind| kind != RuntimeKind::Fake && kind.as_str() == key)
}

const RESERVED_ENV_KEYS: [&str; 11] = [
    CUSTOM_MODELS,
    BINARY_OVERRIDE,
    "AGENTA_HOME",
    "AGENTA_SESSION_ID",
    agenta_protocol::mcp_profile::SESSION_MEMBER_ENV,
    agenta_protocol::mcp_profile::PROFILE_ENV,
    "AGENTA_PORT",
    "AGENTA_AUTH_TOKEN",
    "DSH_HOME",
    "CODEX_HOME",
    "ELECTRON_RUN_AS_NODE",
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedRuntimeEnv {
    pub vars: Vec<(String, String)>,
    pub proxy_display: Option<String>,
}

pub fn is_valid_env_key(key: &str) -> bool {
    if key.is_empty() || key.len() > 128 {
        return false;
    }
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

pub fn is_reserved_env_key(key: &str) -> bool {
    RESERVED_ENV_KEYS.iter().any(|reserved| reserved == &key)
}

pub fn normalize_runtime_env_patch(
    patch: BTreeMap<String, BTreeMap<String, String>>,
) -> Result<BTreeMap<String, BTreeMap<String, String>>, String> {
    let mut normalized = BTreeMap::new();
    for (runtime, vars) in patch {
        let runtime_key = runtime.trim();
        if !configurable(runtime_key) {
            return Err(format!("不支持为运行时「{runtime}」配置环境变量"));
        }
        let mut inner = BTreeMap::new();
        for (raw_key, raw_value) in vars {
            let key = raw_key.trim();
            if !is_valid_env_key(key) {
                return Err(format!(
                    "环境变量名「{raw_key}」不合法，只允许字母、数字和下划线且不能以数字开头"
                ));
            }
            if is_reserved_env_key(key) {
                return Err(format!("不允许覆盖内部保留环境变量「{key}」"));
            }
            let value = raw_value.trim();
            if value.contains(['\0', '\r', '\n']) {
                return Err(format!("环境变量「{key}」的值不能包含换行或空字符"));
            }
            if value.is_empty() {
                continue;
            }
            inner.insert(key.to_string(), value.to_string());
        }
        normalized.insert(runtime_key.to_string(), inner);
    }
    Ok(normalized)
}

fn clean_setting_field(name: &str, raw: Option<String>) -> Result<Option<String>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.contains(['\0', '\r', '\n']) {
        return Err(format!("设置项「{name}」的值不能包含换行或空字符"));
    }
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed.to_string()))
    }
}

pub fn is_valid_auth_method(runtime: &str, method: &str) -> bool {
    match runtime {
        "antigravity" => matches!(
            method,
            "oauth-personal" | "oauth-business" | "gemini-api-key" | "agent-platform"
        ),
        "codex" => matches!(method, "chatgpt" | "apiKey"),
        "claude" => matches!(method, "local" | "api-key"),
        _ => false,
    }
}

pub fn normalize_runtime_config_patch(
    patch: BTreeMap<String, RuntimeSettings>,
) -> Result<BTreeMap<String, RuntimeSettings>, String> {
    let mut normalized = BTreeMap::new();
    for (runtime, raw) in patch {
        let runtime_key = runtime.trim();
        if !configurable(runtime_key) {
            return Err(format!("不支持为运行时「{runtime}」配置运行环境"));
        }
        let binary_path = clean_setting_field("binaryPath", raw.binary_path)?;
        if let Some(path) = &binary_path {
            let path = std::path::Path::new(path);
            if !path.is_absolute() || !path.is_file() {
                return Err("请选择有效的可执行文件绝对路径".into());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if path
                    .metadata()
                    .map_err(|e| e.to_string())?
                    .permissions()
                    .mode()
                    & 0o111
                    == 0
                {
                    return Err("所选文件没有执行权限".into());
                }
            }
        }
        let config_dir = clean_setting_field("configDir", raw.config_dir)?;
        if config_dir
            .as_ref()
            .is_some_and(|dir| !std::path::Path::new(dir).is_absolute())
        {
            return Err("请填写配置目录的绝对路径".into());
        }
        let anthropic_base_url = clean_setting_field("anthropicBaseUrl", raw.anthropic_base_url)?;
        if let Some(value) = &anthropic_base_url {
            if !url::Url::parse(value).is_ok_and(|url| {
                matches!(url.scheme(), "http" | "https")
                    && url.has_host()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.query().is_none()
                    && url.fragment().is_none()
            }) {
                return Err("网关地址必须是无凭证、查询参数和片段的 HTTP(S) 地址".into());
            }
        }
        let mut custom_models = raw.custom_models;
        let mut ids = std::collections::HashSet::new();
        for model in &mut custom_models {
            model.id = model.id.trim().to_owned();
            if model.id.is_empty()
                || model.id.len() > 512
                || model.id.starts_with('-')
                || model
                    .id
                    .chars()
                    .any(|c| c.is_control() || c.is_whitespace())
                || !ids.insert(model.id.clone())
            {
                return Err("自定义模型 ID 无效或重复".into());
            }
            model.name = clean_setting_field("name", model.name.take())?;
        }
        if !raw
            .sensitive_env_keys
            .iter()
            .all(|key| is_valid_env_key(key))
        {
            return Err("敏感环境变量名无效".into());
        }
        let auth_method = clean_setting_field("authMethod", raw.auth_method)?;
        if let Some(method) = auth_method.as_deref() {
            if !is_valid_auth_method(runtime_key, method) {
                return Err(format!("运行时「{runtime_key}」不支持登录方式「{method}」"));
            }
        }
        let gcp_project = clean_setting_field("gcpProject", raw.gcp_project)?;
        let gcp_location = clean_setting_field("gcpLocation", raw.gcp_location)?;
        normalized.insert(
            runtime_key.to_string(),
            RuntimeSettings {
                enabled: raw.enabled,
                custom_models,
                sensitive_env_keys: raw.sensitive_env_keys,
                anthropic_base_url,
                config_dir,
                binary_path,
                auth_method,
                gcp_project,
                gcp_location,
            },
        );
    }
    Ok(normalized)
}

/// Scrub at the daemon boundary, before diagnostics reach snapshots or broadcasts.
pub fn redact_diagnostic(
    input: &str,
    env: &BTreeMap<String, String>,
    cfg: &RuntimeSettings,
) -> String {
    use std::sync::OnceLock;
    static SECRETS: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = SECRETS.get_or_init(|| regex::Regex::new(
        r"(?i)([a-z][a-z0-9+.-]*://)[^/\s?#]*@|(?:sk-|AIza|Bearer\s+|(?:token|password|secret|api[_-]?key|_auth)\s*[:=]\s*(?:Bearer\s+)?)[^\s,;]+"
    ).unwrap());
    let mut text = input.to_owned();
    for (key, value) in env {
        let upper = key.to_ascii_uppercase();
        if !value.is_empty()
            && (cfg.sensitive_env_keys.contains(key)
                || ["KEY", "TOKEN", "SECRET", "PASSWORD", "AUTH"]
                    .iter()
                    .any(|s| upper.contains(s)))
        {
            text = text.replace(value, "***");
        }
    }
    pattern
        .replace_all(&text, "${1}***")
        .chars()
        .take(2048)
        .collect()
}

// Internal launch metadata never becomes a process environment variable.
pub const CUSTOM_MODELS: &str = "AGENTA_CUSTOM_MODELS";
pub fn is_custom_model(env: &BTreeMap<String, String>, id: &str) -> bool {
    env.get(CUSTOM_MODELS)
        .is_some_and(|ids| ids.lines().any(|value| value == id))
}

pub const BINARY_OVERRIDE: &str = "AGENTA_RUNTIME_BINARY";

pub fn configured_binary(env: &BTreeMap<String, String>) -> Option<std::path::PathBuf> {
    env.get(BINARY_OVERRIDE).map(std::path::PathBuf::from)
}

pub fn redact_proxy_url(url: &str) -> String {
    let trimmed = url.trim();
    let Some(scheme_end) = trimmed.find("://") else {
        return trimmed.to_string();
    };
    let after_scheme = &trimmed[scheme_end + 3..];
    let auth_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..auth_end];
    let suffix = &after_scheme[auth_end..];
    let Some(at_pos) = authority.rfind('@') else {
        return trimmed.to_string();
    };
    let host_port = &authority[at_pos + 1..];
    format!("{}***@{host_port}{suffix}", &trimmed[..scheme_end + 3])
}

pub fn resolve_runtime_env(
    runtime: RuntimeKind,
    configured: &BTreeMap<String, String>,
) -> ResolvedRuntimeEnv {
    resolve_runtime_env_with_env(runtime, configured, &|key| std::env::var(key).ok())
}

pub fn resolve_runtime_env_with_env(
    runtime: RuntimeKind,
    configured: &BTreeMap<String, String>,
    process_env: &dyn Fn(&str) -> Option<String>,
) -> ResolvedRuntimeEnv {
    if runtime == RuntimeKind::Fake {
        return ResolvedRuntimeEnv::default();
    }

    let mut entries: BTreeMap<String, String> = BTreeMap::new();

    // Layer 1: Process-level runtime-scoped env overrides (AGENTA_<RUNTIME>_*).
    {
        let prefix = format!("AGENTA_{}_", runtime.as_str().to_ascii_uppercase());
        for suffix in SCOPED_PROXY_SUFFIXES {
            let scoped_key = format!("{prefix}{suffix}");
            if let Some(raw_val) = process_env(&scoped_key) {
                let value = raw_val.trim();
                if !value.is_empty() && !value.contains(['\0', '\r', '\n']) {
                    insert_case_aware(&mut entries, suffix.to_string(), value.to_string());
                }
            }
        }
    }

    // Layer 2: Persisted Agenta per-runtime settings (highest priority).
    for (raw_key, raw_value) in configured {
        let key = raw_key.trim();
        let value = raw_value.trim();
        if !is_valid_env_key(key)
            || is_reserved_env_key(key)
            || value.is_empty()
            || value.contains(['\0', '\r', '\n'])
        {
            continue;
        }
        insert_case_aware(&mut entries, key.to_string(), value.to_string());
    }

    // Ensure loopback traffic never gets pushed through an injected proxy.
    if entries.keys().any(|key| is_proxy_traffic_key(key)) {
        ensure_loopback_no_proxy(&mut entries, process_env);
    }

    let proxy_display = resolve_proxy_display(&entries, process_env);
    let vars = entries.into_iter().collect();

    ResolvedRuntimeEnv {
        vars,
        proxy_display,
    }
}

fn is_proxy_traffic_key(key: &str) -> bool {
    PROXY_KEYS
        .iter()
        .any(|proxy_key| proxy_key.eq_ignore_ascii_case(key))
}

fn is_no_proxy_key(key: &str) -> bool {
    key.eq_ignore_ascii_case("NO_PROXY")
}

fn is_proxy_related_key(key: &str) -> bool {
    is_proxy_traffic_key(key) || is_no_proxy_key(key)
}

fn insert_case_aware(entries: &mut BTreeMap<String, String>, key: String, value: String) {
    if is_proxy_related_key(&key) {
        let stale: Vec<String> = entries
            .keys()
            .filter(|existing| existing.eq_ignore_ascii_case(&key))
            .cloned()
            .collect();
        for existing in stale {
            entries.remove(&existing);
        }
    }
    entries.insert(key, value);
}

fn ensure_loopback_no_proxy(
    entries: &mut BTreeMap<String, String>,
    process_env: &dyn Fn(&str) -> Option<String>,
) {
    let existing_key = ["NO_PROXY", "no_proxy"]
        .into_iter()
        .find(|candidate| entries.contains_key(*candidate));
    let (target_key, existing_val) = match existing_key {
        Some(key) => {
            let val = entries.get(key).cloned().unwrap_or_default();
            (key.to_string(), val)
        }
        None => {
            let process_val = process_env("NO_PROXY")
                .or_else(|| process_env("no_proxy"))
                .unwrap_or_default();
            ("NO_PROXY".to_string(), process_val)
        }
    };

    let mut hosts: Vec<String> = existing_val
        .split(',')
        .map(str::trim)
        .filter(|segment| !segment.is_empty())
        .map(ToString::to_string)
        .collect();
    for loopback in LOOPBACK_HOSTS {
        if !hosts
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(loopback))
        {
            hosts.push(loopback.to_string());
        }
    }
    entries.insert(target_key, hosts.join(","));
}

fn resolve_proxy_display(
    entries: &BTreeMap<String, String>,
    process_env: &dyn Fn(&str) -> Option<String>,
) -> Option<String> {
    const PRIORITY_KEYS: [&str; 6] = [
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ];
    for key in PRIORITY_KEYS {
        if let Some(value) = entries.get(key) {
            return Some(redact_proxy_url(value));
        }
    }
    for key in PRIORITY_KEYS {
        if let Some(value) = process_env(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(redact_proxy_url(trimmed));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env_lookup(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        move |key: &str| map.get(key).cloned()
    }

    #[test]
    fn empty_config_returns_no_vars_for_any_runtime() {
        for runtime in RuntimeKind::ALL
            .into_iter()
            .filter(|kind| *kind != RuntimeKind::Fake)
        {
            let resolved =
                resolve_runtime_env_with_env(runtime, &BTreeMap::new(), &env_lookup(&[]));
            assert!(resolved.vars.is_empty());
            assert_eq!(resolved.proxy_display, None);
        }
    }

    #[test]
    fn precedence_prefers_configured_then_scoped_env_then_process_env() {
        let proc_only = resolve_runtime_env_with_env(
            RuntimeKind::Antigravity,
            &BTreeMap::new(),
            &env_lookup(&[("HTTPS_PROXY", "http://127.0.0.1:18000")]),
        );
        assert!(proc_only.vars.is_empty());
        assert_eq!(
            proc_only.proxy_display.as_deref(),
            Some("http://127.0.0.1:18000")
        );

        let scoped = resolve_runtime_env_with_env(
            RuntimeKind::Antigravity,
            &BTreeMap::new(),
            &env_lookup(&[
                ("HTTPS_PROXY", "http://127.0.0.1:18000"),
                ("AGENTA_ANTIGRAVITY_HTTPS_PROXY", "http://127.0.0.1:19000"),
            ]),
        );
        let scoped_map: BTreeMap<_, _> = scoped.vars.into_iter().collect();
        assert_eq!(
            scoped_map.get("HTTPS_PROXY").map(String::as_str),
            Some("http://127.0.0.1:19000")
        );
        assert_eq!(
            scoped.proxy_display.as_deref(),
            Some("http://127.0.0.1:19000")
        );

        let mut configured = BTreeMap::new();
        configured.insert(
            "https_proxy".to_string(),
            "http://user:pass@127.0.0.1:20000".to_string(),
        );
        configured.insert("CUSTOM_FLAG".to_string(), "1".to_string());
        let final_resolved = resolve_runtime_env_with_env(
            RuntimeKind::Antigravity,
            &configured,
            &env_lookup(&[("AGENTA_ANTIGRAVITY_HTTPS_PROXY", "http://127.0.0.1:19000")]),
        );
        assert_eq!(
            final_resolved.proxy_display.as_deref(),
            Some("http://***@127.0.0.1:20000")
        );
        let final_map: BTreeMap<_, _> = final_resolved.vars.into_iter().collect();
        assert!(!final_map.contains_key("HTTPS_PROXY"));
        assert_eq!(
            final_map.get("https_proxy").map(String::as_str),
            Some("http://user:pass@127.0.0.1:20000")
        );
        assert_eq!(final_map.get("CUSTOM_FLAG").map(String::as_str), Some("1"));
        assert_eq!(
            final_map.get("NO_PROXY").map(String::as_str),
            Some("127.0.0.1,localhost,::1")
        );
    }

    #[test]
    fn no_proxy_loopback_is_merged_only_when_proxy_is_injected() {
        let mut custom_only = BTreeMap::new();
        custom_only.insert("FOO".to_string(), "bar".to_string());
        let plain =
            resolve_runtime_env_with_env(RuntimeKind::Codex, &custom_only, &env_lookup(&[]));
        assert_eq!(plain.vars, vec![("FOO".to_string(), "bar".to_string())]);
        assert_eq!(plain.proxy_display, None);

        let mut with_proxy = BTreeMap::new();
        with_proxy.insert(
            "HTTPS_PROXY".to_string(),
            "http://127.0.0.1:8080".to_string(),
        );
        let merged = resolve_runtime_env_with_env(
            RuntimeKind::Codex,
            &with_proxy,
            &env_lookup(&[("NO_PROXY", "localhost,.corp.example")]),
        );
        let map: BTreeMap<_, _> = merged.vars.into_iter().collect();
        assert_eq!(
            map.get("NO_PROXY").map(String::as_str),
            Some("localhost,.corp.example,127.0.0.1,::1")
        );
    }

    #[test]
    fn normalize_runtime_env_patch_validates_runtimes_keys_and_values() {
        let mut valid = BTreeMap::new();
        let mut vars = BTreeMap::new();
        vars.insert(
            " HTTPS_PROXY ".to_string(),
            " http://127.0.0.1:17890 ".to_string(),
        );
        vars.insert("NO_PROXY".to_string(), "   ".to_string());
        valid.insert("antigravity".to_string(), vars);
        let out = normalize_runtime_env_patch(valid).unwrap();
        assert_eq!(
            out["antigravity"].get("HTTPS_PROXY").map(String::as_str),
            Some("http://127.0.0.1:17890")
        );
        assert!(!out["antigravity"].contains_key("NO_PROXY"));

        let mut empty_clear = BTreeMap::new();
        empty_clear.insert("codex".to_string(), BTreeMap::new());
        let out = normalize_runtime_env_patch(empty_clear).unwrap();
        assert!(out.contains_key("codex") && out["codex"].is_empty());

        for (runtime, key, value) in [
            ("fake", "HTTPS_PROXY", "http://127.0.0.1:1"),
            ("antigravity", "1BAD", "val"),
            ("codex", "CODEX_HOME", "/tmp/evil"),
            ("dsh", "DSH_HOME", "/tmp/evil"),
            ("codex", "AGENTA_SESSION_MEMBER", "1"),
            ("claude", "AGENTA_MCP_PROFILE", "{}"),
            ("antigravity", "GOOD_KEY", "line1\nline2"),
        ] {
            let mut bad = BTreeMap::new();
            let mut inner = BTreeMap::new();
            inner.insert(key.to_string(), value.to_string());
            bad.insert(runtime.to_string(), inner);
            assert!(
                normalize_runtime_env_patch(bad).is_err(),
                "expected rejection for ({runtime}, {key}, {value:?})"
            );
        }
    }

    #[test]
    fn redact_proxy_url_masks_userinfo_only() {
        assert_eq!(
            redact_proxy_url("http://user:secret@127.0.0.1:17890"),
            "http://***@127.0.0.1:17890"
        );
        assert_eq!(
            redact_proxy_url("socks5://alice:pw@proxy.local:1080/path"),
            "socks5://***@proxy.local:1080/path"
        );
        assert_eq!(
            redact_proxy_url("http://127.0.0.1:17890"),
            "http://127.0.0.1:17890"
        );
    }
}

#[test]
fn redact_diagnostic_handles_bearer_fields_and_manual_secrets() {
    let cfg = RuntimeSettings {
        sensitive_env_keys: vec!["X".into()],
        ..Default::default()
    };
    let safe = redact_diagnostic(
        "token=Bearer sample123 https://me:pw@example.test custom_value",
        &BTreeMap::from([("X".into(), "custom_value".into())]),
        &cfg,
    );
    assert!(
        !safe.contains("sample123") && !safe.contains("me:pw") && !safe.contains("custom_value")
    );
}
