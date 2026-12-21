//! npm can return success after discarding Codex's optional native binary.
//! Only retry a known, same-version alias, never a package spec from stderr.
use super::{valid_version, CODEX_PACKAGE};
use anyhow::{ensure, Result};
use std::path::Path;

pub fn platform_repair(
    stage: &Path,
    version: &str,
    error: &anyhow::Error,
) -> Result<Option<(String, Vec<String>)>> {
    let Some(missing) = error.downcast_ref::<crate::detect::MissingPlatformPackage>() else {
        return Ok(None);
    };
    ensure!(valid_version(version), "无效的版本号");
    let manifest = stage.join("node_modules/@openai/codex/package.json");
    let data: serde_json::Value = serde_json::from_slice(&std::fs::read(manifest)?)?;
    for platform in [
        "darwin-arm64",
        "darwin-x64",
        "linux-arm64",
        "linux-x64",
        "win32-arm64",
        "win32-x64",
    ] {
        let name = format!("@openai/codex-{platform}");
        let alias = format!("npm:{CODEX_PACKAGE}@{version}-{platform}");
        if missing.0 == name && data["optionalDependencies"][&name] == alias {
            let mut args = super::npm_args(agenta_protocol::RuntimeKind::Codex, version, stage)?;
            args.push(format!("{name}@{alias}"));
            return Ok(Some((name, args)));
        }
    }
    Ok(None)
}
