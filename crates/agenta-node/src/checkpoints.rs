use crate::{short_id, WorktreeInfo, WorktreeManager};
use agenta_protocol::{Session, Workspace, WorkspaceKind};
use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ChangeSource {
    Turn { turn_id: String },
    Uncommitted,
    Base { branch: String },
    Commit { commit: String },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSources {
    pub git: bool,
    pub base_branch: Option<String>,
    pub branches: Vec<String>,
    pub commits: Vec<ReviewCommit>,
    pub turns: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct ReviewCommit {
    pub id: String,
    pub summary: String,
}

#[derive(Debug, Serialize)]
pub struct ChangeDiff {
    pub diff: String,
    pub stat: String,
}

#[derive(Debug, Clone, Copy)]
pub enum CheckpointPhase {
    Before,
    After,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Scope {
    session_id: String,
    cwd: PathBuf,
    git_dir: Option<PathBuf>,
    managed_repo: Option<PathBuf>,
}

impl Scope {
    fn can_read(&self, captured: &Self) -> bool {
        self == captured
            || (self.session_id == captured.session_id
                && self.managed_repo.is_some()
                && self.managed_repo == captured.managed_repo)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceCheckpoint {
    scope: Scope,
    tree: String,
    head: Option<String>,
    index_clean: bool,
}

#[derive(Serialize, Deserialize)]
struct TurnCheckpoint {
    turn_id: String,
    checkpoint: WorkspaceCheckpoint,
}

#[derive(Clone)]
struct Repo {
    root: PathBuf,
    git_dir: PathBuf,
    common_dir: PathBuf,
}

#[derive(Clone)]
pub struct DiscoveredRepo(Repo);

#[derive(Clone)]
pub struct ReviewWorkspace {
    scope: Scope,
    repo: Option<Repo>,
    storage: PathBuf,
}

pub struct GitBoundary<'a> {
    pub directory: &'a Path,
    pub trusted_linked_root: Option<&'a Path>,
}

impl WorktreeManager {
    /// Verify the linked checkout against the location assigned by ensure()
    /// and return its discovered repository metadata so callers can avoid a
    /// duplicate `git rev-parse` pass.
    pub async fn verify_checkout(
        &self,
        session: &Session,
        workspace: &Workspace,
        cwd: &Path,
    ) -> Result<Option<DiscoveredRepo>> {
        let Some(name) = session
            .branch
            .as_deref()
            .and_then(|branch| branch.strip_prefix("agenta/"))
        else {
            return Ok(None);
        };
        let suffix = short_id(&session.id);
        if workspace.kind != WorkspaceKind::Repo
            || suffix.is_empty()
            || !safe_component(name)
            || !name.ends_with(&format!("-{suffix}"))
        {
            return Ok(None);
        }
        let workspace_path = Path::new(&workspace.path);
        let Some(repo_name) = workspace_path.file_name() else {
            return Ok(None);
        };
        let Ok(root) = fs::canonicalize(&self.root).await else {
            return Ok(None);
        };
        if cwd != root.join(repo_name).join(name)
            || !fs::symlink_metadata(cwd.join(".git"))
                .await
                .is_ok_and(|entry| entry.is_file())
        {
            return Ok(None);
        }
        let (checkout, original) =
            tokio::try_join!(Repo::discover(cwd), Repo::discover(workspace_path))?;
        let (Some(checkout), Some(original)) = (checkout, original) else {
            return Ok(None);
        };
        let common = &original.common_dir;
        if checkout.root != cwd
            || checkout.git_dir.parent() != Some(common.join("worktrees").as_path())
            || checkout.common_dir != *common
        {
            return Ok(None);
        }
        let backlink = fs::read(checkout.git_dir.join("gitdir")).await?;
        let backlink = checkout.git_dir.join(path_from_output(&backlink)?);
        if fs::canonicalize(backlink).await? == cwd.join(".git") {
            Ok(Some(DiscoveredRepo(checkout)))
        } else {
            Ok(None)
        }
    }

    /// Verify the linked checkout against the location assigned by ensure().
    /// Checking the Git back pointer rules out an ordinary checkout or a copied
    /// .git pointer at that location.
    pub async fn owns_checkout(
        &self,
        session: &Session,
        workspace: &Workspace,
        cwd: &Path,
    ) -> Result<bool> {
        Ok(self.verify_checkout(session, workspace, cwd).await?.is_some())
    }

    pub async fn owns_scratch(&self, session_id: &str, cwd: &Path) -> bool {
        if !safe_component(session_id) {
            return false;
        }
        let Some(home) = self.root.parent() else {
            return false;
        };
        let Ok(home) = fs::canonicalize(home).await else {
            return false;
        };
        [home.join("scratch"), home.join("worktrees").join("scratch")]
            .iter()
            .any(|root| cwd == root.join(session_id))
    }
}

impl ReviewWorkspace {
    /// cwd and any Git boundary have already been checked against the session's
    /// group policy. A Git diff from a subdirectory is always scoped to cwd.
    pub async fn open(
        home: &Path,
        session_id: &str,
        cwd: PathBuf,
        git_boundary: Option<GitBoundary<'_>>,
        allow_plain: bool,
    ) -> Result<Option<Self>> {
        Self::open_with_repo(home, session_id, cwd, git_boundary, allow_plain, None).await
    }

    /// Open a review workspace, optionally reusing repository metadata from an
    /// earlier checkout verification pass.
    pub async fn open_with_repo(
        home: &Path,
        session_id: &str,
        cwd: PathBuf,
        git_boundary: Option<GitBoundary<'_>>,
        allow_plain: bool,
        discovered: Option<DiscoveredRepo>,
    ) -> Result<Option<Self>> {
        ensure!(safe_component(session_id), "无效的会话 ID");
        let mut repo = match discovered {
            Some(DiscoveredRepo(repo)) => Some(repo),
            None => Repo::discover(&cwd).await?,
        };
        if let (Some(repo_info), Some(boundary)) = (repo.as_ref(), git_boundary) {
            let metadata_in_scope = repo_info.git_dir.starts_with(boundary.directory)
                && repo_info.common_dir.starts_with(boundary.directory);
            if !repo_info.root.starts_with(boundary.directory)
                || (!metadata_in_scope
                    && boundary.trusted_linked_root != Some(repo_info.root.as_path()))
            {
                repo = None;
            }
        }
        if repo.is_none() && !allow_plain {
            return Ok(None);
        }
        Ok(Some(Self {
            scope: Scope {
                session_id: session_id.to_owned(),
                cwd,
                git_dir: repo.as_ref().map(|repo| repo.git_dir.clone()),
                managed_repo: None,
            },
            repo,
            storage: fs::canonicalize(home)
                .await?
                .join("checkpoints")
                .join(session_id),
        }))
    }

    pub fn cwd(&self) -> &Path {
        &self.scope.cwd
    }

    pub fn git_root(&self) -> Option<&Path> {
        self.repo.as_ref().map(|repo| repo.root.as_path())
    }

    /// Call after owns_checkout has verified a linked worktree. Its retained
    /// turn checkpoints remain reviewable after switching to a rewind checkout.
    pub async fn use_managed_checkout_identity(&mut self) -> Result<()> {
        let repo = self.repo.as_ref().context("会话没有 Git 仓库")?;
        ensure!(repo.root == self.scope.cwd, "需要独立 worktree 根目录");
        self.scope.managed_repo = Some(repo.common_dir.clone());
        Ok(())
    }

    pub async fn sources(&self, configured_base: Option<&str>) -> Result<ChangeSources> {
        let cwd = &self.scope.cwd;
        let (branches, commits, base_branch) = if self.repo.is_some() {
            let mut branches = review_branches(cwd).await?;
            let base_branch = configured_base
                .filter(|name| branches.iter().any(|branch| branch == *name))
                .map(str::to_owned)
                .or_else(|| {
                    ["main", "master"]
                        .into_iter()
                        .find(|name| branches.iter().any(|branch| branch == *name))
                        .map(str::to_owned)
                });
            if let Some(base) = base_branch.as_deref() {
                if let Some(position) = branches.iter().position(|branch| branch == base) {
                    if position > 0 {
                        let promoted = branches.remove(position);
                        branches.insert(0, promoted);
                    }
                }
            }
            let commits = if resolve_commit(cwd, "HEAD").await?.is_some() {
                git_text(
                    cwd,
                    &[
                        "log",
                        "--no-show-signature",
                        "--max-count=50",
                        "--format=%H%x00%s",
                        "HEAD",
                        "--",
                        ".",
                    ],
                )
                .await?
                .lines()
                .filter_map(|line| line.split_once('\0'))
                .map(|(id, summary)| ReviewCommit {
                    id: id.into(),
                    summary: summary.into(),
                })
                .collect()
            } else {
                Vec::new()
            };
            (branches, commits, base_branch)
        } else {
            (Vec::new(), Vec::new(), None)
        };
        Ok(ChangeSources {
            git: self.repo.is_some(),
            base_branch,
            branches,
            commits,
            turns: self.turns().await?,
        })
    }

    pub async fn diff(&self, source: &ChangeSource) -> Result<Option<ChangeDiff>> {
        match source {
            ChangeSource::Turn { turn_id } => {
                let Some(before) = self.checkpoint(turn_id, CheckpointPhase::Before).await? else {
                    return Ok(None);
                };
                let Some(after) = self.checkpoint(turn_id, CheckpointPhase::After).await? else {
                    return Ok(None);
                };
                let shadow = ShadowGit::at(self.storage.join("git"));
                Ok(Some(diff_trees(&shadow, &before.tree, &after.tree).await?))
            }
            ChangeSource::Uncommitted | ChangeSource::Base { .. } if self.repo.is_some() => {
                let cwd = &self.scope.cwd;
                let head = resolve_commit(cwd, "HEAD").await?;
                let base = if let ChangeSource::Base { branch } = source {
                    // Exact ref lookup avoids Git's revision syntax on a branch argument.
                    let Some(base_commit) = branch_oid(cwd, branch).await? else {
                        return Ok(None);
                    };
                    let Some(head) = head.as_deref() else {
                        return Ok(None);
                    };
                    let Some(ancestor) =
                        git_optional(cwd, &["merge-base", head, &base_commit]).await?
                    else {
                        return Ok(None);
                    };
                    Some(ancestor)
                } else {
                    head
                };
                Ok(Some(self.live_diff(base.as_deref()).await?))
            }
            ChangeSource::Commit { commit } if self.repo.is_some() => {
                self.commit_diff(commit).await
            }
            _ => Ok(None),
        }
    }

    pub async fn capture(&self) -> Result<WorkspaceCheckpoint> {
        let shadow = self.checkpoint_repo().await?;
        let (head, index_clean, tree) = tokio::try_join!(
            async {
                if self.repo.is_some() {
                    resolve_commit(&self.scope.cwd, "HEAD").await
                } else {
                    Ok(None)
                }
            },
            async {
                if self.repo.is_some() {
                    Box::pin(self.index_clean()).await
                } else {
                    Ok(false)
                }
            },
            Box::pin(self.snapshot(&shadow)),
        )?;
        Ok(WorkspaceCheckpoint {
            scope: self.scope.clone(),
            tree,
            head,
            index_clean,
        })
    }

    pub async fn capture_turn(&self, turn_id: &str, phase: CheckpointPhase) -> Result<bool> {
        if self.checkpoint(turn_id, phase).await?.is_some()
            || (matches!(phase, CheckpointPhase::After)
                && self
                    .checkpoint(turn_id, CheckpointPhase::Before)
                    .await?
                    .is_none())
        {
            return Ok(false);
        }
        let checkpoint = self.capture().await?;
        self.record(turn_id, phase, &checkpoint).await
    }

    pub async fn record(
        &self,
        turn_id: &str,
        phase: CheckpointPhase,
        checkpoint: &WorkspaceCheckpoint,
    ) -> Result<bool> {
        ensure!(checkpoint.scope == self.scope, "会话工作目录已经变化");
        if matches!(phase, CheckpointPhase::After)
            && !self
                .checkpoint(turn_id, CheckpointPhase::Before)
                .await?
                .is_some_and(|before| before.scope == checkpoint.scope)
        {
            return Ok(false);
        }
        let path = self.checkpoint_path(turn_id, phase)?;
        let data = serde_json::to_vec(&TurnCheckpoint {
            turn_id: turn_id.to_owned(),
            checkpoint: checkpoint.clone(),
        })?;
        secure_directory(path.parent().unwrap()).await?;
        let temp = TempDirectory::create(&self.storage)?;
        let pending = temp.0.join("checkpoint.json");
        fs::write(&pending, data).await?;
        // Publish only a complete record and keep the first successful capture.
        match fs::hard_link(pending, path).await {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    /// Stage the exact pre-turn files in a new checkout. The original checkout
    /// and index can remain open during preparation since only its private
    /// checkpoint and immutable Git objects are read.
    pub async fn prepare_rewind_checkout(
        &self,
        manager: &WorktreeManager,
        session: &Session,
        workspace: &Workspace,
        turn_id: &str,
        destination_id: &str,
    ) -> Result<Option<WorktreeInfo>> {
        let cwd = &self.scope.cwd;
        ensure!(
            manager.owns_checkout(session, workspace, cwd).await?,
            "只允许从 Agenta 独立 worktree 还原"
        );
        let Some(target) = self.checkpoint(turn_id, CheckpointPhase::Before).await? else {
            return Ok(None);
        };
        let head = target
            .head
            .as_deref()
            .filter(|head| valid_oid(head))
            .context("检查点没有可用的 Git 提交")?;
        ensure!(target.index_clean, "此检查点包含暂存改动，无法只还原文件");

        let shadow = ShadowGit::at(self.storage.join("git"));
        let entries = shadow
            .run(&["ls-tree", "-r", "-z", &target.tree], None)
            .await?;
        ensure!(
            nul_records(&entries)
                .all(|entry| entry.starts_with(b"100644 ") || entry.starts_with(b"100755 ")),
            "检查点包含符号链接或子模块"
        );

        let nonce = Uuid::parse_str(destination_id)
            .context("无效的还原目录 ID")?
            .simple();
        let name = format!("rewind-{nonce}-{}", short_id(&session.id));
        let branch = format!("agenta/{name}");
        let path = cwd.parent().context("无效的 worktree 目录")?.join(name);
        let path_str = path.to_str().context("无效的还原目录")?;
        ensure!(
            fs::symlink_metadata(&path)
                .await
                .is_err_and(|error| error.kind() == ErrorKind::NotFound),
            "还原目录已经存在"
        );
        let repo = Path::new(&workspace.path);
        let branch_ref = format!("refs/heads/{branch}");
        run(
            git(repo),
            &[
                "worktree",
                "add",
                "--no-checkout",
                "-b",
                &branch,
                path_str,
                head,
            ],
            None,
        )
        .await?;

        let restored = async {
            let owner = Session {
                worktree_path: Some(path_str.into()),
                branch: Some(branch.clone()),
                ..session.clone()
            };
            ensure!(
                manager
                    .owns_checkout(&owner, workspace, &fs::canonicalize(&path).await?)
                    .await?,
                "无法验证还原目录归属"
            );
            // Populate the real index of the new checkout from HEAD. Use a
            // private index for checkout-index to copy raw checkpoint bytes.
            run(git(&path), &["read-tree", head], None).await?;
            let temp = TempDirectory::create(&self.storage)?;
            let command = || {
                let mut command = shadow.worktree_command(&path);
                command.env("GIT_INDEX_FILE", temp.0.join("index"));
                command
            };
            run(command(), &["read-tree", &target.tree], None).await?;
            run(command(), &["checkout-index", "--all"], None).await?;
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if let Err(error) = restored {
            let cleanup = async {
                run(
                    git(repo),
                    &["worktree", "remove", "--force", "--", path_str],
                    None,
                )
                .await?;
                run(git(repo), &["update-ref", "-d", &branch_ref, head], None).await?;
                Ok::<_, anyhow::Error>(())
            }
            .await;
            if let Err(cleanup) = cleanup {
                tracing::warn!(%cleanup, %branch, "could not remove unpublished rewind worktree");
            }
            return Err(error);
        }
        Ok(Some(WorktreeInfo {
            path: path_str.into(),
            branch: Some(branch),
            base_branch: session.base_branch.clone(),
            is_worktree: true,
        }))
    }

    async fn index_clean(&self) -> Result<bool> {
        // The destination has a full index. A sparse checkpoint cannot be
        // materialized as a full checkout without inventing missing files.
        let sparse_fut = git_optional(
            &self.scope.cwd,
            &["config", "--bool", "--get", "core.sparseCheckout"],
        );
        let diff_fut = async {
            git(&self.scope.cwd)
                .args([
                    "diff",
                    "--cached",
                    "--quiet",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--",
                    ".",
                ])
                .output()
                .await
                .map_err(anyhow::Error::from)
        };
        let (sparse, result) = tokio::try_join!(sparse_fut, diff_fut)?;
        if sparse.as_deref() == Some("true") {
            return Ok(false);
        }
        match result.status.code() {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => bail!(
                "无法检查暂存区：{}",
                String::from_utf8_lossy(&result.stderr).trim()
            ),
        }
    }

    async fn checkpoint_repo(&self) -> Result<ShadowGit> {
        secure_directory(self.storage.parent().unwrap()).await?;
        secure_directory(&self.storage).await?;
        let path = self.storage.join("git");
        if !path.is_dir() {
            let temp = TempDirectory::create(&self.storage)?;
            let staging = temp.0.join("git");
            let format = self.object_format().await?;
            ShadowGit::init(&staging, &format, true).await?;
            match fs::rename(staging, &path).await {
                Ok(()) => (),
                Err(_) if path.is_dir() => (),
                Err(error) => return Err(error.into()),
            }
        }
        ensure!(
            fs::symlink_metadata(&path).await?.is_dir(),
            "检查点目录不可用"
        );
        Ok(ShadowGit::at(path))
    }

    fn checkpoint_path(&self, turn_id: &str, phase: CheckpointPhase) -> Result<PathBuf> {
        ensure!(!turn_id.is_empty() && turn_id.len() <= 100, "无效的回合 ID");
        let key: String = turn_id.bytes().map(|byte| format!("{byte:02x}")).collect();
        let phase = match phase {
            CheckpointPhase::Before => "before",
            CheckpointPhase::After => "after",
        };
        Ok(self
            .storage
            .join("turns")
            .join(format!("{key}.{phase}.json")))
    }

    async fn checkpoint(
        &self,
        turn_id: &str,
        phase: CheckpointPhase,
    ) -> Result<Option<WorkspaceCheckpoint>> {
        let path = self.checkpoint_path(turn_id, phase)?;
        let data = match fs::read(path).await {
            Ok(data) => data,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let record: TurnCheckpoint = serde_json::from_slice(&data)?;
        Ok(
            (record.turn_id == turn_id && self.scope.can_read(&record.checkpoint.scope))
                .then_some(record.checkpoint),
        )
    }

    async fn turns(&self) -> Result<Vec<String>> {
        let mut records = match fs::read_dir(self.storage.join("turns")).await {
            Ok(records) => records,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.into()),
        };
        let mut turns = Vec::new();
        while let Some(record) = records.next_entry().await? {
            if !record
                .file_name()
                .to_string_lossy()
                .ends_with(".after.json")
            {
                continue;
            }
            let data: TurnCheckpoint = serde_json::from_slice(&fs::read(record.path()).await?)?;
            if self.scope.can_read(&data.checkpoint.scope)
                && self
                    .checkpoint(&data.turn_id, CheckpointPhase::Before)
                    .await?
                    .is_some()
            {
                turns.push((record.metadata().await?.modified()?, data.turn_id));
            }
        }
        turns.sort_unstable_by(|a, b| b.cmp(a));
        Ok(turns.into_iter().map(|(_, id)| id).collect())
    }

    async fn object_format(&self) -> Result<String> {
        if self.repo.is_some() {
            git_text(&self.scope.cwd, &["rev-parse", "--show-object-format"]).await
        } else {
            Ok("sha1".into())
        }
    }

    async fn live_diff(&self, base: Option<&str>) -> Result<ChangeDiff> {
        let temp = TempDirectory::create(&std::env::temp_dir())?;
        let shadow =
            ShadowGit::init(&temp.0.join("git"), &self.object_format().await?, false).await?;
        let cwd = &self.scope.cwd;
        let objects = git_path(
            cwd,
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "objects",
            ],
        )
        .await?;
        // Alternates are read-only. The index and new objects belong to the
        // temporary repository even when the session uses a shared checkout.
        let mut alternate = objects.as_os_str().as_encoded_bytes().to_vec();
        ensure!(!alternate.contains(&b'\n'), "Git 对象目录包含换行符");
        alternate.push(b'\n');
        fs::write(shadow.path.join("objects/info/alternates"), alternate).await?;
        let empty = shadow.empty_tree().await?;
        let tree = self.snapshot(&shadow).await?;
        let base_tree = match base {
            Some(base) => self.tree_at(base).await?,
            None => None,
        };
        diff_trees(&shadow, base_tree.as_deref().unwrap_or(&empty), &tree).await
    }

    async fn tree_at(&self, commit: &str) -> Result<Option<String>> {
        let repo = self.repo.as_ref().context("会话没有 Git 仓库")?;
        let relative = self.scope.cwd.strip_prefix(&repo.root)?;
        if relative.as_os_str().is_empty() {
            let tree = git_text(&repo.root, &["rev-parse", &format!("{commit}^{{tree}}")]).await?;
            return Ok(Some(tree));
        }
        let cwd = relative.to_str().context("无效的 Git 目录")?;
        let listing = git_text(
            &repo.root,
            &["--literal-pathspecs", "ls-tree", "-d", commit, "--", cwd],
        )
        .await?;
        Ok(listing
            .split_once('\t')
            .and_then(|(entry, _)| entry.strip_prefix("040000 tree "))
            .map(str::to_owned))
    }

    async fn commit_diff(&self, commit: &str) -> Result<Option<ChangeDiff>> {
        if !valid_oid(commit) {
            return Ok(None);
        }
        let cwd = &self.scope.cwd;
        let Some(commit) = resolve_commit(cwd, commit).await? else {
            return Ok(None);
        };
        // First-parent comparison also works for merges. A root commit is
        // compared to the empty tree by diff-tree --root.
        let parents = git_text(cwd, &["rev-list", "--parents", "-n", "1", &commit]).await?;
        let args = if let Some(parent) = parents.split_whitespace().nth(1) {
            vec!["diff", parent, &commit, "--relative"]
        } else {
            vec![
                "diff-tree",
                "--root",
                "-r",
                "--no-commit-id",
                &commit,
                "--relative",
            ]
        };
        Ok(Some(render_diff(|| git(cwd), &args, &["."]).await?))
    }

    async fn snapshot(&self, shadow: &ShadowGit) -> Result<String> {
        let cwd = &self.scope.cwd;
        let temp = TempDirectory::create(shadow.path.parent().unwrap())?;
        let temp_index = temp.0.join("index");
        let persistent_index = self.storage.join("index");
        let reused_index = if fs::symlink_metadata(&persistent_index)
            .await
            .is_ok_and(|entry| entry.is_file())
        {
            fs::copy(&persistent_index, &temp_index).await.is_ok()
        } else {
            false
        };
        let existing_index_fut = async {
            if !reused_index {
                return Ok::<_, anyhow::Error>(None);
            }
            let mut command = shadow.worktree_command(cwd);
            command.env("GIT_INDEX_FILE", &temp_index);
            match run(command, &["ls-files", "-z"], None).await {
                Ok(bytes) => Ok(Some(bytes)),
                Err(_) => {
                    let _ = fs::remove_file(&temp_index).await;
                    Ok(None)
                }
            }
        };

        let (tracked, untracked, existing_index) = if self.repo.is_some() {
            tokio::try_join!(
                run(git(cwd), &["ls-files", "--stage", "-z", "--", "."], None),
                run(
                    git(cwd),
                    &[
                        "ls-files",
                        "--others",
                        "--exclude-standard",
                        "-z",
                        "--",
                        "."
                    ],
                    None
                ),
                existing_index_fut,
            )?
        } else {
            let (untracked, existing_index) = tokio::try_join!(
                run(
                    shadow.worktree_command(cwd),
                    &[
                        "ls-files",
                        "--others",
                        "--exclude-standard",
                        "-z",
                        "--",
                        ".",
                    ],
                    None,
                ),
                existing_index_fut,
            )?;
            (Vec::new(), untracked, existing_index)
        };
        let has_existing_index = existing_index.is_some();
        let cwd_owned = cwd.to_path_buf();
        let storage_parent = self.storage.parent().unwrap().to_path_buf();
        let (files, gitlinks, removed) = tokio::task::spawn_blocking(move || {
            let mut paths = BTreeSet::new();
            let mut gitlink_names = BTreeSet::new();
            let mut gitlinks = Vec::new();
            for entry in nul_records(&tracked) {
                let Some(tab) = entry.iter().position(|byte| *byte == b'\t') else {
                    bail!("无效的 Git 暂存区条目");
                };
                let (info, name) = (&entry[..tab], &entry[tab + 1..]);
                if let Some(link) = info
                    .strip_prefix(b"160000 ")
                    .and_then(|oid| oid.strip_suffix(b" 0"))
                {
                    gitlink_names.insert(name);
                    gitlinks.extend_from_slice(b"160000 ");
                    gitlinks.extend_from_slice(link);
                    gitlinks.push(b'\t');
                    gitlinks.extend_from_slice(name);
                    gitlinks.push(0);
                } else {
                    paths.insert(name);
                }
            }
            paths.extend(nul_records(&untracked));
            let mut kept_files = BTreeSet::new();
            let mut files = Vec::new();
            let mut dir_cache = std::collections::HashMap::new();
            for name in paths {
                let path = path_from_bytes(name)?;
                if !cwd_owned.join(&path).starts_with(&storage_parent)
                    && snapshot_file(&cwd_owned, &path, &mut dir_cache)?
                {
                    kept_files.insert(name);
                    files.extend_from_slice(name);
                    files.push(0);
                }
            }
            let mut removed = Vec::new();
            if let Some(existing_bytes) = existing_index.as_deref() {
                for name in nul_records(existing_bytes) {
                    if !kept_files.contains(name) && !gitlink_names.contains(name) {
                        removed.extend_from_slice(name);
                        removed.push(0);
                    }
                }
            }
            Ok::<_, anyhow::Error>((files, gitlinks, removed))
        })
        .await??;
        let tree = match build_snapshot_tree(shadow, cwd, &temp_index, &files, &gitlinks, &removed).await {
            Ok(tree) => tree,
            Err(_) if has_existing_index => {
                let _ = fs::remove_file(&temp_index).await;
                build_snapshot_tree(shadow, cwd, &temp_index, &files, &gitlinks, &[]).await?
            }
            Err(error) => return Err(error),
        };
        if fs::symlink_metadata(&temp_index).await.is_ok() {
            let _ = fs::rename(&temp_index, &persistent_index).await;
        }
        Ok(tree)
    }
}

async fn build_snapshot_tree(
    shadow: &ShadowGit,
    cwd: &Path,
    index_file: &Path,
    files: &[u8],
    gitlinks: &[u8],
    removed: &[u8],
) -> Result<String> {
    let command = || {
        let mut command = shadow.worktree_command(cwd);
        command.env("GIT_INDEX_FILE", index_file);
        command
    };
    if !removed.is_empty() {
        run(
            command(),
            &["update-index", "--force-remove", "-z", "--stdin"],
            Some(removed),
        )
        .await?;
    }
    if !files.is_empty() {
        run(
            command(),
            &[
                "--literal-pathspecs",
                "add",
                "--force",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
            ],
            Some(files),
        )
        .await?;
    }
    if !gitlinks.is_empty() {
        run(
            command(),
            &["update-index", "-z", "--index-info"],
            Some(gitlinks),
        )
        .await?;
    }
    Ok(output_text(&run(command(), &["write-tree"], None).await?)
        .trim()
        .to_owned())
}

impl Repo {
    async fn discover(cwd: &Path) -> Result<Option<Self>> {
        let output = git(cwd)
            .args([
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
                "--git-dir",
                "--git-common-dir",
            ])
            .output()
            .await?;
        if !output.status.success() {
            return Ok(None);
        }
        let raw = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
        let mut lines = raw.split(|byte| *byte == b'\n');
        let (Some(top), Some(git_dir), Some(common)) = (lines.next(), lines.next(), lines.next())
        else {
            bail!("git rev-parse 输出格式无效");
        };
        let (root, git_dir, common_dir) = tokio::try_join!(
            fs::canonicalize(path_from_bytes(top)?),
            fs::canonicalize(path_from_bytes(git_dir)?),
            fs::canonicalize(path_from_bytes(common)?),
        )?;
        Ok(Some(Self {
            root,
            git_dir,
            common_dir,
        }))
    }
}

struct ShadowGit {
    path: PathBuf,
}

impl ShadowGit {
    fn at(path: PathBuf) -> Self {
        Self { path }
    }

    async fn init(path: &Path, format: &str, raw: bool) -> Result<Self> {
        ensure!(matches!(format, "sha1" | "sha256"), "不支持的 Git 对象格式");
        let mut command = private_git(path.parent().unwrap());
        command
            .args(["init", "--bare", "--template="])
            .arg(format!("--object-format={format}"))
            .arg(path);
        run(command, &[], None).await?;
        if raw {
            fs::create_dir_all(path.join("info")).await?;
            // Rewind works on file bytes, including the checkout's EOL and
            // encoding. Mark the captured blobs so add stores them verbatim.
            fs::write(
                path.join("info/attributes"),
                "* -text -eol -crlf -filter -ident -working-tree-encoding\n",
            )
            .await?;
        }
        Ok(Self::at(path.to_owned()))
    }

    fn command(&self) -> Command {
        let mut command = private_git(&self.path);
        command
            .args(["-c", "core.compression=1", "-c", "core.looseCompression=1"])
            .arg("--git-dir")
            .arg(&self.path);
        command
    }

    fn worktree_command(&self, cwd: &Path) -> Command {
        let mut command = self.command();
        command.current_dir(cwd).arg("--work-tree").arg(cwd);
        command
    }

    async fn run(&self, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
        run(self.command(), args, input).await
    }

    async fn empty_tree(&self) -> Result<String> {
        Ok(output_text(&self.run(&["mktree"], Some(b"")).await?)
            .trim()
            .to_owned())
    }
}

struct TempDirectory(PathBuf);

impl TempDirectory {
    fn create(parent: &Path) -> Result<Self> {
        let path = parent.join(format!("agenta-checkpoint-{}", Uuid::new_v4()));
        create_private_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for TempDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn secure_directory(path: &Path) -> Result<()> {
    match create_private_dir(path) {
        Ok(()) => Ok(()),
        Err(error)
            if error.kind() == ErrorKind::AlreadyExists
                && fs::symlink_metadata(path).await?.is_dir() =>
        {
            Ok(())
        }
        Err(error) => Err(error.into()),
    }
}

fn create_private_dir(path: &Path) -> std::io::Result<()> {
    let mut directory = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(path)
}

fn safe_component(value: &str) -> bool {
    !value.is_empty()
        && Path::new(value)
            .file_name()
            .is_some_and(|name| name == value)
}

fn valid_oid(oid: &str) -> bool {
    matches!(oid.len(), 40 | 64) && oid.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn nul_records(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    bytes
        .split(|byte| *byte == 0)
        .filter(|entry| !entry.is_empty())
}

fn path_from_bytes(bytes: &[u8]) -> Result<PathBuf> {
    #[cfg(unix)]
    {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        Ok(Path::new(OsStr::from_bytes(bytes)).to_owned())
    }
    #[cfg(not(unix))]
    {
        Ok(PathBuf::from(std::str::from_utf8(bytes)?))
    }
}

fn path_from_output(bytes: &[u8]) -> Result<PathBuf> {
    path_from_bytes(bytes.strip_suffix(b"\n").unwrap_or(bytes))
}

fn snapshot_file(
    cwd: &Path,
    relative: &Path,
    dir_cache: &mut std::collections::HashMap<PathBuf, bool>,
) -> Result<bool> {
    let mut path = cwd.to_owned();
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return Ok(false);
        };
        if name.eq_ignore_ascii_case(".git") {
            return Ok(false);
        }
        path.push(name);
        if components.peek().is_none() {
            let entry = match std::fs::symlink_metadata(&path) {
                Ok(entry) => entry,
                Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
                Err(error) => return Err(error.into()),
            };
            return Ok(entry.is_file() || entry.file_type().is_symlink());
        }
        let is_dir = if let Some(&cached) = dir_cache.get(&path) {
            cached
        } else {
            let is_dir = match std::fs::symlink_metadata(&path) {
                Ok(entry) => entry.is_dir(),
                Err(error) if error.kind() == ErrorKind::NotFound => false,
                Err(error) => return Err(error.into()),
            };
            dir_cache.insert(path.clone(), is_dir);
            is_dir
        };
        if !is_dir {
            return Ok(false);
        }
    }
    Ok(false)
}

fn output_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn git(cwd: &Path) -> Command {
    let mut command = Command::new("git");
    command
        .current_dir(cwd)
        .kill_on_drop(true)
        .stdin(Stdio::null());
    for variable in [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_CONFIG",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_EXTERNAL_DIFF",
        "GIT_ATTR_SOURCE",
        "GIT_PREFIX",
        "GIT_QUARANTINE_PATH",
    ] {
        command.env_remove(variable);
    }
    command
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .args([
            "--no-pager",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "gc.auto=0",
            "-c",
            "maintenance.auto=false",
        ]);
    command
}

fn private_git(cwd: &Path) -> Command {
    let mut command = git(cwd);
    command
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ATTR_NOSYSTEM", "1");
    command
}

async fn run(mut command: Command, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
    command.args(args);
    if input.is_some() {
        command.stdin(Stdio::piped());
    }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdin = child.stdin.take();
    let (output, sent) = tokio::join!(child.wait_with_output(), async {
        if let (Some(mut stdin), Some(input)) = (stdin, input) {
            stdin.write_all(input).await?;
        }
        std::io::Result::Ok(())
    });
    let output = output?;
    ensure!(
        output.status.success(),
        "git {} 失败：{}",
        args.join(" "),
        output_text(&output.stderr).trim()
    );
    sent?;
    Ok(output.stdout)
}

async fn git_optional(cwd: &Path, args: &[&str]) -> Result<Option<String>> {
    let output = git(cwd).args(args).output().await?;
    Ok(output.status.success().then(|| {
        output_text(&output.stdout)
            .trim_end_matches('\n')
            .to_owned()
    }))
}

async fn git_text(cwd: &Path, args: &[&str]) -> Result<String> {
    Ok(output_text(&run(git(cwd), args, None).await?)
        .trim_end_matches('\n')
        .to_owned())
}

async fn git_path(cwd: &Path, args: &[&str]) -> Result<PathBuf> {
    fs::canonicalize(path_from_output(&run(git(cwd), args, None).await?)?)
        .await
        .map_err(Into::into)
}

async fn resolve_commit(cwd: &Path, rev: &str) -> Result<Option<String>> {
    let rev = format!("{rev}^{{commit}}");
    git_optional(cwd, &["rev-parse", "--verify", "--end-of-options", &rev]).await
}

const BRANCH_NAMESPACES: [&str; 2] = ["refs/heads/", "refs/remotes/"];

fn branch_sort_key(name: &str, is_remote: bool) -> (u8, &str) {
    let tier = if !is_remote {
        if name == "main" {
            0
        } else if name == "master" {
            1
        } else if !name.starts_with("agenta/") {
            2
        } else {
            6
        }
    } else if matches!(name, "origin/main" | "origin/master") {
        3
    } else if name
        .split_once('/')
        .is_some_and(|(_, branch)| branch.starts_with("agenta/"))
        || name.starts_with("agenta/")
    {
        5
    } else {
        4
    };
    (tier, name)
}

async fn review_branches(cwd: &Path) -> Result<Vec<String>> {
    let refs = git_text(
        cwd,
        &[
            "for-each-ref",
            "--format=%(refname)%09%(symref)",
            BRANCH_NAMESPACES[0],
            BRANCH_NAMESPACES[1],
        ],
    )
    .await?;
    let mut seen: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
    for line in refs.lines() {
        let Some((reference, symref)) = line.split_once('\t') else {
            continue;
        };
        if !symref.is_empty() {
            continue;
        }
        for (index, namespace) in BRANCH_NAMESPACES.iter().enumerate() {
            let is_remote = index == 1;
            if let Some(name) = reference.strip_prefix(namespace) {
                seen.entry(name.to_owned())
                    .and_modify(|existing_remote| *existing_remote &= is_remote)
                    .or_insert(is_remote);
                break;
            }
        }
    }
    let mut entries = seen.into_iter().collect::<Vec<_>>();
    entries.sort_by(|(a_name, a_remote), (b_name, b_remote)| {
        branch_sort_key(a_name, *a_remote).cmp(&branch_sort_key(b_name, *b_remote))
    });
    Ok(entries.into_iter().map(|(name, _)| name).collect())
}

async fn branch_oid(cwd: &Path, branch: &str) -> Result<Option<String>> {
    for namespace in BRANCH_NAMESPACES {
        let reference = format!("{namespace}{branch}");
        if let Some(oid) =
            git_optional(cwd, &["show-ref", "--verify", "--hash", "--", &reference]).await?
        {
            return Ok(Some(oid));
        }
    }
    Ok(None)
}

async fn diff_trees(shadow: &ShadowGit, before: &str, after: &str) -> Result<ChangeDiff> {
    render_diff(|| shadow.command(), &["diff", before, after], &[]).await
}

async fn render_diff(
    command: impl Fn() -> Command,
    args: &[&str],
    paths: &[&str],
) -> Result<ChangeDiff> {
    let build = |format: &str| {
        let mut command = command();
        command.args(args).args([
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--find-renames",
            "--ignore-submodules=dirty",
            "--submodule=short",
            "--src-prefix=a/",
            "--dst-prefix=b/",
        ]);
        command.arg(format).arg("--").args(paths);
        command
    };
    let (diff, stat) = tokio::try_join!(
        run(build("--patch"), &[], None),
        run(build("--stat"), &[], None)
    )?;
    Ok(ChangeDiff {
        diff: output_text(&diff),
        stat: output_text(&stat),
    })
}

#[cfg(test)]
mod tests;
