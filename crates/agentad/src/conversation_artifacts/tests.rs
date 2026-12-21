use super::*;
use agenta_protocol::RuntimeKind;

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

    fn write_bytes(&self, relative: &str, bytes: &[u8]) -> PathBuf {
        let target = self.0.join(relative);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, bytes).unwrap();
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

const PIXEL_PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFDsAAAAASUVORK5CYII=";

fn pixel_png() -> Vec<u8> {
    STANDARD.decode(PIXEL_PNG).unwrap()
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
    let resolve =
        |path: &str| resolve_test_link(Some(&root), None, &link_path(path).unwrap()).unwrap();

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
    let resolve = |path: &str| resolve_test_link(Some(&fixture.0), None, Path::new(path)).unwrap();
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

    let mut saved = registry::row(&artifacts[0], agenta_protocol::ArtifactRole::Deliverable, None);
    saved.updated_at = at(1);
    let latest = registry::materialize(None, &[Some(root.clone())], vec![saved], vec![]);
    assert_eq!(latest[0].item.updated_at, artifacts[0].updated_at);
    let workspace = fixture.0.join("work");
    fixture.write("work/first_report.md", "# Workspace copy");
    let resolve_link =
        |path: &str| super::resolve_test_link(Some(&workspace), Some(&root), Path::new(path));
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

#[test]
fn document_links_resolve_from_the_base_directory_before_workspace_root() {
    let fixture = Fixture::new();
    fixture.write("work/diagnostics/run/REPORT.md", "# Report");
    let figure = fixture.write_bytes("work/diagnostics/run/diagrams/fig1.png", &pixel_png());
    fixture.write("work/diagnostics/shared/fig2.svg", "<svg/>");
    fixture.write("work/diagnostics/run/script.py", "print('hi')\n");
    fixture.write("work/root.png", "root");
    let root = fixture.0.join("work");
    let resolve = |path: &str, base_path: Option<&str>, base_source: Option<ArtifactSource>| {
        resolve_artifact(
            Some(root.as_path()),
            None,
            path,
            base_path,
            base_source,
            None,
        )
    };

    let artifact = resolve(
        "./diagrams/fig1.png",
        Some("diagnostics/run/REPORT.md"),
        Some(ArtifactSource::Workspace),
    )
    .unwrap();
    assert_eq!(artifact.source, ArtifactSource::Workspace);
    assert_eq!(artifact.path, "diagnostics/run/diagrams/fig1.png");
    assert_eq!(artifact.format, ArtifactFormat::Image);
    assert_eq!(artifact.title, "fig1.png");
    let updated_at: DateTime<Utc> = figure.metadata().unwrap().modified().unwrap().into();
    assert_eq!(artifact.updated_at, updated_at);

    let svg = resolve(
        "../shared/fig2.svg",
        Some("diagnostics/run/REPORT.md"),
        Some(ArtifactSource::Workspace),
    )
    .unwrap();
    assert_eq!(svg.path, "diagnostics/shared/fig2.svg");
    assert_eq!(svg.format, ArtifactFormat::Image);

    let code = resolve("./script.py:12:4", Some("diagnostics/run/REPORT.md"), None).unwrap();
    assert_eq!(code.path, "diagnostics/run/script.py");
    assert_eq!(code.format, ArtifactFormat::Text);
    assert_eq!((code.line, code.column), (Some(12), Some(4)));

    // Relative to the document directory first, then fall back to the workspace root.
    let fallback = resolve("root.png", Some("diagnostics/run/REPORT.md"), None).unwrap();
    assert_eq!(fallback.path, "root.png");
    assert!(resolve("root.png", None, None).is_ok());
    // Nested paths are not guessed from the workspace root without base_path.
    assert!(matches!(
        resolve("diagrams/fig1.png", None, None),
        Err(AssetError::NotFound)
    ));

    let absolute = url::Url::from_file_path(&figure).unwrap();
    let from_url = resolve(absolute.as_str(), Some("diagnostics/run/REPORT.md"), None).unwrap();
    assert_eq!(from_url.path, "diagnostics/run/diagrams/fig1.png");

    // A base path that escapes the root is ignored in favor of the validated workspace root.
    let escaping_base = resolve("root.png", Some("../../elsewhere/REPORT.md"), None).unwrap();
    assert_eq!(escaping_base.path, "root.png");
    assert!(matches!(
        resolve("outside.png", Some("../../elsewhere/REPORT.md"), None),
        Err(AssetError::NotFound)
    ));
}

#[test]
fn document_links_reject_escapes_git_internals_and_symlink_targets() {
    let fixture = Fixture::new();
    fixture.write("work/reports/REPORT.md", "# Report");
    let inside = fixture.write_bytes("work/reports/diagrams/fig.png", &pixel_png());
    fixture.write("work/.git/config.png", "git internals");
    let outside = fixture.write_bytes("outside.png", &pixel_png());
    let root = fixture.0.join("work");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("reports/escape.png")).unwrap();
        std::os::unix::fs::symlink(&inside, root.join("reports/alias.png")).unwrap();
    }

    let resolve = |path: &str, base_path: Option<&str>| {
        resolve_artifact(Some(root.as_path()), None, path, base_path, None, None)
    };
    assert!(matches!(
        resolve("../../outside.png", Some("reports/REPORT.md")),
        Err(AssetError::OutsideScope)
    ));
    assert!(matches!(
        resolve("../../outside.png", None),
        Err(AssetError::OutsideScope)
    ));
    assert!(matches!(
        resolve(outside.to_str().unwrap(), None),
        Err(AssetError::OutsideScope)
    ));
    let outside_url = url::Url::from_file_path(&outside).unwrap();
    assert!(matches!(
        resolve(outside_url.as_str(), None),
        Err(AssetError::OutsideScope)
    ));
    assert!(matches!(
        resolve(".git/config.png", Some("reports/REPORT.md")),
        Err(AssetError::NotFound)
    ));
    assert!(matches!(
        resolve(root.join(".git/config.png").to_str().unwrap(), None),
        Err(AssetError::NotFound)
    ));
    #[cfg(unix)]
    {
        assert!(matches!(
            resolve("escape.png", Some("reports/REPORT.md")),
            Err(AssetError::OutsideScope)
        ));
        let alias = resolve("alias.png", Some("reports/REPORT.md")).unwrap();
        assert_eq!(alias.path, "reports/diagrams/fig.png");
    }
    let inside_url = url::Url::from_file_path(&inside).unwrap();
    assert_eq!(
        resolve(inside_url.as_str(), None).unwrap().path,
        "reports/diagrams/fig.png"
    );
}

#[test]
fn antigravity_native_images_resolve_without_metadata_and_stay_out_of_the_artifact_list() {
    let fixture = Fixture::new();
    let legacy = "runtimes/antigravity/agent/antigravity-cli/brain/native";
    let public = r#"{"userFacing":true,"updatedAt":"2026-11-30T15:44:53.188077Z"}"#;
    fixture.write(&format!("{legacy}/report.md"), "# Report");
    fixture.write(&format!("{legacy}/report.md.metadata.json"), public);
    let nested = fixture.write_bytes(&format!("{legacy}/diagrams/fig.png"), &pixel_png());
    fixture.write(&format!("{legacy}/top.svg"), "<svg/>");
    fixture.write(&format!("{legacy}/private.md"), "internal draft");
    fixture.write(
        &format!("{legacy}/private.md.metadata.json"),
        r#"{"userFacing":false}"#,
    );
    let outside = fixture.write_bytes("outside.png", &pixel_png());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(
            &outside,
            fixture.0.join(format!("{legacy}/diagrams/escape.png")),
        )
        .unwrap();
    }
    let root = agenta_runtime::antigravity_artifact_root(&fixture.0, "session", "agent", "native")
        .unwrap();
    let workspace = fixture.0.join("work");
    fs::create_dir(&workspace).unwrap();

    let resolve = |path: &str,
                   base_path: Option<&str>,
                   base_source: Option<ArtifactSource>,
                   source_hint: Option<ArtifactSource>| {
        resolve_artifact(
            Some(workspace.as_path()),
            Some(root.as_path()),
            path,
            base_path,
            base_source,
            source_hint,
        )
    };

    let absolute = resolve(nested.to_str().unwrap(), None, None, None).unwrap();
    assert_eq!(absolute.source, ArtifactSource::Antigravity);
    assert_eq!(absolute.format, ArtifactFormat::Image);
    assert_eq!(absolute.path, "diagrams/fig.png");
    assert_eq!(absolute.title, "fig.png");

    let relative = resolve(
        "./diagrams/fig.png",
        Some("report.md"),
        Some(ArtifactSource::Antigravity),
        None,
    )
    .unwrap();
    assert_eq!(relative.source, ArtifactSource::Antigravity);
    assert_eq!(relative.path, "diagrams/fig.png");

    let parent_relative = resolve(
        "../top.svg",
        Some("diagrams/fig.png"),
        Some(ArtifactSource::Antigravity),
        None,
    )
    .unwrap();
    assert_eq!(parent_relative.path, "top.svg");
    assert_eq!(parent_relative.format, ArtifactFormat::Image);

    // Single-file legacy fallback still reaches the native root.
    let fallback = resolve("top.svg", None, None, None).unwrap();
    assert_eq!(fallback.source, ArtifactSource::Antigravity);
    assert!(matches!(
        resolve("diagrams/fig.png", None, None, None),
        Err(AssetError::NotFound)
    ));
    // HTTP callers can address a canonical relative path under the native root.
    let hinted = resolve(
        "diagrams/fig.png",
        None,
        None,
        Some(ArtifactSource::Antigravity),
    )
    .unwrap();
    assert_eq!(hinted.path, "diagrams/fig.png");

    // Non-image native files still require the user-facing metadata sidecar.
    assert!(matches!(
        resolve(
            "private.md",
            Some("report.md"),
            Some(ArtifactSource::Antigravity),
            None
        ),
        Err(AssetError::NotFound)
    ));
    #[cfg(unix)]
    {
        assert!(matches!(
            resolve(
                "escape.png",
                Some("diagrams/fig.png"),
                Some(ArtifactSource::Antigravity),
                None
            ),
            Err(AssetError::OutsideScope)
        ));
    }
    let artifacts = native_artifacts(&root);
    assert_eq!(artifacts.len(), 1);
    assert_eq!(artifacts[0].path, "report.md");
}

#[test]
fn legacy_image_previews_stay_for_small_raster_images_only() {
    let fixture = Fixture::new();
    let png = fixture.write_bytes("pixel.png", &pixel_png());
    let svg = fixture.write("vector.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
    let avif = fixture.write_bytes("photo.avif", b"avif");
    let gif = fixture.write_bytes("anim.gif", b"GIF89a");
    let jpg = fixture.write_bytes("photo.JPG", b"jpeg");

    assert_eq!(image_mime_type(&svg), Some("image/svg+xml"));
    assert_eq!(image_mime_type(&avif), Some("image/avif"));
    assert_eq!(image_mime_type(&gif), Some("image/gif"));
    assert_eq!(image_mime_type(&jpg), Some("image/jpeg"));
    assert!(read_image_preview(&png).is_some());
    assert!(read_image_preview(&gif).is_some());
    assert!(read_image_preview(&jpg).is_some());
    assert!(read_image_preview(&svg).is_none());
    assert!(read_image_preview(&avif).is_none());
    for (path, format) in [
        ("vector.svg", ArtifactFormat::Image),
        ("photo.avif", ArtifactFormat::Image),
        ("anim.gif", ArtifactFormat::Image),
    ] {
        let artifact =
            resolve_artifact(Some(fixture.0.as_path()), None, path, None, None, None).unwrap();
        assert_eq!(artifact.format, format, "{path}");
        assert_eq!(preview_format(&fixture.0.join(path)), format, "{path}");
    }
}

#[tokio::test]
async fn open_asset_opens_whitelisted_images_and_rejects_escapes_and_other_files() {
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
    let png = pixel_png();
    fs::write(root.join("diagram.png"), &png).unwrap();
    fs::create_dir_all(root.join("reports/diagrams")).unwrap();
    fs::write(root.join("reports/REPORT.md"), "# Report").unwrap();
    fs::write(root.join("reports/diagrams/fig.svg"), "<svg/>").unwrap();
    fs::write(root.join("reports/diagrams/photo.JPG"), b"jpeg").unwrap();
    fs::write(root.join("reports/notes.txt"), "notes").unwrap();
    let outside = fixture.write_bytes("outside.png", &png);
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("reports/escape.png")).unwrap();
    }

    let (mut file, mime) = open_asset(
        &state,
        &session.id,
        ArtifactSource::Workspace,
        "diagram.png",
        None,
    )
    .await
    .unwrap();
    assert_eq!(mime, "image/png");
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, png);

    let (_, mime) = open_asset(
        &state,
        &session.id,
        ArtifactSource::Workspace,
        "diagrams/fig.svg",
        Some("reports/REPORT.md"),
    )
    .await
    .unwrap();
    assert_eq!(mime, "image/svg+xml");
    let (_, mime) = open_asset(
        &state,
        &session.id,
        ArtifactSource::Workspace,
        "diagrams/photo.JPG",
        Some("reports/REPORT.md"),
    )
    .await
    .unwrap();
    assert_eq!(mime, "image/jpeg");
    let (_, mime) = open_asset(
        &state,
        &session.id,
        ArtifactSource::Workspace,
        "diagram.png",
        Some("reports/REPORT.md"),
    )
    .await
    .unwrap();
    assert_eq!(mime, "image/png");

    let unsupported = open_asset(
        &state,
        &session.id,
        ArtifactSource::Workspace,
        "reports/notes.txt",
        None,
    )
    .await
    .unwrap_err();
    assert!(matches!(
        unsupported.downcast_ref::<AssetError>(),
        Some(AssetError::Unsupported)
    ));
    let missing = open_asset(
        &state,
        &session.id,
        ArtifactSource::Workspace,
        "missing.png",
        None,
    )
    .await
    .unwrap_err();
    assert!(matches!(
        missing.downcast_ref::<AssetError>(),
        Some(AssetError::NotFound)
    ));
    for path in [
        outside.to_str().unwrap().to_owned(),
        url::Url::from_file_path(&outside).unwrap().to_string(),
        "../../outside.png".to_owned(),
    ] {
        let error = open_asset(
            &state,
            &session.id,
            ArtifactSource::Workspace,
            &path,
            Some("reports/REPORT.md"),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(
                error.downcast_ref::<AssetError>(),
                Some(AssetError::OutsideScope)
            ),
            "{path}: {error}"
        );
    }
    #[cfg(unix)]
    {
        let error = open_asset(
            &state,
            &session.id,
            ArtifactSource::Workspace,
            "escape.png",
            Some("reports/REPORT.md"),
        )
        .await
        .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<AssetError>(),
            Some(AssetError::OutsideScope)
        ));
    }
    let error = open_asset(
        &state,
        "missing-session",
        ArtifactSource::Workspace,
        "diagram.png",
        None,
    )
    .await
    .unwrap_err();
    assert!(matches!(
        error.downcast_ref::<AssetError>(),
        Some(AssetError::SessionNotFound)
    ));

    // Native images need no metadata sidecar and may live in subdirectories.
    let mut native_session = session.clone();
    native_session.runtime = RuntimeKind::Antigravity;
    native_session.native_session_id = Some("native".to_owned());
    state.store.save_session(&native_session).await.unwrap();
    let native_root = state.home.join(format!(
        "runtimes/antigravity-sessions/{}/antigravity-cli/brain/native",
        session.id
    ));
    fs::create_dir_all(native_root.join("diagrams")).unwrap();
    fs::write(native_root.join("report.md"), "# Native report").unwrap();
    fs::write(
        native_root.join("report.md.metadata.json"),
        r#"{"userFacing":true}"#,
    )
    .unwrap();
    fs::write(native_root.join("diagrams/fig.png"), &png).unwrap();
    fs::write(native_root.join("diagrams/icon.svg"), "<svg/>").unwrap();
    let (_, mime) = open_asset(
        &state,
        &session.id,
        ArtifactSource::Antigravity,
        "diagrams/fig.png",
        None,
    )
    .await
    .unwrap();
    assert_eq!(mime, "image/png");
    let (_, mime) = open_asset(
        &state,
        &session.id,
        ArtifactSource::Antigravity,
        "./diagrams/fig.png",
        Some("report.md"),
    )
    .await
    .unwrap();
    assert_eq!(mime, "image/png");
    let (_, mime) = open_asset(
        &state,
        &session.id,
        ArtifactSource::Antigravity,
        "diagrams/icon.svg",
        None,
    )
    .await
    .unwrap();
    assert_eq!(mime, "image/svg+xml");
    let image_preview = preview(
        &state,
        ReadSessionArtifactParams {
            session_id: session.id.clone(),
            source: ArtifactSource::Antigravity,
            path: "diagrams/fig.png".to_owned(),
        },
    )
    .await
    .unwrap();
    assert!(image_preview.content.starts_with("data:image/png;base64,"));
    assert!(!image_preview.truncated);
    let svg_preview = preview(
        &state,
        ReadSessionArtifactParams {
            session_id: session.id.clone(),
            source: ArtifactSource::Antigravity,
            path: "diagrams/icon.svg".to_owned(),
        },
    )
    .await;
    assert!(svg_preview.is_err());
    let resolved_location = location(
        &state,
        ReadSessionArtifactParams {
            session_id: session.id.clone(),
            source: ArtifactSource::Antigravity,
            path: "diagrams/fig.png".to_owned(),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        PathBuf::from(resolved_location),
        native_root.canonicalize().unwrap().join("diagrams/fig.png")
    );
    let error = open_asset(
        &state,
        &session.id,
        ArtifactSource::Antigravity,
        "report.md",
        Some("report.md"),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        error.downcast_ref::<AssetError>(),
        Some(AssetError::Unsupported)
    ));

    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
}

#[tokio::test]
async fn typed_link_ranks_deduplicates_and_preserves_todo_owner() {
    use crate::rpc::{dispatch, tests::fixture_with_events};
    use agenta_protocol::Effort;
    use serde_json::json;

    let (state, _events) = fixture_with_events().await;
    let _fixture = Fixture(state.home.canonicalize().unwrap());
    let agent =
        agenta_core::service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Fixture");
    state.store.save_agent(&agent).await.unwrap();
    let mut session: Session = serde_json::from_value(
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
    session.todo_id = Some("shared".into());
    state.store.save_session(&session).await.unwrap();
    let mut peer = session.clone();
    peer.id = "peer".into();
    peer.worktree_path = Some(_fixture.0.join("member").to_str().unwrap().into());
    state.store.save_session(&peer).await.unwrap();
    let link = |path: &str| {
        dispatch(
            &state,
            "session.resolveLink",
            Some(json!({"sessionId":session.id,"path":path})),
        )
    };
    let name = "business-main.md";
    for n in 3..=6 {
        let path = format!("run/pa{n}/{name}");
        _fixture.write(&format!("member/{path}"), "file");
        register(&state, &peer.id, &path, None).await.unwrap();
        if n == 3 {
            let first = link(name).await.unwrap();
            assert_eq!(first["artifact"]["sessionId"], peer.id);
            assert_eq!(first["artifact"]["path"], path);
            assert_eq!(first["artifact"]["role"], "deliverable");
            assert_eq!(first["artifact"]["source"], "workspace");
            assert!(first["artifact"]["canonicalId"].is_string());
            assert_eq!(
                link("./business-main.md").await.unwrap()["status"],
                "not_found"
            );
            let off = dispatch(
                &state,
                "session.resolveLink",
                Some(json!({"sessionId":session.id,"path":name,"allowTodoFallback":false})),
            )
            .await
            .unwrap();
            assert_eq!(off["status"], "not_found");
        }
    }
    let mut duplicate = peer.clone();
    duplicate.id = "duplicate".into();
    state.store.save_session(&duplicate).await.unwrap();
    register(&state, &duplicate.id, "run/pa4/business-main.md", None)
        .await
        .unwrap();
    state
        .store
        .pin_artifact(
            &peer.id,
            ArtifactSource::Workspace,
            "run/pa3/business-main.md",
            true,
        )
        .await
        .unwrap();
    let multi = link(name).await.unwrap();
    assert_eq!(multi["status"], "ambiguous");
    let items = multi["candidates"].as_array().unwrap();
    assert_eq!(items.len(), 4);
    assert_eq!(items[0]["path"], "run/pa3/business-main.md");
    assert_eq!(items[0]["pinned"], true);
    assert_eq!(items[1]["sessionId"], "duplicate");
    for member in [&mut peer, &mut duplicate] {
        member.status = agenta_protocol::SessionStatus::Archived;
        state.store.save_session(member).await.unwrap();
    }
    assert_eq!(link(name).await.unwrap()["status"], "not_found");
    fs::create_dir_all(root.join("sub")).unwrap();
    for path in [name, "sub/business-main.md"] {
        fs::write(root.join(path), "data").unwrap();
        register(&state, &session.id, path, None).await.unwrap();
    }
    assert_eq!(link(name).await.unwrap()["status"], "ambiguous");
    // A produced root file must compete with a nested delivery, not be shadowed.
    let mut produced = agenta_protocol::SessionEvent::new(
        &session.id,
        0,
        agenta_protocol::SessionEventKind::FileChange,
    );
    fs::write(root.join("summary.md"), "produced").unwrap();
    produced.data = Some(json!({"changes":[{"path":"summary.md","kind":"add"}]}));
    state.store.append_event(&mut produced).await.unwrap();
    fs::write(root.join("sub/summary.md"), "delivery").unwrap();
    register(&state, &session.id, "sub/summary.md", None)
        .await
        .unwrap();
    let summary = link("summary.md").await.unwrap();
    assert_eq!(summary["candidates"][0]["role"], "deliverable");
    assert_eq!(summary["candidates"][1]["role"], "produced");
    assert_eq!(link("sub/").await.unwrap()["status"], "directory");

    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
}

#[test]
fn automatic_discovery_does_not_define_preview_or_delivery_eligibility() {
    for ext in [
        "zip", "tar", "gz", "tgz", "7z", "json", "jsonl", "ndjson", "parquet", "yaml", "yml",
        "ipynb",
    ] {
        assert!(indexed_format(Path::new(&format!("artifact.{ext}"))).is_some());
    }
    assert!(indexed_format(Path::new("model.unknown")).is_none());
}

#[tokio::test]
async fn chat_short_links_use_only_unique_live_session_artifacts() {
    use crate::rpc::{dispatch, tests::fixture_with_events};
    use agenta_protocol::Effort;
    use serde_json::json;

    let (state, _events) = fixture_with_events().await;
    let _fixture = Fixture(state.home.canonicalize().unwrap());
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
    let resolve = |path: &str| {
        dispatch(
            &state,
            "session.resolveFile",
            Some(json!({"sessionId": session.id, "path": path})),
        )
    };
    let report = "runs/a/REPORT.md";
    let detail = "runs/a/results/round3.md";
    fs::create_dir_all(root.join("runs/a/results")).unwrap();
    fs::write(root.join(report), "# Report").unwrap();
    fs::write(root.join(detail), "details").unwrap();
    assert!(resolve("REPORT.md").await.is_err());
    register(&state, &session.id, report, None).await.unwrap();
    assert!(resolve("./REPORT.md").await.is_err());
    let found = resolve("REPORT.md:7:2").await.unwrap();
    assert_eq!(found["sessionId"], session.id);
    assert_eq!(found["path"], report);
    assert_eq!(found["line"], 7);
    assert_eq!(found["column"], 2);
    assert_eq!(resolve("results/round3.md").await.unwrap()["path"], detail);
    for path in ["round3.md", "PORT.md", "wrong/REPORT.md", "x/../REPORT.md"] {
        assert!(resolve(path).await.is_err(), "{path}");
    }
    assert_eq!(
        resolve("../REPORT.md").await.unwrap_err().message,
        OUTSIDE_WORKSPACE_MESSAGE
    );
    for base in [
        json!({"basePath":"other.md"}),
        json!({"baseSource":"workspace"}),
    ] {
        let mut params = base;
        params["sessionId"] = json!(session.id);
        params["path"] = json!("REPORT.md");
        assert!(dispatch(&state, "session.resolveFile", Some(params))
            .await
            .is_err());
    }

    let link = |path: &str| {
        dispatch(
            &state,
            "session.resolveLink",
            Some(json!({"sessionId":session.id,"path":path})),
        )
    };
    fs::write(root.join("REPORT.md"), "unregistered").unwrap();
    assert_eq!(link("REPORT.md").await.unwrap()["artifact"]["path"], report);
    assert_eq!(
        link("./REPORT.md").await.unwrap()["artifact"]["path"],
        "REPORT.md"
    );
    assert_eq!(resolve("REPORT.md").await.unwrap()["path"], report);
    fs::remove_file(root.join("REPORT.md")).unwrap();
    for name in [
        "archive.zip",
        "archive.tar.gz",
        "metrics.jsonl",
        "model.unknown",
        "README",
    ] {
        let target = format!("runs/a/results/{name}");
        fs::write(root.join(&target), "data").unwrap();
        assert_eq!(
            link(&format!("results/{name}")).await.unwrap()["artifact"]["path"],
            target
        );
    }
    for path in [
        "results/",
        "./runs/a/results",
        root.join("runs/a/results").to_str().unwrap(),
    ] {
        assert_eq!(
            link(path).await.unwrap(),
            json!({"status":"directory","path":"runs/a/results","source":"workspace","sessionId":session.id})
        );
    }
    assert_eq!(link("../other").await.unwrap()["status"], "outside_scope");
    assert_eq!(link("oops.md").await.unwrap()["status"], "not_found");
    fs::create_dir_all(root.join("runs/a/.git")).unwrap();
    fs::write(root.join("runs/a/.git/private.md"), "private").unwrap();
    assert_ne!(link(".git/private.md").await.unwrap()["status"], "resolved");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&root, root.join("runs/a/escape")).unwrap();
        assert_eq!(link("escape/").await.unwrap()["status"], "outside_scope");
    }

    let other = "runs/b/REPORT.md";
    fs::create_dir_all(root.join("runs/b")).unwrap();
    fs::write(root.join(other), "second").unwrap();
    let mut sibling = session.clone();
    sibling.id = uuid::Uuid::new_v4().to_string();
    state.store.save_session(&sibling).await.unwrap();
    register(&state, &sibling.id, other, None).await.unwrap();
    assert_eq!(resolve("REPORT.md").await.unwrap()["path"], report);
    register(&state, &session.id, other, None).await.unwrap();
    assert_eq!(
        resolve("REPORT.md").await.unwrap_err().message,
        "匹配到多个产物，请在当前会话的产物列表中按目录选择。"
    );
    assert_eq!(resolve("b/REPORT.md").await.unwrap()["path"], other);
    fs::write(root.join("REPORT.md"), "exact").unwrap();
    assert!(resolve("REPORT.md").await.is_err());
    assert_eq!(resolve("./REPORT.md").await.unwrap()["path"], "REPORT.md");
    fs::remove_file(root.join("REPORT.md")).unwrap();
    fs::remove_file(root.join(other)).unwrap();
    assert_eq!(resolve("REPORT.md").await.unwrap()["path"], report);
    fs::remove_file(root.join(report)).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(root.join(detail), root.join(report)).unwrap();
    assert!(resolve("REPORT.md").await.is_err());
    assert!(resolve("results/round3.md").await.is_err());

    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
}

#[tokio::test]
async fn session_file_rpc_uses_document_base_path_and_base_source() {
    use crate::rpc::{dispatch, tests::fixture_with_events};
    use agenta_protocol::Effort;
    use serde_json::json;

    let (state, _events) = fixture_with_events().await;
    let fixture = Fixture(state.home.canonicalize().unwrap());
    let agent =
        agenta_core::service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Fixture");
    state.store.save_agent(&agent).await.unwrap();
    let mut session: Session = serde_json::from_value(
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
    fs::create_dir_all(root.join("reports/diagrams")).unwrap();
    fs::write(root.join("reports/REPORT.md"), "# Report").unwrap();
    fs::write(root.join("reports/diagrams/fig.png"), pixel_png()).unwrap();
    fs::create_dir_all(root.join("shared")).unwrap();
    fs::write(root.join("shared/logo.svg"), "<svg/>").unwrap();
    fs::write(root.join("root.png"), pixel_png()).unwrap();
    let outside = fixture.write_bytes("outside.png", &pixel_png());
    let session_id = session.id.clone();

    let resolve = |path: &str, base_path: Option<&str>, base_source: Option<ArtifactSource>| {
        let mut params = json!({"sessionId": session_id, "path": path});
        if let Some(base_path) = base_path {
            params["basePath"] = json!(base_path);
        }
        if let Some(base_source) = base_source {
            params["baseSource"] = json!(base_source);
        }
        dispatch(&state, "session.resolveFile", Some(params))
    };

    let artifact = resolve("./diagrams/fig.png", Some("reports/REPORT.md"), None)
        .await
        .unwrap();
    assert_eq!(artifact["path"], "reports/diagrams/fig.png");
    assert_eq!(artifact["source"], "workspace");
    assert_eq!(artifact["format"], "image");
    let svg = resolve(
        "../shared/logo.svg",
        Some("reports/REPORT.md"),
        Some(ArtifactSource::Workspace),
    )
    .await
    .unwrap();
    assert_eq!(svg["path"], "shared/logo.svg");
    assert_eq!(svg["format"], "image");
    let fallback = resolve("root.png", Some("reports/REPORT.md"), None)
        .await
        .unwrap();
    assert_eq!(fallback["path"], "root.png");
    let error = resolve("../../outside.png", Some("reports/REPORT.md"), None)
        .await
        .unwrap_err();
    assert_eq!(error.code, -32004);
    assert_eq!(error.message, OUTSIDE_WORKSPACE_MESSAGE);
    let error = resolve(outside.to_str().unwrap(), None, None)
        .await
        .unwrap_err();
    assert_eq!(error.code, -32004);
    assert_eq!(error.message, OUTSIDE_WORKSPACE_MESSAGE);

    session.runtime = RuntimeKind::Antigravity;
    session.native_session_id = Some("native".to_owned());
    state.store.save_session(&session).await.unwrap();
    let native_root = state.home.join(format!(
        "runtimes/antigravity-sessions/{}/antigravity-cli/brain/native",
        session.id
    ));
    fs::create_dir_all(native_root.join("diagrams")).unwrap();
    fs::write(native_root.join("report.md"), "# Native report").unwrap();
    fs::write(native_root.join("diagrams/fig.png"), pixel_png()).unwrap();
    let native = resolve(
        "./diagrams/fig.png",
        Some("report.md"),
        Some(ArtifactSource::Antigravity),
    )
    .await
    .unwrap();
    assert_eq!(native["source"], "antigravity");
    assert_eq!(native["format"], "image");
    assert_eq!(native["path"], "diagrams/fig.png");

    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
}

#[tokio::test]
async fn registry_backfills_long_history_and_preserves_pins_across_restart() {
    use crate::rpc::{dispatch, tests::fixture_with_events};
    use agenta_protocol::{Effort, SessionEvent, SessionEventKind as Kind, SessionStatus};
    use serde_json::json;
    let (mut state, _events) = fixture_with_events().await;
    let fixture = Fixture(state.home.canonicalize().unwrap());
    let agent =
        agenta_core::service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Owner");
    state.store.save_agent(&agent).await.unwrap();
    let mut s: Session = serde_json::from_value(
        dispatch(
            &state,
            "session.create",
            Some(json!({
                "agentId":agent.id,"temporaryWorkspace":true
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    s.todo_id = Some("multi".into());
    s.created_at = at(10);
    state.store.save_session(&s).await.unwrap();
    let root = workspace_root(&s).unwrap();
    for name in ["REPORT.md", "old file.md", "written.md", "gone.html"] {
        let path = root.join(name);
        fs::write(&path, name).unwrap();
        if name != "REPORT.md" {
            File::open(path)
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH)
                .unwrap();
        }
    }
    let mut msg = SessionEvent::new(&s.id, 0, Kind::AssistantMessage);
    msg.text = Some(
        "[report](REPORT.md) [ref](old%20file.md#L5) `written.md` [bad](../../escape.md)".into(),
    );
    state.store.append_event(&mut msg).await.unwrap();
    let mut change = SessionEvent::new(&s.id, 0, Kind::FileChange);
    change.data = Some(json!({"changes":[{"path":"written.md","kind":{"type":"update"}}]}));
    state.store.append_event(&mut change).await.unwrap();
    let last = state.store.artifact_range(&s.id).await.unwrap().1;
    sqlx::query(
        "WITH RECURSIVE n(i) AS (SELECT ?1+1 UNION ALL SELECT i+1 FROM n WHERE i<28511)
        INSERT INTO session_events(id,session_id,seq,created_at,data)
        SELECT 'delta'||i,?2,i,'2026-12-18',json_object('kind','assistant_delta','seq',i) FROM n",
    )
    .bind(last)
    .bind(&s.id)
    .execute(state.store.pool())
    .await
    .unwrap();
    let params = json!({"sessionId":s.id});
    let list = |state: AppState| {
        let p = params.clone();
        async move {
            dispatch(&state, "session.artifacts", Some(p))
                .await
                .unwrap()
        }
    };
    let (a, b) = tokio::join!(list(state.clone()), list(state.clone()));
    assert_eq!(a, b);
    assert_eq!(a.as_array().unwrap().len(), 3);
    let role = |items: &serde_json::Value, path: &str| {
        items
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["path"] == path)
            .unwrap()["role"]
            .clone()
    };
    assert_eq!(role(&a, "REPORT.md"), "produced");
    assert_eq!(role(&a, "old file.md"), "referenced");
    assert_eq!(role(&a, "written.md"), "produced");
    assert_eq!(
        state.store.artifact_range(&s.id).await.unwrap(),
        (28511, 28511)
    );
    let mut later = SessionEvent::new(&s.id, 0, Kind::AssistantMessage);
    later.text = Some("`written.md` [gone](gone.html)".into());
    state.store.append_event(&mut later).await.unwrap();
    assert_eq!(role(&list(state.clone()).await, "written.md"), "produced");
    register(&state, &s.id, "REPORT.md", Some("交付".into()))
        .await
        .unwrap();
    assert!(register(&state, &s.id, "../agenta.db", None).await.is_err());
    dispatch(
        &state,
        "session.pinArtifact",
        Some(json!({"sessionId":s.id,"source":"workspace","path":"REPORT.md","pinned":true})),
    )
    .await
    .unwrap();
    let mut marker = SessionEvent::new(&s.id, 0, Kind::Notice);
    marker.data = Some(json!({"historyRewind":{"afterSeq":28511,"beforeSeq":later.seq}}));
    state.store.append_event(&mut marker).await.unwrap();
    let mut deletion = SessionEvent::new(&s.id, 0, Kind::FileChange);
    deletion.data = Some(
        json!({"changes":[{"path":"written.md","kind":"delete"},{"path":"REPORT.md","kind":{"type":"delete"}}]}),
    );
    state.store.append_event(&mut deletion).await.unwrap();
    fs::remove_file(root.join("REPORT.md")).unwrap();
    state.store.pool().close().await;
    state.store = agenta_core::Store::open(&fixture.0.join("agenta.db"))
        .await
        .unwrap();
    let items = list(state.clone()).await;
    assert_eq!(items.as_array().unwrap().len(), 2);
    assert_eq!(items[0]["title"], "交付");
    assert_eq!(items[0]["pinned"], true);
    assert_eq!(items[0]["exists"], false);
    assert_eq!(items[0]["role"], "deliverable");
    // The delete removed written.md from the index. Restoring the earlier
    // checkpoint must rehydrate it, but not the already rewound gone.html.
    let mut restore = SessionEvent::new(&s.id, 0, Kind::Notice);
    restore.data = Some(json!({"historyRewind":{"afterSeq":marker.seq,"beforeSeq":deletion.seq}}));
    state.store.append_event(&mut restore).await.unwrap();
    let restored = list(state.clone()).await;
    assert_eq!(role(&restored, "written.md"), "produced");
    assert_eq!(restored.as_array().unwrap().len(), 3);
    assert!(restored.as_array().unwrap().iter().all(|a| a["path"] != "gone.html"));
    let mut second = s.clone();
    second.id = "second".into();
    state.store.save_session(&second).await.unwrap();
    register(&state, &second.id, "old file.md", None)
        .await
        .unwrap();
    let todo = || dispatch(&state, "todo.artifacts", Some(json!({"todoId":"multi"})));
    let all = todo().await.unwrap();
    assert_eq!(all.as_array().unwrap().len(), 4);
    assert_eq!(all[1]["sessionId"], "second");
    assert_eq!(all[1]["agentName"], agent.name);
    second.status = SessionStatus::Archived;
    state.store.save_session(&second).await.unwrap();
    assert_eq!(todo().await.unwrap().as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn restored_checkout_replays_registration_and_old_absolute_path() {
    use crate::rpc::{dispatch, tests::fixture_with_events};
    use agenta_protocol::{Effort, SessionEvent, SessionEventKind as Kind};
    use serde_json::json;
    let (state, _events) = fixture_with_events().await;
    let fixture = Fixture(state.home.canonicalize().unwrap());
    let agent =
        agenta_core::service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Test");
    state.store.save_agent(&agent).await.unwrap();
    let mut session: Session = serde_json::from_value(
        dispatch(
            &state,
            "session.create",
            Some(json!({
                "agentId":agent.id,"temporaryWorkspace":true
            })),
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let original = workspace_root(&session).unwrap();
    for name in ["a.md", "b.md"] {
        fs::write(original.join(name), "old").unwrap();
    }
    let mut write = SessionEvent::new(&session.id, 0, Kind::FileChange);
    write.data = Some(json!({"changes":[{"path":original.join("a.md"),"kind":"add"}]}));
    state.store.append_event(&mut write).await.unwrap();
    register(&state, &session.id, "b.md", Some("主报告".into()))
        .await
        .unwrap();
    let mut delete = SessionEvent::new(&session.id, 0, Kind::FileChange);
    delete.data =
        Some(json!({"changes":[{"path":"a.md","kind":"delete"},{"path":"b.md","kind":"delete"}]}));
    state.store.append_event(&mut delete).await.unwrap();
    let list = || {
        dispatch(
            &state,
            "session.artifacts",
            Some(json!({"sessionId":session.id})),
        )
    };
    assert_eq!(list().await.unwrap(), json!([]));
    let mut marker = SessionEvent::new(&session.id, 0, Kind::Notice);
    marker.data = Some(
        json!({"historyRewind":{"afterSeq":write.seq,"beforeSeq":delete.seq,"previousRoot":original}}),
    );
    for name in ["a.md", "b.md"] {
        fs::remove_file(original.join(name)).unwrap();
        fixture.write(&format!("restored/{name}"), "restored");
    }
    let stale = session.clone();
    session.worktree_path = Some(fixture.0.join("restored").to_str().unwrap().to_owned());
    state.store.save_session(&session).await.unwrap();
    state.store.append_event(&mut marker).await.unwrap();
    let range = state.store.artifact_range(&session.id).await.unwrap();
    assert!(range.0 < range.1);
    assert!(!state.store.apply_artifacts(&stale, Some(range), &[]).await.unwrap());
    assert_eq!(state.store.artifact_range(&session.id).await.unwrap(), range);
    // Simulate todo.artifacts continuing with a roster read before the restore.
    let reloaded = registry::for_session(&state, stale, Vec::new()).await.unwrap();
    assert_eq!(reloaded.len(), 2);
    let results = list().await.unwrap();
    assert_eq!(results[0]["title"], "主报告");
    assert_eq!(results[0]["role"], "deliverable");
    assert_eq!(results[1]["path"], "a.md");
    assert_eq!(results[1]["role"], "produced");
}

#[tokio::test]
async fn external_viewer_requires_rpc_auth_and_never_indexes_or_streams_files() {
    use crate::rpc::{dispatch, tests::fixture_with_events};
    use agenta_protocol::Effort;
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use serde_json::json;
    use tower::ServiceExt;

    let (state, _events) = fixture_with_events().await;
    let fixture = Fixture(state.home.canonicalize().unwrap());
    let agent =
        agenta_core::service::default_agent(RuntimeKind::Fake, "fake", Effort::Medium, "Fixture");
    state.store.save_agent(&agent).await.unwrap();
    let mut session: Session = serde_json::from_value(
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
    let doc = fixture.write("my skills/SKILL.md", "[script](scripts/check.py)");
    let script = fixture.write("my skills/scripts/check.py", "print(42)");
    let image = fixture.write_bytes("my skills/img.png", &pixel_png());
    let link = |path: &str, base: Option<&Path>| {
        dispatch(
            &state,
            "session.resolveLink",
            Some(json!({"sessionId":session.id,"path":path,"baseExternalPath":base})),
        )
    };
    let url = url::Url::from_file_path(&script).unwrap();
    let result = link(&format!("{url}:12:4"), None).await.unwrap();
    assert_eq!(result["status"], "external_file");
    assert_eq!(result["file"]["title"], "check.py");
    assert_eq!(result["file"]["path"], json!(script));
    assert_eq!(result["file"]["displayPath"], json!(script)); // AGENTA_HOME is not HOME.
    assert_eq!(result["file"]["line"], 12);
    assert_eq!(result["file"]["column"], 4);
    assert_eq!(
        link("scripts/check.py:12:4", Some(&doc)).await.unwrap(),
        result
    );
    assert_eq!(
        link("scripts/", Some(&doc)).await.unwrap()["status"],
        "external_directory"
    );
    assert_eq!(
        link("missing.md", Some(&doc)).await.unwrap()["status"],
        "not_found"
    );
    assert_eq!(
        link(fixture.0.join("missing.md").to_str().unwrap(), None)
            .await
            .unwrap()["status"],
        "not_found"
    );
    assert_eq!(
        link("../../../etc/passwd", None).await.unwrap()["status"],
        "outside_scope"
    );
    fs::create_dir_all(root.join("scripts")).unwrap();
    let local_skill = root.join("SKILL.md");
    fs::write(&local_skill, "[scripts](scripts/)").unwrap();
    assert_eq!(
        link("scripts/", Some(&local_skill)).await.unwrap()["status"],
        "directory"
    );
    let inside = root.join("code.py");
    fs::write(&inside, "x=1").unwrap();
    assert_eq!(
        link(inside.to_str().unwrap(), Some(&doc)).await.unwrap()["status"],
        "resolved"
    );
    assert_eq!(
        link("../../../etc/passwd", Some(&inside)).await.unwrap()["status"],
        "outside_scope"
    );
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::write(root.join(".git/internals"), "private").unwrap();
    assert_eq!(
        link(root.join(".git/internals").to_str().unwrap(), None)
            .await
            .unwrap()["status"],
        "not_found"
    );
    let app = crate::ws::router(state.clone());
    let rpc = |token: &str| {
        app.clone().oneshot(Request::post("/rpc")
        .header("Content-Type","application/json")
        .header("Authorization",format!("Bearer {token}"))
        .body(Body::from(json!({"jsonrpc":"2.0","id":1,"method":"file.preview","params":{"path":script}}).to_string())).unwrap())
    };
    for token in ["", &state.asset_token] {
        assert_eq!(rpc(token).await.unwrap().status(), StatusCode::UNAUTHORIZED);
    }
    let response = rpc(&state.auth_token).await.unwrap();
    let json: serde_json::Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(
        json["result"],
        json!({"content":"print(42)","truncated":false})
    );
    let encoded = percent_encoding::utf8_percent_encode(
        image.to_str().unwrap(),
        percent_encoding::NON_ALPHANUMERIC,
    );
    for source in ["workspace", "antigravity", "external"] {
        let req = Request::get(format!(
            "/artifacts/{}/{source}/{encoded}?token={}",
            session.id, state.asset_token
        ))
        .body(Body::empty())
        .unwrap();
        assert_eq!(
            app.clone().oneshot(req).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
    }
    session.worktree_path = None;
    state.store.save_session(&session).await.unwrap();
    assert_eq!(
        link(script.to_str().unwrap(), None).await.unwrap()["status"],
        "external_file"
    );
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM session_artifacts WHERE session_id=?")
            .bind(&session.id)
            .fetch_one(state.store.pool())
            .await
            .unwrap();
    assert_eq!(count, 0);
    state.runtime_manager.stop_all().await;
    state.store.pool().close().await;
}

#[tokio::test]
async fn external_viewer_bounds_and_special_files() {
    use crate::external_files::{describe, preview};
    use agenta_protocol::{FileResolutionOutcome, ReadExternalFileParams};
    let fixture = Fixture::new();
    let read = |path: &Path| {
        preview(ReadExternalFileParams {
            path: path.to_str().unwrap().into(),
        })
    };
    let big = fixture.write_bytes("big.txt", &vec![b'a'; MAX_PREVIEW_BYTES as usize + 1]);
    let result = read(&big).await.unwrap();
    assert!(result.truncated);
    assert_eq!(result.content.len(), MAX_PREVIEW_BYTES as usize);
    let png = fixture.write_bytes("small.png", &pixel_png());
    assert_eq!(
        read(&png).await.unwrap().content,
        format!("data:image/png;base64,{PIXEL_PNG}")
    );
    File::options()
        .write(true)
        .open(&png)
        .unwrap()
        .set_len(MAX_IMAGE_BYTES + 1)
        .unwrap();
    for path in [
        png,
        fixture.write("a.svg", "<svg/>"),
        fixture.write("a.avif", "small"),
    ] {
        let Some(FileResolutionOutcome::ExternalFile { file }) = describe(&path, false, None, None)
        else {
            panic!()
        };
        assert_eq!(file.format, ArtifactFormat::File);
        assert!(read(&path).await.is_err());
    }
    for path in [
        Path::new("Cargo.toml"),
        Path::new("../Cargo.toml"),
        &fixture.0,
        Path::new("/dev/zero"),
    ] {
        assert!(read(path).await.is_err());
    }
    #[cfg(unix)]
    {
        // Darwin sun_path is 104 bytes, shorter than some canonical TMPDIRs.
        let dir = Path::new("/tmp").join(format!("agenta-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let socket_dir = Fixture(dir);
        let socket = socket_dir.0.join("socket");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let fifo = fixture.0.join("fifo");
        assert!(std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success());
        for path in [&socket, &fifo] {
            assert!(read(path).await.is_err());
        }
    }
}
