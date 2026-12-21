use super::*;
use agenta_protocol::{Effort, RuntimeKind, SessionStatus};
use chrono::Utc;

fn boundary(directory: &Path, trusted_link: bool) -> Option<GitBoundary<'_>> {
    Some(GitBoundary {
        directory,
        trusted_linked_root: trusted_link.then_some(directory),
    })
}

async fn init_repo(root: &Path) -> Result<PathBuf> {
    let repo = root.join("repo");
    fs::create_dir(&repo).await?;
    for args in [
        &["init", "-b", "main"][..],
        &["config", "user.email", "checkpoint@example.test"],
        &["config", "user.name", "Checkpoint test"],
        &["config", "commit.gpgSign", "false"],
    ] {
        git_text(&repo, args).await?;
    }
    Ok(fs::canonicalize(repo).await?)
}

#[tokio::test]
async fn git_sources_are_scoped_and_capture_keeps_the_index_and_refs() -> Result<()> {
    let temp = TempDirectory::create(&std::env::temp_dir())?;
    let repo = init_repo(&temp.0).await?;
    let cwd = repo.join("outer/inner");
    fs::create_dir_all(&cwd).await?;
    fs::write(cwd.join("file.txt"), b"base\n").await?;
    fs::write(repo.join("outside.txt"), b"outside\n").await?;
    fs::write(repo.join(".gitignore"), b"*.ignored\n").await?;
    git_text(&repo, &["add", "."]).await?;
    git_text(&repo, &["commit", "-m", "base"]).await?;
    let root_commit = git_text(&repo, &["rev-parse", "HEAD"]).await?;
    git_text(&repo, &["switch", "-c", "feature"]).await?;
    fs::write(cwd.join("file.txt"), b"committed\n").await?;
    git_text(&repo, &["commit", "-am", "feature"]).await?;
    let head = git_text(&repo, &["rev-parse", "HEAD"]).await?;
    fs::write(cwd.join("file.txt"), b"staged\n").await?;
    git_text(&repo, &["add", "."]).await?;

    let mut system_git = git(&repo);
    system_git.args(["config", "filter.review-test.clean", "exit 97"]);
    run(system_git, &[], None).await?;
    git_text(&repo, &["config", "filter.review-test.required", "true"]).await?;
    git_text(&repo, &["config", "diff.external", "exit 97"]).await?;
    fs::write(cwd.join(".gitattributes"), b"*.txt filter=review-test\n").await?;

    let index = fs::read(repo.join(".git/index")).await?;
    let refs = git_text(&repo, &["show-ref"]).await?;
    let review = ReviewWorkspace::open(
        &temp.0,
        "shared",
        cwd.clone(),
        boundary(&repo, false),
        false,
    )
    .await?
    .unwrap();
    assert!(ReviewWorkspace::open(
        &temp.0,
        "restricted",
        cwd.clone(),
        boundary(&cwd, false),
        false
    )
    .await?
    .is_none());
    let before = review.capture().await?;
    assert!(
        review
            .record("turn/one", CheckpointPhase::Before, &before)
            .await?
    );
    assert!(
        !review
            .capture_turn("turn/one", CheckpointPhase::Before)
            .await?
    );
    assert!(
        !review
            .capture_turn("missing-start", CheckpointPhase::After)
            .await?
    );
    fs::write(cwd.join("file.txt"), b"working\n").await?;
    fs::write(cwd.join("new file.txt"), b"new files\n").await?;
    fs::write(cwd.join("private.ignored"), b"ignored\n").await?;
    fs::write(repo.join("outside.txt"), b"outside changed\n").await?;
    assert!(
        review
            .capture_turn("turn/one", CheckpointPhase::After)
            .await?
    );
    assert!(
        !review
            .capture_turn("turn/one", CheckpointPhase::After)
            .await?
    );

    for (source, removed, added) in [
        (
            ChangeSource::Turn {
                turn_id: "turn/one".into(),
            },
            "-staged",
            "+working",
        ),
        (ChangeSource::Uncommitted, "-committed", "+working"),
        (
            ChangeSource::Base {
                branch: "main".into(),
            },
            "-base",
            "+working",
        ),
        (
            ChangeSource::Commit {
                commit: head.clone(),
            },
            "-base",
            "+committed",
        ),
    ] {
        let diff = review.diff(&source).await?.unwrap();
        assert!(diff.diff.contains(removed), "{source:?}: {}", diff.diff);
        assert!(diff.diff.contains(added), "{source:?}: {}", diff.diff);
        assert!(diff.diff.contains("diff --git a/file.txt b/file.txt"));
        assert!(!diff.diff.contains("outside.txt"));
        assert!(!diff.diff.contains("private.ignored"));
        if !matches!(source, ChangeSource::Commit { .. }) {
            assert!(diff.diff.contains("+++ b/new file.txt"));
            assert!(diff.stat.contains("new file.txt"));
        }
    }
    let root = review
        .diff(&ChangeSource::Commit {
            commit: root_commit,
        })
        .await?
        .unwrap();
    assert!(root.diff.contains("+base"));
    assert!(!root.diff.contains("outside.txt"));
    let sources = review.sources(Some("main")).await?;
    assert_eq!(sources.turns, ["turn/one"]);
    assert_eq!(sources.base_branch.as_deref(), Some("main"));
    assert_eq!(sources.commits[0].id, head);
    assert_eq!(fs::read(repo.join(".git/index")).await?, index);
    assert_eq!(git_text(&repo, &["show-ref"]).await?, refs);
    Ok(())
}

#[tokio::test]
async fn scratch_turns_do_not_inherit_git_from_the_parent_directory() -> Result<()> {
    let temp = TempDirectory::create(&std::env::temp_dir())?;
    let repo = init_repo(&temp.0).await?;
    let scratch = repo.join("scratch");
    fs::create_dir(&scratch).await?;
    let review = ReviewWorkspace::open(
        &temp.0,
        "scratch",
        scratch.clone(),
        boundary(&scratch, false),
        true,
    )
    .await?
    .unwrap();
    assert!(!review.sources(None).await?.git);
    assert!(review.capture_turn("turn", CheckpointPhase::Before).await?);
    assert!(review.diff(&ChangeSource::Uncommitted).await?.is_none());
    fs::write(scratch.join("notes.md"), b"first note\n").await?;
    assert!(review.capture_turn("turn", CheckpointPhase::After).await?);
    let diff = review
        .diff(&ChangeSource::Turn {
            turn_id: "turn".into(),
        })
        .await?
        .unwrap();
    assert!(diff.diff.contains("+first note"));
    assert!(!scratch.join(".git").exists());
    Ok(())
}

#[tokio::test]
async fn file_rewind_prepares_a_new_worktree_from_the_exact_start() -> Result<()> {
    let temp = TempDirectory::create(&std::env::temp_dir())?;
    let repo = init_repo(&temp.0).await?;
    fs::write(repo.join(".gitattributes"), b"notes.txt text eol=crlf\n").await?;
    fs::write(repo.join("notes.txt"), b"base\r\n").await?;
    fs::write(repo.join("data.bin"), b"\0base").await?;
    fs::write(repo.join("deleted.txt"), b"to delete\n").await?;
    git_text(&repo, &["add", "."]).await?;
    git_text(&repo, &["commit", "-m", "base"]).await?;
    let workspace = Workspace {
        id: "workspace".into(),
        name: "repo".into(),
        path: repo.to_string_lossy().into(),
        kind: WorkspaceKind::Repo,
        git_remote: None,
        default_branch: Some("main".into()),
        default_group_id: None,
        created_at: Utc::now(),
    };
    let manager = WorktreeManager::new(&temp.0);
    let info = manager.ensure(Some(&workspace), None, "session").await?;
    let cwd = fs::canonicalize(&info.path).await?;
    let session = Session {
        native_artifact_origins: None,
        agent_name_snapshot: None,
        agent_color_snapshot: None,
        group_name_snapshot: None,
        id: "session".into(),
        todo_id: None,
        group_id: None,
        membership_id: None,
        agent_id: "agent".into(),
        workspace_id: Some(workspace.id.clone()),
        worktree_path: Some(info.path),
        branch: info.branch,
        base_branch: info.base_branch,
        runtime: RuntimeKind::Fake,
        model: "fake".into(),
        effort: Effort::Low,
        reasoning_effort: None,
        codex_options: None,
        acp_options: None,
        native_session_id: None,
        turn_id: None,
        pending_approval: None,
        unread: false,
        pending_async_question_ids: None,
        event_count: 0,
        created_at: Utc::now(),
        updated_at: Utc::now(),
        last_event_at: None,
        last_turn_at: None,
        last_turn_outcome: None,
        sidebar: None,
        codex_account_id: None,
        assignment: None,
        assignment_history: Vec::new(),
        default_approval_reviewer: Default::default(),
        status: SessionStatus::WaitingInput,
        title: "Review".into(),
    };
    let mut review = ReviewWorkspace::open(
        &temp.0,
        &session.id,
        cwd.clone(),
        boundary(&cwd, true),
        false,
    )
    .await?
    .unwrap();
    assert!(ReviewWorkspace::open(
        &temp.0,
        &session.id,
        cwd.clone(),
        boundary(&cwd, false),
        false
    )
    .await?
    .is_none());
    assert!(manager.owns_checkout(&session, &workspace, &cwd).await?);
    assert!(!manager.owns_checkout(&session, &workspace, &repo).await?);
    review.use_managed_checkout_identity().await?;
    let git_dir = &review.repo.as_ref().unwrap().git_dir;
    let index = fs::read(git_dir.join("index")).await?;
    let original_branch = format!("refs/heads/{}", session.branch.as_deref().unwrap());
    let original_head = git_text(&repo, &["rev-parse", &original_branch]).await?;
    fs::write(cwd.join("notes.txt"), b"before\r\n").await?;
    fs::write(cwd.join("data.bin"), b"\0before").await?;
    fs::write(cwd.join("untracked.txt"), b"earlier work\n").await?;
    fs::remove_file(cwd.join("deleted.txt")).await?;
    assert!(review.capture_turn("turn", CheckpointPhase::Before).await?);
    fs::write(cwd.join("notes.txt"), b"changed\r\n").await?;
    fs::write(cwd.join("data.bin"), b"\0changed").await?;
    fs::write(cwd.join("new.txt"), b"added\n").await?;
    assert!(review.capture_turn("turn", CheckpointPhase::After).await?);
    fs::write(cwd.join("other.txt"), b"external edit\n").await?;

    let nonce = Uuid::new_v4().to_string();
    let unowned = Session {
        branch: None,
        ..session.clone()
    };
    assert!(review
        .prepare_rewind_checkout(&manager, &unowned, &workspace, "turn", &nonce)
        .await
        .is_err());
    assert!(review
        .prepare_rewind_checkout(&manager, &session, &workspace, "other turn", &nonce)
        .await?
        .is_none());
    let restored = review
        .prepare_rewind_checkout(&manager, &session, &workspace, "turn", &nonce)
        .await?
        .unwrap();
    let new_cwd = fs::canonicalize(&restored.path).await?;
    let new_session = Session {
        branch: restored.branch,
        worktree_path: Some(restored.path),
        ..session.clone()
    };
    assert!(
        manager
            .owns_checkout(&new_session, &workspace, &new_cwd)
            .await?
    );
    assert_ne!(new_cwd, cwd);
    assert_eq!(fs::read(new_cwd.join("notes.txt")).await?, b"before\r\n");
    assert_eq!(fs::read(new_cwd.join("data.bin")).await?, b"\0before");
    assert_eq!(
        fs::read(new_cwd.join("untracked.txt")).await?,
        b"earlier work\n"
    );
    assert!(!new_cwd.join("new.txt").exists());
    assert!(!new_cwd.join("deleted.txt").exists());
    let mut new_review = ReviewWorkspace::open(
        &temp.0,
        &session.id,
        new_cwd.clone(),
        boundary(&new_cwd, true),
        false,
    )
    .await?
    .unwrap();
    new_review.use_managed_checkout_identity().await?;
    assert!(new_review.index_clean().await?);
    assert_eq!(new_review.sources(None).await?.turns, ["turn"]);
    assert_eq!(fs::read(cwd.join("notes.txt")).await?, b"changed\r\n");
    assert_eq!(fs::read(cwd.join("data.bin")).await?, b"\0changed");
    assert!(cwd.join("new.txt").exists());
    assert!(cwd.join("other.txt").exists());
    assert_eq!(fs::read(git_dir.join("index")).await?, index);
    assert_eq!(
        git_text(&repo, &["rev-parse", &original_branch]).await?,
        original_head
    );
    Ok(())
}

#[tokio::test]
async fn snapshot_reuses_shadow_index_and_handles_edits_and_deletions() -> Result<()> {
    let temp = TempDirectory::create(&std::env::temp_dir())?;
    let repo = init_repo(&temp.0).await?;
    fs::write(repo.join("keep.txt"), b"keep\n").await?;
    fs::write(repo.join("edit.txt"), b"aaa\n").await?;
    fs::write(repo.join("drop.txt"), b"drop me\n").await?;
    git_text(&repo, &["add", "."]).await?;
    git_text(&repo, &["commit", "-m", "init"]).await?;

    let review = ReviewWorkspace::open(&temp.0, "idx-reuse", repo.clone(), None, false)
        .await?
        .unwrap();
    let index_path = temp.0.join("checkpoints/idx-reuse/index");
    let first = review.capture().await?;
    assert!(
        index_path.is_file(),
        "first capture should persist shadow index for subsequent stat cache reuse"
    );

    // Repeating without changes produces identical tree using reused index.
    let second = review.capture().await?;
    assert_eq!(first.tree, second.tree);

    // Edit same-length file, add untracked file, and delete drop.txt.
    fs::write(repo.join("edit.txt"), b"bbb\n").await?;
    fs::write(repo.join("added.txt"), b"new\n").await?;
    fs::remove_file(repo.join("drop.txt")).await?;
    let third = review.capture().await?;
    assert_ne!(second.tree, third.tree);

    assert!(review
        .record("turn-reuse", CheckpointPhase::Before, &second)
        .await?);
    assert!(review
        .record("turn-reuse", CheckpointPhase::After, &third)
        .await?);
    let diff = review
        .diff(&ChangeSource::Turn {
            turn_id: "turn-reuse".into(),
        })
        .await?
        .unwrap();
    assert!(diff.diff.contains("-aaa\n+bbb"));
    assert!(diff.diff.contains("+++ b/added.txt"));
    assert!(diff.diff.contains("--- a/drop.txt\n+++ /dev/null"));
    Ok(())
}

#[tokio::test]
async fn review_sources_orders_base_and_regular_branches_before_remote_and_agenta_branches(
) -> Result<()> {
    let temp = TempDirectory::create(&std::env::temp_dir())?;
    let repo = init_repo(&temp.0).await?;
    fs::write(repo.join("file.txt"), b"init\n").await?;
    git_text(&repo, &["add", "."]).await?;
    git_text(&repo, &["commit", "-m", "init"]).await?;
    let head = git_text(&repo, &["rev-parse", "HEAD"]).await?;

    for branch in [
        "master",
        "backup/old",
        "feat/release",
        "agenta/todo-1",
        "agenta/agenta-2",
    ] {
        git_text(&repo, &["branch", branch]).await?;
    }
    git_text(
        &repo,
        &["update-ref", "refs/remotes/origin/main", &head],
    )
    .await?;
    git_text(
        &repo,
        &["update-ref", "refs/remotes/origin/feature", &head],
    )
    .await?;
    git_text(
        &repo,
        &["update-ref", "refs/remotes/origin/agenta/todo-1", &head],
    )
    .await?;
    git_text(
        &repo,
        &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
    )
    .await?;

    let review = ReviewWorkspace::open(&temp.0, "branch-order", repo.clone(), None, false)
        .await?
        .unwrap();

    let default_sources = review.sources(None).await?;
    assert_eq!(default_sources.base_branch.as_deref(), Some("main"));
    assert_eq!(
        default_sources.branches,
        vec![
            "main",
            "master",
            "backup/old",
            "feat/release",
            "origin/main",
            "origin/feature",
            "origin/agenta/todo-1",
            "agenta/agenta-2",
            "agenta/todo-1",
        ]
    );

    let custom_sources = review.sources(Some("feat/release")).await?;
    assert_eq!(custom_sources.base_branch.as_deref(), Some("feat/release"));
    assert_eq!(custom_sources.branches[0], "feat/release");
    assert_eq!(custom_sources.branches[1], "main");
    Ok(())
}
