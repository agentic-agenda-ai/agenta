use agenta_protocol::{AgentPermissions, ApprovalOption};
use serde_json::Value;

/// A Codex `item/permissions/requestApproval` scope, parsed for display and
/// for the Agent/group ceiling. The raw request is kept by the caller so an
/// approval can echo exactly what Codex asked for, including fields this
/// module does not know yet.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct RequestedPermissions {
    read: Vec<String>,
    write: Vec<String>,
    deny: Vec<String>,
    notes: Vec<String>,
    unknown: Vec<String>,
    network: bool,
    unknown_access: bool,
    malformed: bool,
}

impl RequestedPermissions {
    pub(super) fn parse(permissions: &Value) -> Self {
        let mut scope = Self::default();
        let Some(object) = permissions.as_object() else {
            scope.malformed = true;
            scope
                .unknown
                .push(format!("权限范围 {}", compact(permissions)));
            return scope;
        };
        for (key, value) in object {
            match key.as_str() {
                "fileSystem" => scope.parse_file_system(value),
                "network" => scope.parse_network(value),
                other => scope.unknown.push(format!("{other}：{}", compact(value))),
            }
        }
        scope
    }

    pub(super) fn is_empty(&self) -> bool {
        self.read.is_empty()
            && self.write.is_empty()
            && self.deny.is_empty()
            && self.unknown.is_empty()
            && !self.network
            && !self.unknown_access
            && !self.malformed
    }

    pub(super) fn malformed(&self) -> bool {
        self.malformed
    }

    pub(super) fn requires_write(&self) -> bool {
        !self.write.is_empty() || self.unknown_access
    }

    pub(super) fn requires_network(&self) -> bool {
        self.network
    }

    /// Returns a user-facing reason when the request exceeds the effective
    /// Agent/group permissions. Such a request is never auto-approved.
    pub(super) fn over_limit(&self, limits: &AgentPermissions) -> Option<String> {
        let mut reasons = Vec::new();
        if self.requires_write() && !limits.can_write {
            reasons.push("不允许写入文件");
        }
        if self.requires_network() && !limits.can_network {
            reasons.push("不允许联网");
        }
        // Unknown fields may grant a capability this module cannot map. When
        // the effective Agent/group permissions are restricted, refuse rather
        // than assume the unknown part fits under the ceiling.
        if !self.unknown.is_empty()
            && (!limits.can_write || !limits.can_network || !limits.can_run_commands)
        {
            reasons.push("包含无法识别的权限项");
        }
        (!reasons.is_empty()).then(|| {
            format!(
                "超出当前 Agent 或小组的权限上限（{}），无法批准，只能拒绝。",
                reasons.join("、")
            )
        })
    }

    pub(super) fn detail(
        &self,
        reason: Option<&str>,
        cwd: Option<&str>,
        over_limit: Option<&str>,
    ) -> String {
        let mut parts = Vec::new();
        if let Some(over_limit) = over_limit {
            parts.push(over_limit.to_string());
        }
        if let Some(reason) = reason.map(str::trim).filter(|reason| !reason.is_empty()) {
            parts.push(format!("原因：{reason}"));
        }
        if !self.read.is_empty() {
            parts.push(format!("读取 {}", self.read.join("、")));
        }
        if !self.write.is_empty() {
            parts.push(format!("写入 {}", self.write.join("、")));
        }
        if !self.deny.is_empty() {
            parts.push(format!("拒绝访问 {}", self.deny.join("、")));
        }
        if self.network {
            parts.push("联网".to_string());
        }
        parts.extend(self.notes.iter().cloned());
        if !self.unknown.is_empty() {
            parts.push(format!("其他权限项 {}", self.unknown.join("、")));
        }
        if let Some(cwd) = cwd.map(str::trim).filter(|cwd| !cwd.is_empty()) {
            parts.push(format!("工作目录 {cwd}"));
        }
        if parts.is_empty() {
            "Codex 请求额外权限。".to_string()
        } else {
            parts.join("；")
        }
    }

    fn parse_file_system(&mut self, value: &Value) {
        if value.is_null() {
            return;
        }
        let Some(object) = value.as_object() else {
            self.mark_malformed(format!("fileSystem：{}", compact(value)));
            return;
        };
        if let Some(value) = object.get("read") {
            self.push_paths(value, Access::Read);
        }
        if let Some(value) = object.get("write") {
            self.push_paths(value, Access::Write);
        }
        if let Some(value) = object.get("entries") {
            self.push_entries(value);
        }
        if let Some(value) = object.get("globScanMaxDepth") {
            match value.as_u64() {
                Some(depth) => self.notes.push(format!("glob 扫描深度 {depth}")),
                None if value.is_null() => {}
                None => self.mark_malformed(format!("glob 扫描深度 {}", compact(value))),
            }
        }
        for (key, value) in object {
            if !matches!(
                key.as_str(),
                "read" | "write" | "entries" | "globScanMaxDepth"
            ) {
                self.unknown
                    .push(format!("fileSystem.{key}：{}", compact(value)));
            }
        }
    }

    fn parse_network(&mut self, value: &Value) {
        if value.is_null() {
            return;
        }
        let Some(object) = value.as_object() else {
            self.mark_malformed(format!("network：{}", compact(value)));
            return;
        };
        if let Some(value) = object.get("enabled") {
            match value.as_bool() {
                Some(true) => self.network = true,
                Some(false) => {}
                None if value.is_null() => {}
                None => self.mark_malformed(format!("network.enabled：{}", compact(value))),
            }
        }
        for (key, value) in object {
            if key != "enabled" {
                self.unknown
                    .push(format!("network.{key}：{}", compact(value)));
            }
        }
    }

    fn push_paths(&mut self, value: &Value, access: Access) {
        match value {
            Value::Array(items) => {
                for item in items {
                    match item.as_str() {
                        Some(path) => self.push_path(access, path.to_string()),
                        None => self.mark_malformed(format!("路径项 {}", compact(item))),
                    }
                }
            }
            Value::Null => {}
            other => self.mark_malformed(format!("路径列表 {}", compact(other))),
        }
    }

    fn push_entries(&mut self, value: &Value) {
        if value.is_null() {
            return;
        }
        let Some(entries) = value.as_array() else {
            self.mark_malformed(format!("entries：{}", compact(value)));
            return;
        };
        for entry in entries {
            let Some(object) = entry.as_object() else {
                self.mark_malformed(format!("权限项 {}", compact(entry)));
                continue;
            };
            let path = match object.get("path") {
                Some(path) => {
                    if !path_is_valid(path) {
                        self.mark_malformed(format!("权限项路径 {}", compact(path)));
                    }
                    path_label(path)
                }
                None => {
                    self.mark_malformed("权限项缺少路径");
                    "未知路径".to_string()
                }
            };
            match object.get("access").and_then(Value::as_str) {
                Some("read") => self.read.push(path),
                Some("write") => self.write.push(path),
                Some("deny") => self.deny.push(path),
                Some(other) => {
                    self.unknown_access = true;
                    self.unknown.push(format!("{path}（未知访问模式 {other}）"));
                }
                None => {
                    self.mark_malformed(format!("{path}（缺少访问模式）"));
                }
            }
            for (key, value) in object {
                if !matches!(key.as_str(), "access" | "path") {
                    self.unknown
                        .push(format!("权限项字段 {key}：{}", compact(value)));
                }
            }
        }
    }

    fn push_path(&mut self, access: Access, path: String) {
        match access {
            Access::Read => self.read.push(path),
            Access::Write => self.write.push(path),
        }
    }

    fn mark_malformed(&mut self, detail: impl Into<String>) {
        self.malformed = true;
        self.unknown.push(detail.into());
    }
}

#[derive(Clone, Copy)]
enum Access {
    Read,
    Write,
}

pub(super) fn approval_options(can_grant: bool) -> Vec<ApprovalOption> {
    if !can_grant {
        return vec![ApprovalOption {
            id: "decline".to_string(),
            label: "拒绝".to_string(),
            tone: "danger".to_string(),
        }];
    }
    vec![
        ApprovalOption {
            id: "accept".to_string(),
            label: "本轮允许这些权限".to_string(),
            tone: "primary".to_string(),
        },
        ApprovalOption {
            id: "acceptForSession".to_string(),
            label: "本会话允许这些权限".to_string(),
            tone: "default".to_string(),
        },
        ApprovalOption {
            id: "decline".to_string(),
            label: "拒绝".to_string(),
            tone: "danger".to_string(),
        },
    ]
}

fn path_label(path: &Value) -> String {
    match path.get("type").and_then(Value::as_str) {
        Some("path") => path
            .get("path")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| compact(path)),
        Some("glob_pattern") => path
            .get("pattern")
            .and_then(Value::as_str)
            .map(|pattern| format!("匹配 {pattern}"))
            .unwrap_or_else(|| compact(path)),
        Some("special") => special_path_label(path.get("value").unwrap_or(&Value::Null)),
        Some(other) => format!("{other} {}", compact(path)),
        None => compact(path),
    }
}

fn path_is_valid(path: &Value) -> bool {
    match path.get("type").and_then(Value::as_str) {
        Some("path") => path.get("path").and_then(Value::as_str).is_some(),
        Some("glob_pattern") => path.get("pattern").and_then(Value::as_str).is_some(),
        Some("special") => {
            let value = path.get("value");
            match value
                .and_then(|value| value.get("kind"))
                .and_then(Value::as_str)
            {
                Some("root" | "minimal" | "tmpdir" | "slash_tmp") => true,
                Some("project_roots") => value.is_some_and(|value| {
                    value
                        .get("subpath")
                        .is_none_or(|subpath| subpath.is_null() || subpath.is_string())
                }),
                Some("unknown") => value
                    .and_then(|value| value.get("path"))
                    .and_then(Value::as_str)
                    .is_some(),
                // A future special path is still governed by its access mode.
                Some(_) => true,
                None => false,
            }
        }
        // A future path kind is still governed by its access mode.
        Some(_) => true,
        None => false,
    }
}

fn special_path_label(value: &Value) -> String {
    match value.get("kind").and_then(Value::as_str) {
        Some("root") => "文件系统根".to_string(),
        Some("minimal") => "最小文件集".to_string(),
        Some("project_roots") => match value.get("subpath").and_then(Value::as_str) {
            Some(subpath) if !subpath.is_empty() => format!("项目根下的 {subpath}"),
            _ => "项目根".to_string(),
        },
        Some("tmpdir") => "临时目录".to_string(),
        Some("slash_tmp") => "/tmp".to_string(),
        Some("unknown") => value
            .get("path")
            .and_then(Value::as_str)
            .map(|path| match value.get("subpath").and_then(Value::as_str) {
                Some(subpath) if !subpath.is_empty() => format!("{path}/{subpath}"),
                _ => path.to_string(),
            })
            .unwrap_or_else(|| compact(value)),
        Some(other) => format!("特殊路径 {other}"),
        None => compact(value),
    }
}

fn compact(value: &Value) -> String {
    value.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_legacy_entries_network_and_unknown_fields() {
        let scope = RequestedPermissions::parse(&json!({
            "fileSystem": {
                "read": ["/repo"],
                "write": ["/repo/out"],
                "entries": [
                    {"access": "write", "path": {"type": "path", "path": "/repo/generated"}},
                    {"access": "read", "path": {"type": "glob_pattern", "pattern": "**/*.md"}},
                    {"access": "deny", "path": {"type": "special", "value": {"kind": "tmpdir"}}},
                    {"access": "write", "path": {"type": "special", "value": {"kind": "project_roots", "subpath": "src"}}},
                    {"access": "future", "path": {"type": "path", "path": "/repo/future"}, "futureField": 1}
                ],
                "globScanMaxDepth": 4,
                "futureField": true
            },
            "network": {"enabled": true, "futureField": "keep"}
        }));

        assert!(!scope.is_empty());
        assert!(!scope.malformed());
        assert!(scope.requires_write());
        assert!(scope.requires_network());
        assert_eq!(scope.read, ["/repo", "匹配 **/*.md"]);
        assert_eq!(
            scope.write,
            ["/repo/out", "/repo/generated", "项目根下的 src",]
        );
        assert_eq!(scope.deny, ["临时目录"]);
        assert_eq!(scope.notes, ["glob 扫描深度 4"]);
        assert!(scope
            .unknown
            .iter()
            .any(|item| item.contains("fileSystem.futureField")));
        assert!(scope
            .unknown
            .iter()
            .any(|item| item.contains("network.futureField")));
        assert!(scope
            .unknown
            .iter()
            .any(|item| item.contains("未知访问模式 future")));
        assert!(scope
            .unknown
            .iter()
            .any(|item| item.contains("权限项字段 futureField")));
    }

    #[test]
    fn rejects_write_and_network_above_the_agent_ceiling() {
        let scope = RequestedPermissions::parse(&json!({
            "fileSystem": {"write": ["/repo/out"]},
            "network": {"enabled": true}
        }));
        let limits = AgentPermissions {
            can_write: false,
            can_network: false,
            can_run_commands: true,
            allowed_machines: vec!["local".to_string()],
        };
        let reason = scope.over_limit(&limits).unwrap();
        assert!(reason.contains("不允许写入文件"));
        assert!(reason.contains("不允许联网"));

        let read_only = RequestedPermissions::parse(&json!({
            "fileSystem": {"read": ["/repo"]},
            "network": {"enabled": false}
        }));
        assert!(read_only.over_limit(&limits).is_none());
    }

    #[test]
    fn malformed_or_empty_profiles_are_distinct() {
        let empty = RequestedPermissions::parse(&json!({}));
        assert!(empty.is_empty());
        assert!(!empty.malformed());

        let malformed = RequestedPermissions::parse(&json!("nope"));
        assert!(!malformed.is_empty());
        assert!(malformed.malformed());
        assert!(malformed.detail(None, None, None).contains("权限范围"));

        let bad_path = RequestedPermissions::parse(&json!({"fileSystem": {"write": [123]}}));
        assert!(bad_path.malformed());

        let missing_path =
            RequestedPermissions::parse(&json!({"fileSystem": {"entries": [{"access": "write"}]}}));
        assert!(missing_path.malformed());

        let invalid_path = RequestedPermissions::parse(&json!({
            "fileSystem": {"entries": [{"access": "read", "path": {"type": "path"}}]}
        }));
        assert!(invalid_path.malformed());

        let invalid_special = RequestedPermissions::parse(&json!({
            "fileSystem": {"entries": [{"access": "read", "path": {"type": "special", "value": {}}}]}
        }));
        assert!(invalid_special.malformed());
    }

    #[test]
    fn approval_options_offer_turn_and_session_only_when_grantable() {
        let ids = |can_grant| {
            approval_options(can_grant)
                .into_iter()
                .map(|option| option.id)
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(true), ["accept", "acceptForSession", "decline"]);
        assert_eq!(ids(false), ["decline"]);
    }

    #[test]
    fn unknown_fields_are_blocked_only_when_the_agent_is_restricted() {
        let scope = RequestedPermissions::parse(&json!({
            "fileSystem": {"read": ["/repo"]},
            "futureTopLevel": {"keep": true}
        }));
        let restricted = AgentPermissions {
            can_write: true,
            can_network: true,
            can_run_commands: false,
            allowed_machines: vec!["local".to_string()],
        };
        let reason = scope.over_limit(&restricted).unwrap();
        assert!(reason.contains("无法识别的权限项"));

        let unrestricted = AgentPermissions {
            can_write: true,
            can_network: true,
            can_run_commands: true,
            allowed_machines: vec!["local".to_string()],
        };
        assert!(scope.over_limit(&unrestricted).is_none());
    }
}
