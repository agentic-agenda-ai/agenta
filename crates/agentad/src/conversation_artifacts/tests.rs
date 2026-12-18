use agenta_protocol::RuntimeKind;
use super::*;

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("agenta-artifacts-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }

    fn write(&self, relative: &str, text: &str) -> PathBuf {
        let target = self.0.join(relative);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, text).unwrap();
        target
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn at(second: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(second, 0).unwrap()
}

#[test]
fn workspace_reports_from_multiple_turns_are_scoped_and_deduplicated() {
    let fixture = Fixture::new();
    let first = fixture.write("work/reports/first.md", "# First");
    fixture.write("work/reports/second report.md", "# Second");
    fixture.write("work/src.rs", "fn main() {}\n");
    fixture.write("work/.git/config.md", "private git data");
    let external = fixture.write("elsewhere.md", "private file");
    let root = fixture.0.join("work");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&first, root.join("alias.md")).unwrap();
        std::os::unix::fs::symlink(&external, root.join("escape.md")).unwrap();
    }

    let references = [
        ("reports/first.md", 1),
        ("reports/second report.md", 2),
        ("alias.md", 3),
        (first.to_str().unwrap(), 4),
        ("src.rs", 5),
        ("missing.md", 6),
        ("../elsewhere.md", 7),
        ("escape.md", 8),
        (".git/config.md", 9),
        (external.to_str().unwrap(), 10),
    ]
    .into_iter()
    .map(|(path, second)| WorkspaceArtifactReference {
        path: path.to_owned(),
        updated_at: at(second),
    })
    .collect();

    let artifacts = workspace_artifacts(&root, references);
    let entries: Vec<_> = artifacts
        .iter()
        .map(|file| (file.path.as_str(), file.updated_at, file.format))
        .collect();
    assert_eq!(
        entries,
        [
            ("reports/first.md", at(4), ArtifactFormat::Markdown),
            ("reports/second report.md", at(2), ArtifactFormat::Markdown),
        ]
    );
    assert_eq!(read_preview(&first).unwrap().content, "# First");
}

#[test]
fn workspace_links_handle_locators_and_literal_path_characters() {
    let fixture = Fixture::new();
    let heading = fixture.write("work/my report #1?.md", "# Result\n");
    fixture.write("work/src/main.rs", "fn main() {}\n");
    fixture.write("work/src/main.rs:5:9", "literal name\n");
    let root = fixture.0.join("work");
    let resolve = |path: &str| resolve_link(Some(&root), None, &link_path(path).unwrap()).unwrap();

    let markdown = resolve(url::Url::from_file_path(&heading).unwrap().as_str());
    assert_eq!(markdown.path, "my report #1?.md");
    assert_eq!(markdown.format, ArtifactFormat::Markdown);
    assert_eq!(read_preview(&heading).unwrap().content, "# Result\n");

    let source = resolve("./src/main.rs:17:3");
    assert_eq!(source.path, "src/main.rs");
    assert_eq!(source.format, ArtifactFormat::Text);
    assert_eq!((source.line, source.column), (Some(17), Some(3)));
    assert_eq!(resolve("src/main.rs:8").line, Some(8));

    let literal = resolve("src/main.rs:5:9");
    assert_eq!(literal.path, "src/main.rs:5:9");
    assert_eq!((literal.line, literal.column), (None, None));

    #[cfg(target_os = "macos")]
    if let Ok(path) = heading.strip_prefix("/private/var") {
        let alias = Path::new("/var").join(path);
        assert_eq!(resolve(alias.to_str().unwrap()).path, markdown.path);
    }
}

#[tokio::test]
async fn session_file_rpc_previews_unindexed_code_and_revalidates_scope() {
    use crate::rpc::{dispatch, tests::fixture_with_events};
    use agenta_protocol::Effort;
    use serde_json::json;

    let (state, _events) = fixture_with_events().await;
    let fixture = Fixture(state.home.canonicalize().unwrap());
    let agent =
        agenta_core::service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Fixture");
    state.store.save_agent(&agent).await.unwrap();
    let session: Session = serde_json::from_value(
        dispatch(
            &state,
            "session.create",
            Some(json!({"agentId": agent.id, "temporaryWorkspace": true})),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let root = workspace_root(&session).unwrap();
    let source = root.join("main.rs");
    let source_content = "fn main() {}\n";
    fs::write(&source, source_content).unwrap();
    let sibling = fixture.write("main.rs", "another session's file");
    fs::create_dir(root.join(".git")).unwrap();
    fs::write(root.join(".git/private.md"), "Git internals").unwrap();

    let resolve = |path: &str| {
        dispatch(
            &state,
            "session.resolveFile",
            Some(json!({"sessionId": session.id, "path": path})),
        )
    };
    let read = |method, path: &str| {
        dispatch(
            &state,
            method,
            Some(json!({"sessionId": session.id, "source": "workspace", "path": path})),
        )
    };
    let artifact = resolve("main.rs").await.unwrap();
    assert_eq!(artifact["format"], "text");
    assert_eq!(artifact["path"], "main.rs");
    assert_eq!(
        read("session.artifactPreview", "main.rs").await.unwrap()["content"],
        source_content
    );
    assert_eq!(
        read("session.artifactLocation", "main.rs").await.unwrap(),
        source.to_str().unwrap()
    );

    let escaped = sibling.to_str().unwrap();
    let missing_sibling = fixture.0.join("missing.png");
    for path in [escaped, missing_sibling.to_str().unwrap()] {
        assert_eq!(
            resolve(path).await.unwrap_err().message,
            OUTSIDE_WORKSPACE_MESSAGE
        );
    }
    assert_eq!(
        resolve("missing.png").await.unwrap_err().message,
        "文件不可用"
    );
    for path in [escaped, "../../main.rs", ".git/private.md"] {
        assert_eq!(resolve(path).await.unwrap_err().code, -32004, "{path}");
        for method in ["session.artifactPreview", "session.artifactLocation"] {
            assert_eq!(read(method, path).await.unwrap_err().code, -32004, "{path}");
        }
    }

    #[cfg(unix)]
    {
        fs::remove_file(&source).unwrap();
        std::os::unix::fs::symlink(&sibling, &source).unwrap();
        assert!(resolve(source.to_str().unwrap()).await.is_err());
        assert!(resolve("main.rs:1:2").await.is_err());
        assert!(read("session.artifactPreview", "main.rs").await.is_err());
        assert!(read("session.artifactLocation", "main.rs").await.is_err());
    }

    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
}

#[test]
fn image_preview_is_bounded_and_the_artifact_index_keeps_its_allowlist() {
    let fixture = Fixture::new();
    let png = fixture.0.join("pixel.png");
    let encoded = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFDsAAAAASUVORK5CYII=";
    fs::write(&png, STANDARD.decode(encoded).unwrap()).unwrap();
    fixture.write("data.bin", "\0binary\0");
    fixture.write("report.html", "<h1>Report</h1>");
    let resolve = |path: &str| resolve_link(Some(&fixture.0), None, Path::new(path)).unwrap();
    assert_eq!(resolve("pixel.png").format, ArtifactFormat::Image);
    assert_eq!(resolve("data.bin").format, ArtifactFormat::File);
    let listed = workspace_artifacts(
        &fixture.0,
        ["pixel.png", "report.html", "data.bin"]
            .into_iter()
            .map(|path| WorkspaceArtifactReference {
                path: path.to_owned(),
                updated_at: at(1),
            })
            .collect(),
    );
    assert_eq!(listed.len(), 2);
    for artifact in listed {
        assert_eq!(artifact.format, resolve(artifact.path.as_str()).format);
    }
    let preview = read_image_preview(&png).unwrap();
    assert_eq!(preview.content, format!("data:image/png;base64,{encoded}"));
    assert!(!preview.truncated);

    fs::OpenOptions::new()
        .write(true)
        .open(&png)
        .unwrap()
        .set_len(MAX_IMAGE_BYTES + 1)
        .unwrap();
    assert!(read_image_preview(&png).is_none());
}

#[test]
fn antigravity_reports_are_user_facing_and_bound_to_the_native_session() {
    let fixture = Fixture::new();
    let legacy = "runtimes/antigravity/agent/antigravity-cli/brain";
    let current = "runtimes/antigravity-sessions/session/antigravity-cli/brain";
    let public = r#"{"userFacing":true,"updatedAt":"2026-11-30T15:44:53.188077Z"}"#;
    let private = r#"{"userFacing":false}"#;
    fixture.write(
        &format!("{legacy}/native/first_report.md"),
        "# First report",
    );
    fixture.write(
        &format!("{legacy}/native/first_report.md.metadata.json"),
        public,
    );
    fixture.write(&format!("{legacy}/native/private.md"), "internal draft");
    fixture.write(
        &format!("{legacy}/native/private.md.metadata.json"),
        private,
    );
    fixture.write(&format!("{legacy}/native/unpublished.md"), "no metadata");
    let external = fixture.write("unrelated.md", "private file");

    let resolve = |native_id| {
        agenta_runtime::antigravity_artifact_root(&fixture.0, "session", "agent", native_id)
    };
    let legacy_root = fixture.0.join(legacy);
    let root = resolve("native").unwrap();
    assert_eq!(root, legacy_root.join("native"));
    assert!(resolve("../native").is_none());
    assert!(resolve("other").is_none());

    #[cfg(unix)]
    {
        let current_root = fixture.0.join(current);
        fs::create_dir_all(current_root.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&legacy_root, &current_root).unwrap();
        assert_eq!(resolve("native").unwrap(), root);
        std::os::unix::fs::symlink(&external, root.join("fake.md")).unwrap();
        fixture.write(&format!("{legacy}/native/fake.md.metadata.json"), public);
        assert!(native_metadata(&root, "fake.md").is_none());
    }

    assert!(native_metadata(&root, "../first_report.md").is_none());
    assert!(native_metadata(&root, "private.md").is_none());
    let artifacts = native_artifacts(&root);
    assert_eq!(artifacts.len(), 1);
    assert_eq!(artifacts[0].source, ArtifactSource::Antigravity);
    assert_eq!(artifacts[0].title, "first report");
    assert_eq!(artifacts[0].path, "first_report.md");

    let workspace = fixture.0.join("work");
    fixture.write("work/first_report.md", "# Workspace copy");
    let resolve_link =
        |path: &str| super::resolve_link(Some(&workspace), Some(&root), Path::new(path));
    assert_eq!(
        resolve_link("first_report.md").unwrap().source,
        ArtifactSource::Workspace
    );
    let absolute_native = root.join("first_report.md:2");
    let native = resolve_link(absolute_native.to_str().unwrap()).unwrap();
    assert_eq!(native.source, ArtifactSource::Antigravity);
    assert_eq!(native.path, "first_report.md");
    assert_eq!(native.line, Some(2));
    for name in [
        "private.md",
        "unpublished.md",
        "fake.md",
        "first_report.md.metadata.json",
    ] {
        assert!(
            resolve_link(root.join(name).to_str().unwrap()).is_none(),
            "{name}"
        );
    }
}
