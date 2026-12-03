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
}
