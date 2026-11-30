use agenta_protocol::{Session, SessionDiff, SessionFinishResult, Todo, Workspace, WorkspaceKind};
use anyhow::{anyhow, Context, Result};
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};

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

    /// Review the changes a session made in its worktree.
    ///
    /// `git diff HEAD` covers staged and unstaged tracked changes. Untracked
    /// files are appended with `--no-index` so a brand-new file is reviewable
    /// before the first commit.
    pub async fn diff(
        &self,
        session: &Session,
        workspace: Option<&Workspace>,
    ) -> Result<SessionDiff> {
        let path = session
            .worktree_path
            .as_deref()
            .ok_or_else(|| anyhow!("会话还没有工作目录"))?;
        let cwd = Path::new(path);
        if !cwd.exists() {
            return Err(anyhow!("工作目录不存在：{path}"));
        }

        let status = git_ok(cwd, &["status", "--porcelain"])
            .await
            .unwrap_or_default();
        let clean = status.trim().is_empty();

        let mut stat = git_ok(cwd, &["diff", "--stat", "HEAD"])
            .await
            .unwrap_or_default();
        let mut diff = git_ok(cwd, &["diff", "HEAD"]).await.unwrap_or_default();
        if stat.is_empty() && diff.is_empty() {
            // Empty repository: no HEAD yet.
            stat = git_ok(cwd, &["diff", "--stat"]).await.unwrap_or_default();
            diff = git_ok(cwd, &["diff"]).await.unwrap_or_default();
        }

        for line in status.lines() {
            let Some(file) = line.strip_prefix("?? ") else {
                continue;
            };
            let file = file.trim();
            if file.is_empty() {
                continue;
            }
            if let Ok(output) =
                git_allow_failure(cwd, &["diff", "--no-index", "--", "/dev/null", file]).await
            {
                let text = String::from_utf8_lossy(&output.stdout);
                if !text.trim().is_empty() {
                    diff.push_str(&text);
                }
            }
            if !stat.contains(file) {
                stat.push_str(&format!("?? {file}\n"));
            }
        }

        Ok(SessionDiff {
            session_id: session.id.clone(),
            path: path.to_string(),
            branch: session.branch.clone(),
            base_branch: workspace.and_then(|workspace| workspace.default_branch.clone()),
            clean,
            status,
            stat,
            diff,
        })
    }

    /// Commit a session's worktree and merge its `agenta/...` branch into the
    /// workspace's base branch. The main checkout must be clean and on the base
    /// branch; we refuse rather than surprising the user with a dirty merge.
    pub async fn finish(
        &self,
        session: &Session,
        workspace: &Workspace,
        todo: Option<&Todo>,
    ) -> Result<SessionFinishResult> {
        if workspace.kind != WorkspaceKind::Repo {
            return Err(anyhow!("只有 git 仓库支持合并"));
        }
        let path = session
            .worktree_path
            .as_deref()
            .ok_or_else(|| anyhow!("会话还没有工作目录"))?;
        let cwd = Path::new(path);
        if !cwd.exists() {
            return Err(anyhow!("工作目录不存在：{path}"));
        }
        let branch = session
            .branch
            .clone()
            .ok_or_else(|| anyhow!("会话没有分支"))?;
        if !branch.starts_with("agenta/") {
            return Err(anyhow!("只允许合并 agenta/ 分支"));
        }

        let status = git_ok(cwd, &["status", "--porcelain"]).await?;
        let mut commit = git_ok(cwd, &["rev-parse", "HEAD"]).await.ok();
        if !status.trim().is_empty() {
            git_ok(cwd, &["add", "-A"]).await?;
            let title = todo
                .map(|todo| todo.title.as_str())
                .unwrap_or("session changes");
            let message = format!("Agenta: {title}");
            git_ok(cwd, &["commit", "-m", &message]).await?;
            commit = Some(git_ok(cwd, &["rev-parse", "HEAD"]).await?);
        }

        let repo = Path::new(&workspace.path);
        let base = match workspace.default_branch.clone() {
            Some(base) => base,
            None => git_ok(repo, &["rev-parse", "--abbrev-ref", "HEAD"]).await?,
        };
        let current = git_ok(repo, &["rev-parse", "--abbrev-ref", "HEAD"]).await?;
        if current.trim() != base {
            return Err(anyhow!(
                "主仓库当前在 {}，请先切回 {} 再合并",
                current.trim(),
                base
            ));
        }
        let dirty = git_ok(repo, &["status", "--porcelain"]).await?;
        if !dirty.trim().is_empty() {
            return Err(anyhow!("主仓库有未提交改动，先处理后再合并"));
        }

        let range = format!("{base}..{branch}");
        let count = git_ok(repo, &["rev-list", "--count", &range]).await?;
        if count.trim() == "0" {
            return Ok(SessionFinishResult {
                merged: false,
                commit,
                branch: Some(branch),
                base_branch: Some(base),
                message: "没有可合并的提交".to_string(),
            });
        }

        let title = todo
            .map(|todo| todo.title.as_str())
            .unwrap_or("session changes");
        let merge_message = format!("Merge Agenta: {title}");
        let output =
            git_allow_failure(repo, &["merge", "--no-ff", &branch, "-m", &merge_message]).await?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let _ = git_allow_failure(repo, &["merge", "--abort"]).await;
            return Err(anyhow!("合并失败：{stderr}"));
        }

        Ok(SessionFinishResult {
            merged: true,
            commit,
            branch: Some(branch),
            base_branch: Some(base.clone()),
            message: format!("已合并到 {base}"),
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

async fn git_ok(cwd: &Path, args: &[&str]) -> Result<String> {
    let output = git_allow_failure(cwd, args).await?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(anyhow!("git {} 失败：{}", args.join(" "), stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim_end()
        .to_string())
}

async fn git_allow_failure(cwd: &Path, args: &[&str]) -> Result<Output> {
    tokio::process::Command::new("git")
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .await
        .with_context(|| format!("git {} 失败：{}", args.join(" "), cwd.display()))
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

    #[tokio::test]
    async fn diff_and_merge_roundtrip() {
        use agenta_protocol::{Effort, RuntimeKind, SessionStatus, Workspace, WorkspaceKind};
        use chrono::Utc;

        let root = std::env::temp_dir().join(format!("agenta-node-{}", uuid::Uuid::new_v4()));
        let repo = root.join("repo");
        tokio::fs::create_dir_all(&repo).await.unwrap();
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.email", "test@example.com"],
            vec!["config", "user.name", "Test"],
        ] {
            let output = tokio::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .output()
                .await
                .unwrap();
            assert!(output.status.success(), "git {args:?} failed");
        }
        tokio::fs::write(repo.join("README.md"), "hello\n")
            .await
            .unwrap();
        for args in [vec!["add", "."], vec!["commit", "-m", "init"]] {
            let output = tokio::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .output()
                .await
                .unwrap();
            assert!(output.status.success(), "git {args:?} failed");
        }

        let workspace = Workspace {
            id: "workspace".to_string(),
            name: "repo".to_string(),
            path: repo.to_string_lossy().to_string(),
            kind: WorkspaceKind::Repo,
            git_remote: None,
            default_branch: Some("main".to_string()),
            created_at: Utc::now(),
        };
        let todo = Todo::new("Test change");
        let manager = WorktreeManager::new(&root);
        let info = manager
            .ensure(Some(&workspace), Some(&todo), "session-1")
            .await
            .unwrap();
        tokio::fs::write(Path::new(&info.path).join("new.txt"), "new\n")
            .await
            .unwrap();

        let now = Utc::now();
        let session = Session {
            id: "session-1".to_string(),
            todo_id: Some(todo.id.clone()),
            agent_id: "agent".to_string(),
            group_id: None,
            membership_id: None,
            workspace_id: Some(workspace.id.clone()),
            worktree_path: Some(info.path.clone()),
            branch: info.branch.clone(),
            runtime: RuntimeKind::Fake,
            model: "fake".to_string(),
            effort: Effort::Low,
            status: SessionStatus::WaitingInput,
            title: "test".to_string(),
            codex_thread_id: None,
            turn_id: None,
            pending_approval: None,
            unread: false,
            event_count: 0,
            created_at: now,
            updated_at: now,
            last_event_at: None,
        };

        let diff = manager.diff(&session, Some(&workspace)).await.unwrap();
        assert!(!diff.clean);
        assert!(diff.diff.contains("new.txt"));
        assert!(diff.diff.contains("+new"));

        let result = manager
            .finish(&session, &workspace, Some(&todo))
            .await
            .unwrap();
        assert!(result.merged);
        assert!(repo.join("new.txt").exists());

        tokio::fs::remove_dir_all(&root).await.ok();
    }
}
