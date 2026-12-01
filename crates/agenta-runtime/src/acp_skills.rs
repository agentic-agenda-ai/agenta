use anyhow::{Context, Result};
use std::fs;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

pub(crate) fn materialize(target: &Path, grants: &[String], sources: &[PathBuf]) -> Result<()> {
    fs::create_dir(target)?;
    for name in grants {
        if name.is_empty() || name.starts_with('.') || name.contains(['/', '\\']) {
            tracing::warn!(skill = name, "ignoring invalid skill name");
            continue;
        }
        let destination = target.join(name);
        if destination.exists() {
            continue;
        }
        let Some(source) = sources
            .iter()
            .map(|root| root.join(name))
            .find(|path| path.join("SKILL.md").is_file())
        else {
            tracing::debug!(skill = name, "granted skill not found");
            continue;
        };
        for entry in WalkDir::new(&source).follow_links(true) {
            let entry = entry.with_context(|| format!("read skill {}", source.display()))?;
            let output = destination.join(entry.path().strip_prefix(&source)?);
            if entry.file_type().is_dir() {
                fs::create_dir_all(output)?;
            } else if entry.file_type().is_file() {
                fs::copy(entry.path(), &output)
                    .with_context(|| format!("copy skill resource to {}", output.display()))?;
            }
        }
    }
    Ok(())
}
