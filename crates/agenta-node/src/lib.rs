use agenta_protocol::{Todo, Workspace, WorkspaceKind};
use anyhow::{anyhow, Context, Result};
use std::path::{Path, PathBuf};
use std::process::Stdio;

#[derive(Debug, Clone)]
pub struct WorktreeInfo {
    pub path: String,
    pub branch: Option<String>,
    pub is_worktree: bool,
}

#[derive(Debug, Clone)]
pub struct WorktreeManager {
    root: PathBuf,
}

impl WorktreeManager {
    pub fn new(agenta_home: &Path) -> Self {
        Self {
            root: agenta_home.join("worktrees"),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Create an isolated worktree for a Todo, or a scratch directory when the
    /// workspace is not a git repository.
    pub async fn ensure(
        &self,
        workspace: Option<&Workspace>,
        todo: Option<&Todo>,
        session_id: &str,
    ) -> Result<WorktreeInfo> {
        let Some(workspace) = workspace else {
            let path = self.root.join("scratch").join(short_id(session_id));
            tokio::fs::create_dir_all(&path).await?;
            return Ok(WorktreeInfo {
                path: path.to_string_lossy().to_string(),
                branch: None,
                is_worktree: false,
            });
        };

        if workspace.kind != WorkspaceKind::Repo {
            return Ok(WorktreeInfo {
                path: workspace.path.clone(),
                branch: workspace.default_branch.clone(),
                is_worktree: false,
            });
        }

        let repo = PathBuf::from(&workspace.path);
        let repo_name = repo
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| "repo".to_string());
        let title = todo.map(|todo| todo.title.as_str()).unwrap_or("session");
        let slug = slugify(title);
        let suffix = short_id(session_id);
        let name = format!("{slug}-{suffix}");
        let branch = format!("agenta/{name}");
        let target = self.root.join(&repo_name).join(&name);

        if target.exists() {
            return Ok(WorktreeInfo {
                path: target.to_string_lossy().to_string(),
                branch: Some(branch),
                is_worktree: true,
            });
        }
        tokio::fs::create_dir_all(target.parent().unwrap_or(&self.root)).await?;

        let target_str = target.to_string_lossy().to_string();
        let output = tokio::process::Command::new("git")
            .args(["worktree", "add", "-b", &branch, &target_str, "HEAD"])
            .current_dir(&repo)
            .stdin(Stdio::null())
            .output()
            .await
            .with_context(|| format!("git worktree add 失败：{}", repo.display()))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            // If the branch already exists, attach to it instead of failing.
            let retry = tokio::process::Command::new("git")
                .args(["worktree", "add", &target_str, &branch])
                .current_dir(&repo)
                .stdin(Stdio::null())
                .output()
                .await;
            if let Ok(retry) = retry {
                if retry.status.success() {
                    return Ok(WorktreeInfo {
                        path: target_str,
                        branch: Some(branch),
                        is_worktree: true,
                    });
                }
            }
            return Err(anyhow!("git worktree add 失败：{stderr}"));
        }
        Ok(WorktreeInfo {
            path: target_str,
            branch: Some(branch),
            is_worktree: true,
        })
    }

    pub async fn remove(&self, workspace: &Workspace, path: &str) -> Result<()> {
        if workspace.kind != WorkspaceKind::Repo {
            return Ok(());
        }
        let output = tokio::process::Command::new("git")
            .args(["worktree", "remove", "--force", path])
            .current_dir(&workspace.path)
            .stdin(Stdio::null())
            .output()
            .await?;
        if !output.status.success() {
            tracing::warn!(
                stderr = %String::from_utf8_lossy(&output.stderr),
                "failed to remove worktree"
            );
        }
        Ok(())
    }
}

/// Prepare a per-agent Codex home.
///
/// We share credentials by symlinking `auth.json` (Codex refreshes it in place),
/// copy the user's config, and expose only the skills this agent is allowed to
/// see. This is the M0 answer to "per-agent config without logging in again".
pub async fn prepare_codex_home(
    source_home: &Path,
    target_home: &Path,
    skills: &[String],
) -> Result<()> {
    tokio::fs::create_dir_all(target_home)
        .await
        .with_context(|| format!("create CODEX_HOME {}", target_home.display()))?;
    tokio::fs::create_dir_all(target_home.join("skills")).await?;

    link_or_copy(
        &source_home.join("auth.json"),
        &target_home.join("auth.json"),
    )
    .await?;
    link_or_copy(
        &source_home.join("config.toml"),
        &target_home.join("config.toml"),
    )
    .await?;
    link_or_copy(
        &source_home.join("opencodex-catalog.json"),
        &target_home.join("opencodex-catalog.json"),
    )
    .await?;

    let source_skills = source_home.join("skills");
    let system = source_skills.join(".system");
    if system.exists() {
        link_or_copy_dir(&system, &target_home.join("skills/.system")).await?;
    }
    for skill in skills {
        let source = source_skills.join(skill);
        if source.exists() {
            link_or_copy_dir(&source, &target_home.join("skills").join(skill)).await?;
        } else {
            tracing::warn!(skill, "skill not found in source CODEX_HOME");
        }
    }

    if !target_home.join("config.toml").exists() {
        tokio::fs::write(
            target_home.join("config.toml"),
            "model_reasoning_summary = \"detailed\"\n",
        )
        .await?;
    }
    Ok(())
}

async fn link_or_copy(source: &Path, target: &Path) -> Result<()> {
    if !source.exists() || target.exists() {
        return Ok(());
    }
    if let Some(parent) = target.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    #[cfg(unix)]
    {
        if std::os::unix::fs::symlink(source, target).is_ok() {
            return Ok(());
        }
    }
    tokio::fs::copy(source, target)
        .await
        .with_context(|| format!("copy {} -> {}", source.display(), target.display()))?;
    Ok(())
}

async fn link_or_copy_dir(source: &Path, target: &Path) -> Result<()> {
    if !source.exists() || target.exists() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        if std::os::unix::fs::symlink(source, target).is_ok() {
            return Ok(());
        }
    }
    copy_dir(source, target).await?;
    Ok(())
}

async fn copy_dir(source: &Path, target: &Path) -> Result<()> {
    tokio::fs::create_dir_all(target).await?;
    let mut entries = tokio::fs::read_dir(source).await?;
    while let Some(entry) = entries.next_entry().await? {
        let path = entry.path();
        let dest = target.join(entry.file_name());
        if path.is_dir() {
            Box::pin(copy_dir(&path, &dest)).await?;
        } else {
            tokio::fs::copy(&path, &dest).await?;
        }
    }
    Ok(())
}

fn short_id(id: &str) -> String {
    id.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect()
}

fn slugify(title: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
        if out.len() >= 32 {
            break;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        "todo".to_string()
    } else {
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_is_branch_safe() {
        assert_eq!(slugify("Fix 429 / gateway bug"), "fix-429-gateway-bug");
        assert_eq!(
            slugify("Qwen3-235B 在 H20 上 TPOT 降 15%"),
            "qwen3-235b-h20-tpot-15"
        );
        assert_eq!(slugify("中文标题"), "todo");
    }
}
