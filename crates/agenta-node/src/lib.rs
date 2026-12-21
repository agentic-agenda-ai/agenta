pub mod checkpoints;

use agenta_protocol::{
    Session, SessionDiff, SessionFinishResult, Todo, Workspace, WorkspaceBranchesResult,
    WorkspaceKind,
};
use anyhow::{anyhow, Context, Result};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};

#[derive(Debug, Clone)]
pub struct WorktreeInfo {
    pub path: String,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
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
        self.ensure_with_base(workspace, todo, session_id, None)
            .await
    }

    /// Create an isolated worktree branched from an explicit `base_branch`
    /// when supplied (falling back to the workspace default branch or `HEAD`).
    pub async fn ensure_with_base(
        &self,
        workspace: Option<&Workspace>,
        todo: Option<&Todo>,
        session_id: &str,
        base_branch: Option<&str>,
    ) -> Result<WorktreeInfo> {
        let Some(workspace) = workspace else {
            let path = self.root.join("scratch").join(session_id);
            tokio::fs::create_dir_all(&path).await?;
            return Ok(WorktreeInfo {
                path: path.to_string_lossy().to_string(),
                branch: None,
                base_branch: None,
                is_worktree: false,
            });
        };

        if workspace.kind != WorkspaceKind::Repo {
            return Ok(WorktreeInfo {
                path: workspace.path.clone(),
                branch: workspace.default_branch.clone(),
                base_branch: workspace.default_branch.clone(),
                is_worktree: false,
            });
        }

        let requested_base = base_branch
            .map(str::trim)
            .filter(|branch| !branch.is_empty());
        let repo = PathBuf::from(&workspace.path);
        if let Some(base) = requested_base {
            if base.starts_with('-') {
                return Err(anyhow!("无效的基线分支：{base}"));
            }
            let target_ref = format!("{base}^{{commit}}");
            let verify = git_allow_failure(&repo, &["rev-parse", "--verify", "--quiet", &target_ref])
                .await?;
            if !verify.status.success() {
                return Err(anyhow!("基线分支不存在：{base}"));
            }
        }

        let resolved_base_branch = requested_base
            .map(str::to_string)
            .or_else(|| workspace.default_branch.clone());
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
                base_branch: resolved_base_branch,
                is_worktree: true,
            });
        }
        tokio::fs::create_dir_all(target.parent().unwrap_or(&self.root)).await?;

        let target_str = target.to_string_lossy().to_string();
        let base = requested_base
            .or(workspace.default_branch.as_deref())
            .unwrap_or("HEAD");
        let output = tokio::process::Command::new("git")
            .args(["worktree", "add", "-b", &branch, &target_str, base])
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
                        base_branch: resolved_base_branch,
                        is_worktree: true,
                    });
                }
            }
            return Err(anyhow!("git worktree add 失败：{stderr}"));
        }
        Ok(WorktreeInfo {
            path: target_str,
            branch: Some(branch),
            base_branch: resolved_base_branch,
            is_worktree: true,
        })
    }

    /// Review the changes a session made in its worktree.
    ///
    /// Compare with the branch's merge base so committed and uncommitted
    /// changes are both reviewable. Untracked files are appended separately.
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

        let base_branch = match session
            .base_branch
            .as_deref()
            .map(str::trim)
            .filter(|base| !base.is_empty())
        {
            Some(base) => Some(base.to_string()),
            None => match workspace {
                Some(workspace) if workspace.kind == WorkspaceKind::Repo => {
                    workspace_base(workspace).await.ok()
                }
                _ => workspace.and_then(|workspace| workspace.default_branch.clone()),
            },
        };
        let display_branch = match session.branch.clone() {
            Some(branch) => Some(branch),
            None if workspace.is_some_and(|ws| ws.kind == WorkspaceKind::Repo) => {
                git_ok(cwd, &["rev-parse", "--abbrev-ref", "HEAD"])
                    .await
                    .ok()
                    .map(|branch| branch.trim().to_string())
                    .filter(|branch| !branch.is_empty() && branch != "HEAD")
            }
            None => None,
        };
        let head = git_ok(cwd, &["rev-parse", "--verify", "HEAD"]).await.ok();
        let mut ahead_commits = 0;
        let mut merge_base = None;
        if let (Some(base), Some(head)) = (base_branch.as_deref(), head.as_deref()) {
            let base_ref = format!("refs/heads/{base}");
            merge_base = git_ok(cwd, &["merge-base", head, &base_ref]).await.ok();
            let range = format!("{base_ref}..{head}");
            if let Ok(count) = git_ok(cwd, &["rev-list", "--count", &range]).await {
                ahead_commits = count.parse().unwrap_or(0);
            }
        }

        let comparison = merge_base.as_deref().or(head.as_deref()).unwrap_or("HEAD");
        let mut stat = git_ok(cwd, &["diff", "--stat", comparison, "--"])
            .await
            .unwrap_or_default();
        let mut diff = git_ok(cwd, &["diff", comparison, "--"])
            .await
            .unwrap_or_default();
        if head.is_none() {
            // Empty repository: no HEAD yet.
            stat = git_ok(cwd, &["diff", "--stat", "--"])
                .await
                .unwrap_or_default();
            diff = git_ok(cwd, &["diff", "--"]).await.unwrap_or_default();
        }

        // Porcelain status can collapse an entire directory into a single row
        // and quote filenames. Read the exact untracked paths for review.
        let untracked = git_ok(cwd, &["ls-files", "--others", "--exclude-standard", "-z"])
            .await
            .unwrap_or_default();
        for file in untracked.split_terminator('\0') {
            if let Ok(output) =
                git_allow_failure(cwd, &["diff", "--no-index", "--", "/dev/null", file]).await
            {
                let text = String::from_utf8_lossy(&output.stdout);
                if !text.trim().is_empty() {
                    if !diff.is_empty() && !diff.ends_with('\n') {
                        diff.push('\n');
                    }
                    diff.push_str(&text);
                }
            }
            if !stat.is_empty() && !stat.ends_with('\n') {
                stat.push('\n');
            }
            stat.push_str(&format!("?? {file}\n"));
        }

        let remote = match workspace {
            Some(workspace) => match workspace.git_remote.clone() {
                Some(remote) => Some(remote),
                None => remote_url(Path::new(&workspace.path)).await,
            },
            None => None,
        };
        let github = remote.as_deref().map(is_github_remote).unwrap_or(false);
        let gh_available = github && gh_available().await;

        Ok(SessionDiff {
            session_id: session.id.clone(),
            path: path.to_string(),
            branch: display_branch,
            base_branch,
            remote,
            github,
            gh_available,
            clean,
            has_changes: !clean || ahead_commits > 0,
            ahead_commits,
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
        local_only: bool,
    ) -> Result<SessionFinishResult> {
        use agenta_protocol::SessionStatus;
        if matches!(
            session.status,
            SessionStatus::Starting | SessionStatus::Running | SessionStatus::WaitingApproval
        ) || session.pending_approval.is_some()
        {
            return Err(anyhow!("当前回合结束后可用"));
        }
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
        let base = match session
            .base_branch
            .as_deref()
            .map(str::trim)
            .filter(|base| !base.is_empty())
        {
            Some(base) => base.to_string(),
            None => workspace_base(workspace).await?,
        };

        let remote = match workspace.git_remote.clone() {
            Some(remote) => Some(remote),
            None => remote_url(repo).await,
        };
        if let Some(remote) = remote.filter(|remote| !local_only && is_github_remote(remote)) {
            return finish_github(cwd, &remote, &base, &branch, todo, commit).await;
        }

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
                mode: "merge".to_string(),
                pushed: false,
                commit,
                branch: Some(branch),
                base_branch: Some(base),
                remote: None,
                pr_url: None,
                pr_number: None,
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
            mode: "merge".to_string(),
            pushed: false,
            commit,
            branch: Some(branch),
            base_branch: Some(base.clone()),
            remote: None,
            pr_url: None,
            pr_number: None,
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
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            if !Path::new(path).exists() {
                // The directory is already gone; prune the stale registration
                // instead of failing a cleanup that has nothing left to do.
                let _ = git_ok(Path::new(&workspace.path), &["worktree", "prune"]).await;
                tracing::warn!(path, %stderr, "worktree directory already gone");
                return Ok(());
            }
            return Err(anyhow!("无法移除 worktree {path}：{stderr}"));
        }
        Ok(())
    }

    /// Remove a session worktree and delete its `agenta/*` branch when Git
    /// considers it merged. `git branch -d` is intentionally used instead of
    /// `-D`: an unmerged branch is kept so no work is silently lost.
    pub async fn cleanup(
        &self,
        workspace: &Workspace,
        path: &str,
        branch: Option<&str>,
    ) -> Result<()> {
        self.remove(workspace, path).await?;
        let Some(branch) = branch.filter(|branch| branch.starts_with("agenta/")) else {
            return Ok(());
        };
        let output = tokio::process::Command::new("git")
            .args(["branch", "-d", branch])
            .current_dir(&workspace.path)
            .stdin(Stdio::null())
            .output()
            .await?;
        if !output.status.success() {
            tracing::warn!(
                branch,
                stderr = %String::from_utf8_lossy(&output.stderr),
                "kept unmerged agenta branch"
            );
        }
        Ok(())
    }
}

/// Prepare session-owned skill discovery while reusing the Agent's rollout store.
pub async fn prepare_codex_home(
    source_home: &Path,
    target_home: &Path,
    rollout_home: &Path,
    catalog_roots: &[PathBuf],
    grants: Option<&[String]>,
) -> Result<()> {
    let target_skills = target_home.join("skills");
    tokio::fs::create_dir_all(&target_skills).await?;

    for name in ["auth.json", "config.toml", "opencodex-catalog.json"] {
        link_codex_file(&source_home.join(name), &target_home.join(name)).await?;
    }
    // Old per-Agent rollouts remain reachable by native thread ID. Each
    // app-server keeps its own SQLite cache and other writable metadata.
    for name in ["sessions", "archived_sessions"] {
        let shared = rollout_home.join(name);
        tokio::fs::create_dir_all(&shared).await?;
        link_or_copy_dir(&shared.canonicalize()?, &target_home.join(name)).await?;
    }

    let mut allowed: HashSet<String> = grants
        .unwrap_or_default()
        .iter()
        .filter(|name| valid_skill_directory(name))
        .cloned()
        .collect();
    let source_skills = source_home.join("skills");
    if grants.is_none() && source_skills.is_dir() {
        let mut source = tokio::fs::read_dir(&source_skills).await?;
        while let Some(entry) = source.next_entry().await? {
            if let Ok(name) = entry.file_name().into_string() {
                if valid_skill_directory(&name) {
                    allowed.insert(name);
                }
            }
        }
    }
    allowed.insert(".system".to_string());

    let mut entries = tokio::fs::read_dir(&target_skills).await?;
    while let Some(entry) = entries.next_entry().await? {
        remove_path(&entry.path()).await?;
    }
    for name in allowed {
        let source = if grants.is_none() || name == ".system" {
            Some(source_skills.join(&name)).filter(|path| path.is_dir())
        } else {
            catalog_roots
                .iter()
                .map(|root| root.join(&name))
                .find(|path| path.join("SKILL.md").is_file())
        };
        if let Some(source) = source {
            link_or_copy_dir(&source.canonicalize()?, &target_skills.join(name)).await?;
        }
    }

    // Codex 0.177 only loads its reserved bundled marketplace when the source
    // lives inside CODEX_HOME. Mirror the plugin cache and bundled marketplace
    // trees so built-in plugins (browser, chrome, cua_repl, ...) stay
    // discoverable, while SQLite caches and account state stay session-local.
    link_codex_plugin_caches(source_home, target_home).await?;

    if !target_home.join("config.toml").exists() {
        tokio::fs::write(
            target_home.join("config.toml"),
            "model_reasoning_summary = \"detailed\"\n",
        )
        .await?;
    }
    Ok(())
}

fn valid_skill_directory(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\'])
}

async fn link_codex_plugin_caches(source_home: &Path, target_home: &Path) -> Result<()> {
    let source_cache = source_home.join("plugins").join("cache");
    if source_cache.is_dir() {
        let target_cache = target_home.join("plugins").join("cache");
        ensure_real_directory(&target_cache).await?;
        for marketplace in visible_directories(&source_cache).await? {
            let Some(name) = marketplace.file_name() else {
                continue;
            };
            let target_marketplace = target_cache.join(name);
            // A restored session may already hold plugins that Codex synced
            // into a real directory; keep those instead of replacing them.
            ensure_real_directory(&target_marketplace).await?;
            for plugin in visible_directories(&marketplace).await? {
                let Some(plugin_name) = plugin.file_name() else {
                    continue;
                };
                link_missing_directory(&plugin, &target_marketplace.join(plugin_name)).await?;
            }
        }
    }

    let source_marketplaces = source_home.join(".tmp").join("bundled-marketplaces");
    if source_marketplaces.is_dir() {
        let target_marketplaces = target_home.join(".tmp").join("bundled-marketplaces");
        ensure_real_directory(&target_marketplaces).await?;
        for marketplace in visible_directories(&source_marketplaces).await? {
            let Some(name) = marketplace.file_name() else {
                continue;
            };
            link_missing_directory(&marketplace, &target_marketplaces.join(name)).await?;
        }
    }
    Ok(())
}

/// Replace stale links or files with a real directory. Existing real
/// directories are left untouched so restored sessions keep their contents.
async fn ensure_real_directory(path: &Path) -> Result<()> {
    match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) if metadata.is_dir() => Ok(()),
        Ok(_) => {
            remove_path(path).await?;
            tokio::fs::create_dir_all(path).await?;
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            tokio::fs::create_dir_all(path).await?;
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

async fn visible_directories(path: &Path) -> Result<Vec<PathBuf>> {
    let mut directories = Vec::new();
    let mut entries = tokio::fs::read_dir(path).await?;
    while let Some(entry) = entries.next_entry().await? {
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            directories.push(path);
        }
    }
    directories.sort();
    Ok(directories)
}

async fn link_missing_directory(source: &Path, target: &Path) -> Result<()> {
    if tokio::fs::symlink_metadata(target).await.is_ok() {
        if target.exists() {
            return Ok(());
        }
        // A dangling link from an earlier session home makes symlink creation
        // fail with EEXIST; drop it before relinking.
        remove_path(target).await?;
    }
    link_or_copy_dir(&source.canonicalize()?, target).await
}

async fn remove_path(path: &Path) -> Result<()> {
    let metadata = match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if metadata.file_type().is_symlink() || metadata.is_file() {
        tokio::fs::remove_file(path).await?;
    } else if metadata.is_dir() {
        tokio::fs::remove_dir_all(path).await?;
    }
    Ok(())
}

async fn link_codex_file(source: &Path, target: &Path) -> Result<()> {
    if !source.exists() {
        return Ok(());
    }
    // Never fall back to copying credentials into an Agenta session.
    if target.symlink_metadata().is_ok() {
        if target.is_symlink() && target.canonicalize()? == source.canonicalize()? {
            return Ok(());
        }
        anyhow::bail!("Codex 会话配置与账号目录不一致，请检查 {}", target.display());
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(source, target)?;
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(source, target)?;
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

async fn remote_url(repo: &Path) -> Option<String> {
    git_ok(repo, &["remote", "get-url", "origin"])
        .await
        .ok()
        .map(|remote| remote.trim().to_string())
        .filter(|remote| !remote.is_empty())
}

/// List local branches for a Git repository workspace, prioritizing the
/// configured default branch, live HEAD branch, and regular branches ahead
/// of managed `agenta/*` branches.
pub async fn list_workspace_branches(workspace: &Workspace) -> Result<WorkspaceBranchesResult> {
    if workspace.kind != WorkspaceKind::Repo {
        return Ok(WorkspaceBranchesResult {
            current: None,
            default_branch: None,
            branches: Vec::new(),
        });
    }
    let repo = Path::new(&workspace.path);
    if !repo.exists() {
        return Err(anyhow!("工作目录不存在：{}", workspace.path));
    }

    let current = git_ok(repo, &["rev-parse", "--abbrev-ref", "HEAD"])
        .await
        .ok()
        .map(|branch| branch.trim().to_string())
        .filter(|branch| !branch.is_empty() && branch != "HEAD");

    let raw_refs = git_ok(
        repo,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            "refs/heads",
        ],
    )
    .await
    .unwrap_or_default();
    let local_refs: Vec<String> = raw_refs
        .lines()
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
        .map(str::to_string)
        .collect();

    let default_branch = workspace
        .default_branch
        .as_deref()
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
        .map(str::to_string)
        .or_else(|| current.clone());

    let mut seen = HashSet::new();
    let mut branches = Vec::new();
    let mut push_unique = |name: &str| {
        if seen.insert(name.to_string()) {
            branches.push(name.to_string());
        }
    };

    if let Some(default) = default_branch.as_deref() {
        if local_refs.iter().any(|branch| branch == default) {
            push_unique(default);
        }
    }
    if let Some(head) = current.as_deref() {
        if local_refs.iter().any(|branch| branch == head) {
            push_unique(head);
        }
    }
    for branch in &local_refs {
        if !branch.starts_with("agenta/") {
            push_unique(branch);
        }
    }
    for branch in &local_refs {
        if branch.starts_with("agenta/") {
            push_unique(branch);
        }
    }

    Ok(WorkspaceBranchesResult {
        current,
        default_branch,
        branches,
    })
}

async fn workspace_base(workspace: &Workspace) -> Result<String> {
    match workspace.default_branch.clone() {
        Some(base) => Ok(base),
        None => {
            git_ok(
                Path::new(&workspace.path),
                &["rev-parse", "--abbrev-ref", "HEAD"],
            )
            .await
        }
    }
}

fn is_github_remote(remote: &str) -> bool {
    remote.contains("github.com")
}

fn github_slug(remote: &str) -> Option<(String, String)> {
    let trimmed = remote.trim().trim_end_matches(".git");
    let path = trimmed
        .strip_prefix("git@github.com:")
        .or_else(|| trimmed.strip_prefix("ssh://git@github.com/"))
        .or_else(|| trimmed.strip_prefix("https://github.com/"))
        .or_else(|| trimmed.strip_prefix("http://github.com/"))?;
    let mut parts = path.split('/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some((owner.to_string(), repo.to_string()))
}

fn compare_url(remote: &str, base: &str, branch: &str) -> Option<String> {
    let (owner, repo) = github_slug(remote)?;
    Some(format!(
        "https://github.com/{owner}/{repo}/compare/{base}...{branch}?expand=1"
    ))
}

async fn gh_available() -> bool {
    tokio::process::Command::new("gh")
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .await
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn pr_body(todo: Option<&Todo>) -> String {
    let mut body = String::new();
    if let Some(todo) = todo {
        if !todo.description.trim().is_empty() {
            body.push_str(todo.description.trim());
            body.push_str("\n\n");
        }
        if !todo.done_when.trim().is_empty() {
            body.push_str("完成标准：");
            body.push_str(todo.done_when.trim());
            body.push_str("\n\n");
        }
        if let Some(source) = &todo.source {
            if source.kind == agenta_protocol::SourceKind::Github {
                if let Some(external_id) = source.external_id.as_deref() {
                    // Only an issue is closed by this PR. A review request is
                    // already a PR; do not emit `Fixes #N` for it.
                    let issue_number = external_id
                        .strip_prefix("issue-")
                        .or_else(|| external_id.strip_prefix('#'))
                        .or_else(|| {
                            external_id
                                .chars()
                                .all(|ch| ch.is_ascii_digit())
                                .then_some(external_id)
                        });
                    if let Some(number) = issue_number {
                        if number.chars().all(|ch| ch.is_ascii_digit()) && !number.is_empty() {
                            body.push_str(&format!("Fixes #{number}\n\n"));
                        }
                    } else if let Some(number) = external_id.strip_prefix("pr-") {
                        if number.chars().all(|ch| ch.is_ascii_digit()) && !number.is_empty() {
                            body.push_str(&format!("关联 PR #{number}\n\n"));
                        }
                    }
                }
                if let Some(url) = source.url.as_deref() {
                    body.push_str(&format!("来源：{url}\n"));
                }
            }
        }
    }
    body.push_str("由 Agenta 自动创建。");
    body
}

async fn finish_github(
    cwd: &Path,
    remote: &str,
    base: &str,
    branch: &str,
    todo: Option<&Todo>,
    commit: Option<String>,
) -> Result<SessionFinishResult> {
    let title = todo
        .map(|todo| todo.title.as_str())
        .unwrap_or("Agenta session changes");
    let manual_url = compare_url(remote, base, branch);
    let range = format!("{base}..{branch}");
    let count = git_ok(cwd, &["rev-list", "--count", &range]).await?;
    if count.trim() == "0" {
        return Ok(SessionFinishResult {
            merged: false,
            mode: "manual".to_string(),
            pushed: false,
            commit,
            branch: Some(branch.to_string()),
            base_branch: Some(base.to_string()),
            remote: Some(remote.to_string()),
            pr_url: manual_url,
            pr_number: None,
            message: "没有可推送的提交".to_string(),
        });
    }

    let push = git_allow_failure(cwd, &["push", "-u", "origin", branch]).await?;
    if !push.status.success() {
        let stderr = String::from_utf8_lossy(&push.stderr).trim().to_string();
        return Ok(SessionFinishResult {
            merged: false,
            mode: "manual".to_string(),
            pushed: false,
            commit,
            branch: Some(branch.to_string()),
            base_branch: Some(base.to_string()),
            remote: Some(remote.to_string()),
            pr_url: manual_url,
            pr_number: None,
            message: format!("分支还没有推送（{stderr}）。可以手动 push 后再用下面的链接创建 PR。"),
        });
    }

    if !gh_available().await {
        return Ok(SessionFinishResult {
            merged: false,
            mode: "manual".to_string(),
            pushed: true,
            commit,
            branch: Some(branch.to_string()),
            base_branch: Some(base.to_string()),
            remote: Some(remote.to_string()),
            pr_url: manual_url,
            pr_number: None,
            message: "分支已推送。未安装 gh，打开链接创建 PR。".to_string(),
        });
    }

    let slug = github_slug(remote).unwrap_or_default();
    let repo_arg = format!("{}/{}", slug.0, slug.1);
    let body = pr_body(todo);
    let output = tokio::process::Command::new("gh")
        .args([
            "pr", "create", "--repo", &repo_arg, "--base", base, "--head", branch, "--title",
            title, "--body", &body,
        ])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .output()
        .await
        .context("运行 gh pr create 失败")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Ok(SessionFinishResult {
            merged: false,
            mode: "manual".to_string(),
            pushed: true,
            commit,
            branch: Some(branch.to_string()),
            base_branch: Some(base.to_string()),
            remote: Some(remote.to_string()),
            pr_url: manual_url,
            pr_number: None,
            message: format!("分支已推送，但 gh 创建 PR 失败：{stderr}"),
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let pr_url = stdout
        .lines()
        .find(|line| line.trim().starts_with("https://github.com/"))
        .map(|line| line.trim().to_string())
        .or_else(|| manual_url.clone());
    let pr_number = pr_url
        .as_deref()
        .and_then(|url| url.split("/pull/").nth(1))
        .and_then(|rest| rest.split(|ch: char| !ch.is_ascii_digit()).next())
        .and_then(|number| number.parse::<u64>().ok());
    Ok(SessionFinishResult {
        merged: false,
        mode: "pr".to_string(),
        pushed: true,
        commit,
        branch: Some(branch.to_string()),
        base_branch: Some(base.to_string()),
        remote: Some(remote.to_string()),
        pr_url,
        pr_number,
        message: "已创建 GitHub PR".to_string(),
    })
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

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_group_views_keep_skills_separate_and_share_rollouts() -> Result<()> {
        let root =
            std::env::temp_dir().join(format!("agenta-codex-layout-{}", uuid::Uuid::new_v4()));
        let native = root.join("codex");
        let shared = root.join("shared");
        let rollouts = root.join("rollouts");
        let first = root.join("first");
        let second = root.join("second");

        for skill in [
            native.join("skills/alpha"),
            native.join("skills/default"),
            shared.join("beta"),
        ] {
            tokio::fs::create_dir_all(&skill).await?;
            tokio::fs::write(skill.join("SKILL.md"), "---\nname: test\n---").await?;
        }
        tokio::fs::create_dir_all(rollouts.join("sessions")).await?;
        tokio::fs::write(native.join("auth.json"), "fixture").await?;
        tokio::fs::write(rollouts.join("sessions/existing.jsonl"), "legacy").await?;

        let roots = [native.join("skills"), shared];
        let alpha = ["alpha".to_string()];
        let beta = ["beta".to_string()];
        tokio::try_join!(
            prepare_codex_home(&native, &first, &rollouts, &roots, Some(&alpha)),
            prepare_codex_home(&native, &second, &rollouts, &roots, Some(&beta)),
        )?;
        assert!(first.join("auth.json").is_symlink());
        assert_eq!(second.join("auth.json").canonicalize()?, native.join("auth.json").canonicalize()?);
        assert!(first.join("skills/alpha/SKILL.md").is_file());
        assert!(second.join("skills/beta/SKILL.md").is_file());
        assert!(!first.join("skills/beta").exists());
        assert!(!second.join("skills/alpha").exists());
        assert_eq!(
            tokio::fs::read_to_string(first.join("sessions/existing.jsonl")).await?,
            "legacy"
        );

        prepare_codex_home(&native, &first, &rollouts, &roots, None).await?;
        assert!(first.join("skills/default/SKILL.md").is_file());
        prepare_codex_home(&native, &first, &rollouts, &roots, Some(&[])).await?;
        assert!(!first.join("skills/default").exists());
        assert!(second.join("skills/beta/SKILL.md").is_file());

        tokio::fs::remove_dir_all(root).await?;
        Ok(())
    }

    #[test]
    fn slug_is_branch_safe() {
        assert_eq!(slugify("Fix 429 / gateway bug"), "fix-429-gateway-bug");
        assert_eq!(
            slugify("Qwen3-235B 在 H20 上 TPOT 降 15%"),
            "qwen3-235b-h20-tpot-15"
        );
        assert_eq!(slugify("中文标题"), "todo");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_home_links_plugin_caches_and_bundled_marketplaces() -> Result<()> {
        let root =
            std::env::temp_dir().join(format!("agenta-codex-plugins-{}", uuid::Uuid::new_v4()));
        let native = root.join("codex");
        let target = root.join("session");
        let rollouts = root.join("rollouts");

        for dir in [
            native.join("plugins/cache/openai-bundled/browser"),
            native.join("plugins/cache/openai-primary-runtime/pdf"),
            native.join(".tmp/bundled-marketplaces/openai-bundled/plugins/browser"),
        ] {
            tokio::fs::create_dir_all(&dir).await?;
        }
        tokio::fs::create_dir_all(rollouts.join("sessions")).await?;
        tokio::fs::write(
            native.join("plugins/cache/openai-bundled/browser/plugin.json"),
            "{}",
        )
        .await?;
        tokio::fs::write(
            native.join("plugins/cache/openai-primary-runtime/pdf/plugin.json"),
            "{}",
        )
        .await?;
        tokio::fs::write(
            native.join(".tmp/bundled-marketplaces/openai-bundled/.materialization-key"),
            "{}",
        )
        .await?;
        tokio::fs::write(native.join("auth.json"), "fixture").await?;
        tokio::fs::write(
            native.join("config.toml"),
            "[marketplaces.openai-bundled]\n",
        )
        .await?;
        tokio::fs::write(native.join("opencodex-catalog.json"), "{}").await?;
        tokio::fs::write(native.join(".codex-global-state.sqlite"), "private").await?;
        tokio::fs::write(native.join("auth.json.lock"), "").await?;

        prepare_codex_home(&native, &target, &rollouts, &[], Some(&[])).await?;

        assert!(target.join("auth.json").is_symlink());
        assert!(target.join("config.toml").is_symlink());
        assert_eq!(
            target.join("config.toml").canonicalize()?,
            native.join("config.toml").canonicalize()?
        );
        assert!(target.join("plugins/cache").is_dir());
        assert!(!target.join("plugins/cache").is_symlink());
        assert!(target.join("plugins/cache/openai-bundled").is_dir());
        assert!(!target.join("plugins/cache/openai-bundled").is_symlink());
        assert!(target
            .join("plugins/cache/openai-bundled/browser")
            .is_symlink());
        assert_eq!(
            target
                .join("plugins/cache/openai-bundled/browser")
                .canonicalize()?,
            native
                .join("plugins/cache/openai-bundled/browser")
                .canonicalize()?
        );
        assert!(target
            .join("plugins/cache/openai-primary-runtime/pdf/plugin.json")
            .is_file());
        assert!(target
            .join(".tmp/bundled-marketplaces/openai-bundled")
            .is_symlink());
        assert!(target
            .join(".tmp/bundled-marketplaces/openai-bundled/.materialization-key")
            .is_file());
        assert!(!target.join(".codex-global-state.sqlite").exists());
        assert!(!target.join("auth.json.lock").exists());
        assert!(target.join("sessions").is_dir());

        tokio::fs::remove_dir_all(root).await?;
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_home_restore_preserves_real_cache_dirs_and_repairs_links() -> Result<()> {
        let root =
            std::env::temp_dir().join(format!("agenta-codex-restore-{}", uuid::Uuid::new_v4()));
        let native = root.join("codex");
        let target = root.join("session");
        let rollouts = root.join("rollouts");

        for dir in [
            native.join("plugins/cache/openai-curated-remote/gmail"),
            native.join("plugins/cache/openai-bundled/browser"),
            native.join("plugins/cache/openai-bundled/chrome"),
            native.join(".tmp/bundled-marketplaces/openai-bundled"),
        ] {
            tokio::fs::create_dir_all(&dir).await?;
        }
        tokio::fs::write(
            native.join("plugins/cache/openai-curated-remote/gmail/plugin.json"),
            "{}",
        )
        .await?;
        tokio::fs::write(
            native.join("plugins/cache/openai-bundled/browser/plugin.json"),
            "{}",
        )
        .await?;
        tokio::fs::write(
            native.join("plugins/cache/openai-bundled/chrome/plugin.json"),
            "{}",
        )
        .await?;
        tokio::fs::create_dir_all(rollouts.join("sessions")).await?;

        // Codex already synced Gmail into this session home; keep it intact.
        let restored_gmail = target.join("plugins/cache/openai-curated-remote/gmail");
        tokio::fs::create_dir_all(&restored_gmail).await?;
        tokio::fs::write(restored_gmail.join("local-note.txt"), "kept").await?;
        // A previous run left dangling links behind; they must be repaired.
        tokio::fs::create_dir_all(target.join("plugins/cache/openai-bundled")).await?;
        std::os::unix::fs::symlink(
            root.join("missing-chrome"),
            target.join("plugins/cache/openai-bundled/chrome"),
        )?;
        tokio::fs::create_dir_all(target.join(".tmp/bundled-marketplaces")).await?;
        std::os::unix::fs::symlink(
            root.join("missing-marketplace"),
            target.join(".tmp/bundled-marketplaces/openai-bundled"),
        )?;

        prepare_codex_home(&native, &target, &rollouts, &[], Some(&[])).await?;

        assert!(!restored_gmail.is_symlink());
        assert_eq!(
            tokio::fs::read_to_string(restored_gmail.join("local-note.txt")).await?,
            "kept"
        );
        assert!(target
            .join("plugins/cache/openai-bundled/browser")
            .is_symlink());
        assert!(target
            .join("plugins/cache/openai-bundled/chrome")
            .is_symlink());
        assert_eq!(
            target
                .join("plugins/cache/openai-bundled/chrome")
                .canonicalize()?,
            native
                .join("plugins/cache/openai-bundled/chrome")
                .canonicalize()?
        );
        assert!(target
            .join(".tmp/bundled-marketplaces/openai-bundled")
            .is_symlink());
        assert_eq!(
            target
                .join(".tmp/bundled-marketplaces/openai-bundled")
                .canonicalize()?,
            native
                .join(".tmp/bundled-marketplaces/openai-bundled")
                .canonicalize()?
        );

        tokio::fs::remove_dir_all(root).await?;
        Ok(())
    }

    #[tokio::test]
    async fn codex_home_without_plugin_sources_still_prepares() -> Result<()> {
        let root =
            std::env::temp_dir().join(format!("agenta-codex-noplugins-{}", uuid::Uuid::new_v4()));
        let native = root.join("codex");
        let target = root.join("session");
        let rollouts = root.join("rollouts");

        tokio::fs::create_dir_all(&native).await?;
        tokio::fs::create_dir_all(rollouts.join("sessions")).await?;
        tokio::fs::write(native.join("auth.json"), "fixture").await?;

        prepare_codex_home(&native, &target, &rollouts, &[], Some(&[])).await?;

        assert!(!target.join("plugins").exists());
        assert!(!target.join(".tmp").exists());
        assert!(target.join("sessions").is_dir());

        tokio::fs::remove_dir_all(root).await?;
        Ok(())
    }

    #[test]
    fn parses_github_remotes() {
        assert_eq!(
            github_slug("git@github.com:acme/agenta.git"),
            Some(("acme".to_string(), "agenta".to_string()))
        );
        assert_eq!(
            github_slug("https://github.com/acme/agenta"),
            Some(("acme".to_string(), "agenta".to_string()))
        );
        assert_eq!(
            github_slug("ssh://git@github.com/acme/agenta.git"),
            Some(("acme".to_string(), "agenta".to_string()))
        );
        assert_eq!(github_slug("git@gitlab.com:acme/agenta.git"), None);
        assert_eq!(
            compare_url("git@github.com:acme/agenta.git", "main", "agenta/fix"),
            Some("https://github.com/acme/agenta/compare/main...agenta/fix?expand=1".to_string())
        );
    }

    #[test]
    fn pr_body_links_github_issue() {
        use agenta_protocol::{SourceKind, SourceRef};
        let mut todo = Todo::new("Fix issue");
        todo.description = "Details".to_string();
        todo.done_when = "Tests pass".to_string();
        todo.source = Some(SourceRef {
            kind: SourceKind::Github,
            label: "issue".to_string(),
            url: Some("https://github.com/acme/agenta/issues/42".to_string()),
            external_id: Some("42".to_string()),
            detail: None,
        });
        let body = pr_body(Some(&todo));
        assert!(body.contains("Fixes #42"));
        assert!(body.contains("Tests pass"));
    }

    #[tokio::test]
    async fn github_finish_pushes_branch_without_gh() {
        use agenta_protocol::{Effort, RuntimeKind, SessionStatus, Workspace, WorkspaceKind};
        use chrono::Utc;

        if gh_available().await {
            // This test asserts the no-gh fallback. Do not risk creating a real
            // PR in an environment where gh is installed and authenticated.
            return;
        }

        let root = std::env::temp_dir().join(format!("agenta-node-gh-{}", uuid::Uuid::new_v4()));
        let repo = root.join("repo");
        let remote = root.join("remote.git");
        tokio::fs::create_dir_all(&repo).await.unwrap();
        let bare = tokio::process::Command::new("git")
            .args(["init", "--bare", remote.to_str().unwrap()])
            .output()
            .await
            .unwrap();
        assert!(bare.status.success());
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.email", "test@example.com"],
            vec!["config", "user.name", "Test"],
            vec![
                "remote",
                "add",
                "origin",
                "https://github.com/acme/agenta.git",
            ],
        ] {
            let output = tokio::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .output()
                .await
                .unwrap();
            assert!(output.status.success(), "git {args:?} failed");
        }
        // Route the fake GitHub URL to a local bare repository so the test can
        // exercise the push path without network access.
        let rewrite_target = remote.with_extension("");
        let rewrite = format!("url.file://{}.insteadOf", rewrite_target.display());
        let output = tokio::process::Command::new("git")
            .args(["config", &rewrite, "https://github.com/acme/agenta"])
            .current_dir(&repo)
            .output()
            .await
            .unwrap();
        assert!(output.status.success());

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
            git_remote: Some("https://github.com/acme/agenta".to_string()),
            default_branch: Some("main".to_string()),
            default_group_id: None,
            created_at: Utc::now(),
        };
        let todo = Todo::new("GitHub change");
        let manager = WorktreeManager::new(&root);
        let info = manager
            .ensure(Some(&workspace), Some(&todo), "session-gh")
            .await
            .unwrap();
        tokio::fs::write(Path::new(&info.path).join("new.txt"), "new\n")
            .await
            .unwrap();

        let now = Utc::now();
        let session = Session {
            native_artifact_origins: None,
            agent_name_snapshot: None,
            agent_color_snapshot: None,
            group_name_snapshot: None,
            id: "session-gh".to_string(),
            todo_id: Some(todo.id.clone()),
            agent_id: "agent".to_string(),
            group_id: None,
            membership_id: None,
            workspace_id: Some(workspace.id.clone()),
            worktree_path: Some(info.path.clone()),
            branch: info.branch.clone(),
            base_branch: info.base_branch.clone(),
            runtime: RuntimeKind::Fake,
            model: "fake".to_string(),
            effort: Effort::Low,
            reasoning_effort: None,
            codex_options: None,
            acp_options: None,
            status: SessionStatus::WaitingInput,
            title: "test".to_string(),
            native_session_id: None,
            turn_id: None,
            pending_approval: None,
            unread: false,
            pending_async_question_ids: None,
            event_count: 0,
            created_at: now,
            updated_at: now,
            last_event_at: None,
            last_turn_at: None,
            last_turn_outcome: None,
            sidebar: None,
            codex_account_id: None,
            assignment: None,
            assignment_history: Vec::new(),
            default_approval_reviewer: Default::default(),
        };

        let diff = manager.diff(&session, Some(&workspace)).await.unwrap();
        assert!(diff.github);
        assert!(!diff.gh_available);
        assert_eq!(
            diff.remote.as_deref(),
            Some("https://github.com/acme/agenta")
        );

        let result = manager
            .finish(&session, &workspace, Some(&todo), false)
            .await
            .unwrap();
        assert!(!result.merged);
        assert_eq!(result.mode, "manual");
        assert!(result.pushed, "{}", result.message);
        assert!(result
            .pr_url
            .as_deref()
            .unwrap_or_default()
            .contains("/compare/main...agenta/"));

        tokio::fs::remove_dir_all(&root).await.ok();
    }

    #[tokio::test]
    async fn diff_and_merge_roundtrip() {
        verify_merge(false).await;
    }

    #[tokio::test]
    async fn github_local_only_merge() {
        verify_merge(true).await;
    }

    async fn verify_merge(local_only: bool) {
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

        if local_only {
            git_ok(
                &repo,
                &[
                    "remote",
                    "add",
                    "origin",
                    "https://github.com/example/repo.git",
                ],
            )
            .await
            .unwrap();
            git_ok(
                &repo,
                &[
                    "remote",
                    "set-url",
                    "--push",
                    "origin",
                    "file:///missing.git",
                ],
            )
            .await
            .unwrap();
        }
        let workspace = Workspace {
            id: "workspace".to_string(),
            name: "repo".to_string(),
            path: repo.to_string_lossy().to_string(),
            kind: WorkspaceKind::Repo,
            git_remote: None,
            default_branch: None,
            default_group_id: None,
            created_at: Utc::now(),
        };
        let todo = Todo::new("Test change");
        let manager = WorktreeManager::new(&root);
        let info = manager
            .ensure(Some(&workspace), Some(&todo), "session-1")
            .await
            .unwrap();
        // Advance the base after branching so its changes are excluded from review.
        tokio::fs::write(repo.join("README.md"), "hello\nbase change\n")
            .await
            .unwrap();
        git_ok(&repo, &["commit", "-am", "advance base"])
            .await
            .unwrap();
        let worktree = Path::new(&info.path);
        tokio::fs::write(worktree.join("staged.txt"), "staged\n")
            .await
            .unwrap();
        git_ok(worktree, &["add", "staged.txt"]).await.unwrap();
        let untracked = "test cases/新 fixture.txt";
        tokio::fs::create_dir(worktree.join("test cases"))
            .await
            .unwrap();
        tokio::fs::write(worktree.join(untracked), "new\n")
            .await
            .unwrap();

        let now = Utc::now();
        let session = Session {
            native_artifact_origins: None,
            agent_name_snapshot: None,
            agent_color_snapshot: None,
            group_name_snapshot: None,
            id: "session-1".to_string(),
            todo_id: Some(todo.id.clone()),
            agent_id: "agent".to_string(),
            group_id: None,
            membership_id: None,
            workspace_id: Some(workspace.id.clone()),
            worktree_path: Some(info.path.clone()),
            branch: info.branch.clone(),
            base_branch: info.base_branch.clone(),
            runtime: RuntimeKind::Fake,
            model: "fake".to_string(),
            effort: Effort::Low,
            reasoning_effort: None,
            codex_options: None,
            acp_options: None,
            status: SessionStatus::WaitingInput,
            title: "test".to_string(),
            native_session_id: None,
            turn_id: None,
            pending_approval: None,
            unread: false,
            pending_async_question_ids: None,
            event_count: 0,
            created_at: now,
            updated_at: now,
            last_event_at: None,
            last_turn_at: None,
            last_turn_outcome: None,
            sidebar: None,
            codex_account_id: None,
            assignment: None,
            assignment_history: Vec::new(),
            default_approval_reviewer: Default::default(),
        };

        let diff = manager.diff(&session, Some(&workspace)).await.unwrap();
        assert_eq!(diff.github, local_only);
        assert!(!diff.clean);
        assert!(diff.has_changes);
        assert_eq!(diff.ahead_commits, 0);
        assert_eq!(diff.base_branch.as_deref(), Some("main"));
        assert!(!diff.diff.contains("README.md"));
        assert!(diff
            .stat
            .lines()
            .any(|line| line == format!("?? {untracked}")));
        assert_eq!(
            diff.diff
                .lines()
                .filter(|line| line.starts_with("diff --git "))
                .count(),
            2
        );
        assert!(diff.diff.contains("fixture.txt"));
        assert!(diff.diff.contains("+new"));

        let mut running = session.clone();
        running.status = SessionStatus::Running;
        assert!(manager
            .finish(&running, &workspace, Some(&todo), local_only)
            .await
            .unwrap_err()
            .to_string()
            .contains("当前回合结束后可用"));
        assert!(
            !manager
                .diff(&session, Some(&workspace))
                .await
                .unwrap()
                .clean
        );

        // Finishing commits the session even when a dirty base blocks the merge.
        let local_draft = repo.join("local-draft.txt");
        tokio::fs::write(&local_draft, "base checkout only\n")
            .await
            .unwrap();
        let error = manager
            .finish(&session, &workspace, Some(&todo), local_only)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("主仓库有未提交改动"));
        assert!(!repo.join(untracked).exists());
        tokio::fs::remove_file(local_draft).await.unwrap();

        let committed = manager.diff(&session, Some(&workspace)).await.unwrap();
        assert!(committed.clean);
        assert!(committed.has_changes);
        assert_eq!(committed.ahead_commits, 1);
        assert!(committed.stat.contains("fixture.txt"));
        assert!(committed.diff.contains("+new"));
        assert!(!committed.stat.contains("README.md"));
        assert!(!committed.diff.contains("README.md"));

        let result = manager
            .finish(&session, &workspace, Some(&todo), local_only)
            .await
            .unwrap();
        assert!(result.merged);
        assert_eq!(result.mode, "merge");
        assert!(!result.pushed);
        assert!(repo.join(untracked).exists());
        let merged_diff = manager.diff(&session, Some(&workspace)).await.unwrap();
        assert!(merged_diff.clean);
        assert!(!merged_diff.has_changes);
        assert_eq!(merged_diff.ahead_commits, 0);
        assert!(merged_diff.stat.is_empty());
        assert!(merged_diff.diff.is_empty());

        manager
            .cleanup(&workspace, &info.path, info.branch.as_deref())
            .await
            .unwrap();
        assert!(!Path::new(&info.path).exists());
        assert!(manager.diff(&session, Some(&workspace)).await.is_err());
        let branches = tokio::process::Command::new("git")
            .args(["branch", "--list", "agenta/*"])
            .current_dir(&repo)
            .output()
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&branches.stdout).trim().is_empty());

        tokio::fs::remove_dir_all(&root).await.ok();
    }

    #[tokio::test]
    async fn ensure_with_base_branches_from_custom_branch_and_finish_merges_back_to_it() {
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
        tokio::fs::write(repo.join("base.txt"), "main\n")
            .await
            .unwrap();
        git_ok(&repo, &["add", "."]).await.unwrap();
        git_ok(&repo, &["commit", "-m", "init"]).await.unwrap();

        git_ok(&repo, &["checkout", "-b", "feature/release"])
            .await
            .unwrap();
        tokio::fs::write(repo.join("feature.txt"), "release-base\n")
            .await
            .unwrap();
        git_ok(&repo, &["add", "."]).await.unwrap();
        git_ok(&repo, &["commit", "-m", "feature commit"])
            .await
            .unwrap();

        let workspace = Workspace {
            id: "workspace".to_string(),
            name: "repo".to_string(),
            path: repo.to_string_lossy().to_string(),
            kind: WorkspaceKind::Repo,
            git_remote: None,
            default_branch: Some("main".to_string()),
            default_group_id: None,
            created_at: Utc::now(),
        };
        let todo = Todo::new("Feature work");
        let manager = WorktreeManager::new(&root);
        let info = manager
            .ensure_with_base(Some(&workspace), Some(&todo), "session-custom", Some("feature/release"))
            .await
            .unwrap();
        assert_eq!(info.base_branch.as_deref(), Some("feature/release"));
        let wt = Path::new(&info.path);
        assert!(wt.join("feature.txt").exists());

        tokio::fs::write(wt.join("task.txt"), "from worktree\n")
            .await
            .unwrap();
        let now = Utc::now();
        let session = Session {
            native_artifact_origins: None,
            agent_name_snapshot: None,
            agent_color_snapshot: None,
            group_name_snapshot: None,
            id: "session-custom".to_string(),
            todo_id: Some(todo.id.clone()),
            agent_id: "agent".to_string(),
            group_id: None,
            membership_id: None,
            workspace_id: Some(workspace.id.clone()),
            worktree_path: Some(info.path.clone()),
            branch: info.branch.clone(),
            base_branch: info.base_branch.clone(),
            runtime: RuntimeKind::Fake,
            model: "fake".to_string(),
            effort: Effort::Low,
            reasoning_effort: None,
            codex_options: None,
            acp_options: None,
            status: SessionStatus::WaitingInput,
            title: "test".to_string(),
            native_session_id: None,
            turn_id: None,
            pending_approval: None,
            unread: false,
            pending_async_question_ids: None,
            event_count: 0,
            created_at: now,
            updated_at: now,
            last_event_at: None,
            last_turn_at: None,
            last_turn_outcome: None,
            sidebar: None,
            codex_account_id: None,
            assignment: None,
            assignment_history: Vec::new(),
            default_approval_reviewer: Default::default(),
        };

        let diff = manager.diff(&session, Some(&workspace)).await.unwrap();
        assert_eq!(diff.base_branch.as_deref(), Some("feature/release"));
        assert!(!diff.diff.contains("feature.txt"));
        assert!(diff.diff.contains("task.txt"));

        let finished = manager
            .finish(&session, &workspace, Some(&todo), true)
            .await
            .unwrap();
        assert!(finished.merged);
        assert_eq!(finished.base_branch.as_deref(), Some("feature/release"));
        assert!(repo.join("task.txt").exists());

        git_ok(&repo, &["checkout", "main"]).await.unwrap();
        assert!(!repo.join("task.txt").exists());
        tokio::fs::remove_dir_all(&root).await.ok();
    }

    #[tokio::test]
    async fn ensure_with_base_rejects_missing_or_flag_like_branch() {
        use agenta_protocol::{Workspace, WorkspaceKind};
        use chrono::Utc;

        let root = std::env::temp_dir().join(format!("agenta-node-{}", uuid::Uuid::new_v4()));
        let repo = root.join("repo");
        tokio::fs::create_dir_all(&repo).await.unwrap();
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.email", "test@example.com"],
            vec!["config", "user.name", "Test"],
        ] {
            assert!(tokio::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .output()
                .await
                .unwrap()
                .status
                .success());
        }
        tokio::fs::write(repo.join("README.md"), "hello\n")
            .await
            .unwrap();
        git_ok(&repo, &["add", "."]).await.unwrap();
        git_ok(&repo, &["commit", "-m", "init"]).await.unwrap();

        let workspace = Workspace {
            id: "workspace".to_string(),
            name: "repo".to_string(),
            path: repo.to_string_lossy().to_string(),
            kind: WorkspaceKind::Repo,
            git_remote: None,
            default_branch: Some("main".to_string()),
            default_group_id: None,
            created_at: Utc::now(),
        };
        let manager = WorktreeManager::new(&root);

        let err_flag = manager
            .ensure_with_base(Some(&workspace), None, "s1", Some("--orphan"))
            .await
            .unwrap_err();
        assert!(err_flag.to_string().contains("无效的基线分支"));

        let err_missing = manager
            .ensure_with_base(Some(&workspace), None, "s2", Some("does-not-exist"))
            .await
            .unwrap_err();
        assert!(err_missing.to_string().contains("基线分支不存在"));

        tokio::fs::remove_dir_all(&root).await.ok();
    }

    #[tokio::test]
    async fn list_workspace_branches_orders_default_current_and_regular_before_agenta() {
        use agenta_protocol::{Workspace, WorkspaceKind};
        use chrono::Utc;

        let root = std::env::temp_dir().join(format!("agenta-node-{}", uuid::Uuid::new_v4()));
        let repo = root.join("repo");
        tokio::fs::create_dir_all(&repo).await.unwrap();
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.email", "test@example.com"],
            vec!["config", "user.name", "Test"],
        ] {
            assert!(tokio::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .output()
                .await
                .unwrap()
                .status
                .success());
        }
        tokio::fs::write(repo.join("README.md"), "hello\n")
            .await
            .unwrap();
        git_ok(&repo, &["add", "."]).await.unwrap();
        git_ok(&repo, &["commit", "-m", "init"]).await.unwrap();

        git_ok(&repo, &["branch", "agenta/temp-branch"])
            .await
            .unwrap();
        git_ok(&repo, &["checkout", "-b", "feature/current"])
            .await
            .unwrap();
        tokio::fs::write(repo.join("feat.txt"), "1\n")
            .await
            .unwrap();
        git_ok(&repo, &["add", "."]).await.unwrap();
        git_ok(&repo, &["commit", "-m", "feat"]).await.unwrap();

        let workspace = Workspace {
            id: "workspace".to_string(),
            name: "repo".to_string(),
            path: repo.to_string_lossy().to_string(),
            kind: WorkspaceKind::Repo,
            git_remote: None,
            default_branch: Some("main".to_string()),
            default_group_id: None,
            created_at: Utc::now(),
        };

        let listed = list_workspace_branches(&workspace).await.unwrap();
        assert_eq!(listed.default_branch.as_deref(), Some("main"));
        assert_eq!(listed.current.as_deref(), Some("feature/current"));
        assert_eq!(listed.branches[0], "main");
        assert_eq!(listed.branches[1], "feature/current");
        assert_eq!(listed.branches.last().map(String::as_str), Some("agenta/temp-branch"));

        tokio::fs::remove_dir_all(&root).await.ok();
    }
}
