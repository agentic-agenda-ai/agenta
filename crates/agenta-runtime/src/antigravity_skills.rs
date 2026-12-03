//! Filesystem layout for the native `antigravity acp --gemini-dir` entry point.

use crate::acp_skills::materialize;
use anyhow::{bail, Context, Result};
use serde_json::{Map, Value};
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use uuid::Uuid;
use walkdir::WalkDir;

const CLI: &str = "antigravity-cli";
const DESKTOP: &str = "antigravity";
const CONFIG: &str = "config";
const SETTINGS: &str = "settings.json";
const IDENTITY: &[&str] = &[
    "antigravity_state.pbtxt",
    "jetski_state.pbtxt",
    "installation_id",
];

pub(crate) fn session_home(home: &Path, session_id: &str) -> PathBuf {
    home.join("runtimes/antigravity-sessions").join(session_id)
}

pub(crate) fn legacy_agent_home(home: &Path, agent_id: &str) -> PathBuf {
    home.join("runtimes/antigravity").join(agent_id)
}

/// The native files belong to the runtime session. A migrated brain directory
/// may point back to the same native session in the old per-agent home.
pub fn artifact_root(
    home: &Path,
    session_id: &str,
    agent_id: &str,
    native_id: &str,
) -> Option<PathBuf> {
    for id in [session_id, agent_id, native_id] {
        let mut parts = Path::new(id).components();
        if !matches!(parts.next(), Some(Component::Normal(part)) if part == id)
            || parts.next().is_some()
        {
            return None;
        }
    }
    let home = home.canonicalize().ok()?;
    let candidates = [session_home(&home, session_id), legacy_agent_home(&home, agent_id)]
        .map(|dir| dir.join(CLI).join("brain").join(native_id));
    candidates.iter().find_map(|candidate| {
        let root = candidate.canonicalize().ok()?;
        (candidates.contains(&root) && root.is_dir()).then_some(root)
    })
}

/// Prepare a Gemini directory dedicated to one Agenta session. The caller owns
/// the target and its parent and serializes launches for that session. Keep the
/// target across restarts to retain newly created native session state. Pass the
/// old Agenta per-agent Gemini directory and set `restore_legacy` when migrating
/// an existing native session ID.
/// The native CLI uses its default app-data directory and the caller's HOME.
pub(crate) fn prepare_gemini_dir(
    target: &Path,
    user_gemini: Option<&Path>,
    legacy_agent_gemini: &Path,
    restore_legacy: bool,
    grants: Option<&[String]>,
    common_roots: &[PathBuf],
) -> Result<()> {
    let existing = local_dir(target)?;
    let parent = target
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .context("Antigravity session Gemini directory needs an explicit parent")?;
    fs::create_dir_all(parent)?;
    let staging = parent.join(format!(".gemini-{}", Uuid::new_v4()));
    create_private_dir(&staging)?;

    let result: Result<()> = (|| {
        prepare_config(
            &staging,
            user_gemini,
            legacy_agent_gemini,
            grants,
            common_roots,
        )?;
        if existing {
            local_dir(&target.join(CLI))?
                .then_some(())
                .context("missing Antigravity session app-data directory")?;
            for name in [
                CONFIG,
                SETTINGS,
                "skills",
                "antigravity-cli/skills",
                "antigravity/skills",
                "antigravity-cli/settings.json",
            ] {
                install_config(&staging, target, name)?;
            }
        } else {
            prepare_state(&staging, user_gemini, legacy_agent_gemini, restore_legacy)?;
            fs::rename(&staging, target)?;
        }
        Ok(())
    })();
    // A failed preparation can be retried with the same target.
    match fs::remove_dir_all(&staging) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => {
            tracing::warn!(path = %staging.display(), %error, "remove Gemini staging directory")
        }
    }
    result.with_context(|| format!("prepare Antigravity Gemini directory {}", target.display()))
}

fn prepare_config(
    staging: &Path,
    user_gemini: Option<&Path>,
    legacy: &Path,
    grants: Option<&[String]>,
    common_roots: &[PathBuf],
) -> Result<()> {
    let config = staging.join(CONFIG);
    fs::create_dir(staging.join(CLI))?;
    fs::create_dir(staging.join(DESKTOP))?;
    for name in [SETTINGS, "antigravity-cli/settings.json"] {
        let destination = staging.join(name);
        if let Some(source) = first_existing(legacy, user_gemini, name, Path::is_file) {
            if grants.is_some() {
                copy_settings(&source, &destination)?;
            } else {
                fs::copy(source, destination)?;
            }
        }
    }
    let Some(grants) = grants else {
        for name in [
            CONFIG,
            "skills",
            "antigravity-cli/skills",
            "antigravity/skills",
        ] {
            if let Some(source) = first_existing(legacy, user_gemini, name, Path::is_dir) {
                link_state(&source.canonicalize()?, &staging.join(name))?;
            }
        }
        return Ok(());
    };
    fs::create_dir(&config)?;
    let source = [Some(legacy), user_gemini]
        .into_iter()
        .flatten()
        .map(|root| root.join(CONFIG))
        .find(|path| path.is_dir());
    if let Some(source) = source {
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            let name = entry.file_name();
            if discovery_config(&name.to_string_lossy()) || name == ".migrated" {
                continue;
            }
            let output = config.join(&name);
            if name == "config.json" || name == SETTINGS {
                copy_settings(&entry.path(), &output)?;
            } else if entry.path().is_file()
                || matches!(name.to_str(), Some("rules" | "hooks" | "mcp"))
            {
                copy_tree(&entry.path(), &output)?;
            }
        }
    }

    // Prevent native migration from bringing old customization sources back.
    fs::write(config.join(".migrated"), [])?;
    let mut sources = Vec::new();
    for root in user_gemini.into_iter().chain(std::iter::once(legacy)) {
        sources.push(root.join(CONFIG).join("skills"));
        sources.push(root.join(CLI).join("skills"));
        sources.push(root.join(DESKTOP).join("skills"));
        sources.push(root.join("skills"));
    }
    sources.extend_from_slice(common_roots);
    materialize(&config.join("skills"), grants, &sources)?;

    Ok(())
}

fn first_existing(
    legacy: &Path,
    user_gemini: Option<&Path>,
    name: &str,
    present: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    std::iter::once(legacy)
        .chain(user_gemini)
        .map(|home| home.join(name))
        .find(|path| present(path))
}

fn discovery_config(name: &str) -> bool {
    matches!(
        name,
        "skills" | "skills.json" | "plugins" | "plugins.json" | "extensions" | "extensions.json"
    )
}

fn copy_settings(source: &Path, target: &Path) -> Result<()> {
    let mut settings: Map<String, Value> = serde_json::from_slice(&fs::read(source)?)
        .with_context(|| format!("parse Gemini settings {}", source.display()))?;
    for key in ["skills", "plugins", "extensions"] {
        settings.remove(key);
    }
    fs::write(target, serde_json::to_vec_pretty(&settings)?)?;
    Ok(())
}

fn prepare_state(
    staging: &Path,
    user_gemini: Option<&Path>,
    legacy: &Path,
    restore_legacy: bool,
) -> Result<()> {
    let cli = staging.join(CLI);
    let desktop = staging.join(DESKTOP);
    let legacy_cli = legacy.join(CLI);

    for name in IDENTITY {
        copy_first_file(
            [
                Some(legacy_cli.join(name)),
                user_gemini.map(|root| root.join(CLI).join(name)),
                user_gemini.map(|root| root.join(DESKTOP).join(name)),
            ],
            &cli.join(name),
        )?;
        copy_first_file(
            [
                Some(legacy.join(DESKTOP).join(name)),
                user_gemini.map(|root| root.join(DESKTOP).join(name)),
            ],
            &desktop.join(name),
        )?;
    }
    // The old Agenta launcher keeps native trajectories in these two
    // directories. The CLI needs writable access to them for session/load.
    // Only link ordinary directories in the Agenta-owned legacy layout.
    if restore_legacy {
        for name in ["conversations", "brain"] {
            let source = legacy_cli.join(name);
            if !source.is_dir() {
                continue;
            }
            let destination = cli.join(name);
            if owned_state_dir(&source, legacy, user_gemini)? {
                link_state(&source.canonicalize()?, &destination)?;
            } else {
                copy_tree(&source, &destination)?;
            }
        }
    }
    Ok(())
}

fn owned_state_dir(source: &Path, legacy: &Path, user_gemini: Option<&Path>) -> Result<bool> {
    // Check every component under the caller-owned legacy root before
    // sharing writable state. A redirect to user state can only be copied.
    for path in source.ancestors().take(3) {
        if !fs::symlink_metadata(path)?.is_dir() {
            return Ok(false);
        }
    }
    if let Some(user_root) = user_gemini.filter(|root| root.is_dir()) {
        if legacy
            .canonicalize()?
            .starts_with(user_root.canonicalize()?)
        {
            return Ok(false);
        }
    }
    for entry in WalkDir::new(source) {
        if entry?.file_type().is_symlink() {
            return Ok(false);
        }
    }
    Ok(true)
}

fn copy_first_file<const N: usize>(sources: [Option<PathBuf>; N], target: &Path) -> Result<()> {
    if let Some(source) = sources.into_iter().flatten().find(|path| path.is_file()) {
        fs::copy(source, target)?;
    }
    Ok(())
}

fn copy_tree(source: &Path, target: &Path) -> Result<()> {
    for entry in WalkDir::new(source).follow_links(true) {
        let entry = entry.with_context(|| format!("read {}", source.display()))?;
        let relative = entry.path().strip_prefix(source)?;
        let path = if relative.as_os_str().is_empty() {
            target.to_path_buf()
        } else {
            target.join(relative)
        };
        if entry.file_type().is_dir() {
            fs::create_dir(&path)?;
        } else if entry.file_type().is_file() {
            fs::copy(entry.path(), &path).with_context(|| {
                format!("copy {} to {}", entry.path().display(), path.display())
            })?;
        }
    }
    Ok(())
}

fn local_dir(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => Ok(true),
        Ok(_) => bail!("expected a local directory at {}", path.display()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn install_config(staging: &Path, target: &Path, name: &str) -> Result<()> {
    let destination = target.join(name);
    let backup = staging.join(format!("{name}.previous"));
    let had_previous = match fs::rename(&destination, &backup) {
        Ok(()) => true,
        Err(error) if error.kind() == ErrorKind::NotFound => false,
        Err(error) => return Err(error.into()),
    };
    let replacement = staging.join(name);
    if fs::symlink_metadata(&replacement).is_ok() {
        if let Err(error) = fs::rename(replacement, &destination) {
            if had_previous {
                fs::rename(backup, destination).context("restore previous Gemini configuration")?;
            }
            return Err(error.into());
        }
    }
    Ok(())
}

fn create_private_dir(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)?;
    Ok(())
}

#[cfg(unix)]
fn link_state(source: &Path, target: &Path) -> Result<()> {
    std::os::unix::fs::symlink(source, target)?;
    Ok(())
}

#[cfg(not(unix))]
fn link_state(source: &Path, target: &Path) -> Result<()> {
    copy_tree(source, target)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("agenta-gemini-test-{}", Uuid::new_v4()));
            create_private_dir(&path).unwrap();
            Self(path)
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }

        fn write(&self, path: &str, data: &str) {
            let path = self.path(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, data).unwrap();
        }

        fn skill(&self, root: &str, name: &str, data: &str) {
            self.write(&format!("{root}/{name}/SKILL.md"), data);
            self.write(&format!("{root}/{name}/references/info.txt"), data);
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn concurrent_sessions_get_only_their_grants_and_preserve_other_settings() {
        let f = Fixture::new();
        f.skill("user/config/skills", "alpha", "native");
        f.skill("user/config/skills", "ungranted", "private");
        f.skill("agent/antigravity-cli/skills", "beta", "legacy");
        f.skill("common", "alpha", "shadowed");
        f.skill("common", "gamma", "common");
        f.skill("user/skills", "root-skill", "root");
        f.skill("user/antigravity/skills", "desktop-skill", "desktop");
        f.skill("user/antigravity-cli/skills", "cli-skill", "user cli");
        f.skill("repo/.agents/skills", "project", "workspace");
        f.write(
            "user/config/skills.json",
            r#"{"entries":[{"path":"/all"}]}"#,
        );
        f.write("user/config/plugins.json", "{}");
        f.write("user/config/plugins/source/manifest.json", "{}");
        f.write("user/config/node_modules/package/package.json", "{}");
        f.write("user/config/projects/project.json", "{}");
        f.write("user/config/rules/rule.md", "rule");
        f.write(
            "user/config/config.json",
            r#"{"plugins":{"external":{}},"userSettings":{"themeMode":"dark"}}"#,
        );
        f.write("user/config/mcp_config.json", r#"{"mcpServers":{}}"#);
        f.write(
            "user/settings.json",
            r#"{"hooks":{},"skills":{"all":true}}"#,
        );
        f.write("agent/antigravity-cli/conversations/old.db", "legacy state");
        symlink(f.path("user/config"), f.path("agent/config")).unwrap();
        symlink(f.path("user/settings.json"), f.path("agent/settings.json")).unwrap();

        std::thread::scope(|scope| {
            for (session, grants) in [
                ("one", vec!["alpha", "gamma", "root-skill"]),
                ("two", vec!["beta", "cli-skill", "desktop-skill"]),
            ] {
                let f = &f;
                scope.spawn(move || {
                    let target = f.path(session);
                    let grants: Vec<_> = grants.into_iter().map(str::to_string).collect();
                    prepare_gemini_dir(
                        &target,
                        Some(&f.path("user")),
                        &f.path("agent"),
                        false,
                        Some(&grants),
                        &[f.path("common")],
                    )
                    .unwrap();

                    let config = target.join(CONFIG);
                    let mut actual: Vec<_> = fs::read_dir(config.join("skills"))
                        .unwrap()
                        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                        .collect();
                    actual.sort();
                    assert_eq!(actual, grants);
                    assert!(!config.join("skills.json").exists());
                    assert!(!config.join("plugins.json").exists());
                    assert!(!config.join("plugins").exists());
                    assert!(!config.join("node_modules").exists());
                    assert!(!config.join("projects").exists());
                    assert_eq!(
                        fs::read_to_string(config.join("rules/rule.md")).unwrap(),
                        "rule"
                    );
                    assert!(!target.join(CLI).join("skills").exists());
                    assert!(!target.join(CLI).join("conversations").exists());
                    assert!(config.join(".migrated").is_file());
                    let config_json: Value =
                        serde_json::from_slice(&fs::read(config.join("config.json")).unwrap())
                            .unwrap();
                    assert_eq!(config_json["userSettings"]["themeMode"], "dark");
                    assert!(config_json.get("plugins").is_none());
                    assert_eq!(
                        fs::read_to_string(config.join("mcp_config.json")).unwrap(),
                        r#"{"mcpServers":{}}"#
                    );
                    assert_eq!(
                        serde_json::from_slice::<Value>(&fs::read(target.join(SETTINGS)).unwrap())
                            .unwrap(),
                        serde_json::json!({"hooks": {}})
                    );
                });
            }
        });
        assert_eq!(
            fs::read_to_string(f.path("one/config/skills/alpha/references/info.txt")).unwrap(),
            "native"
        );
        assert_eq!(
            fs::read_to_string(f.path("two/config/skills/beta/references/info.txt")).unwrap(),
            "legacy"
        );
        assert!(f.path("repo/.agents/skills/project/SKILL.md").is_file());
        assert!(f.path("user/config/plugins/source/manifest.json").is_file());
        assert!(f.path("user/config/skills.json").is_file());
    }

    #[test]
    fn restore_reuses_owned_trajectories_and_refreshes_grants() {
        let f = Fixture::new();
        f.write("user/antigravity/jetski_state.pbtxt", "login");
        f.write("agent/antigravity-cli/conversations/old.db", "conversation");
        f.write("agent/antigravity-cli/brain/old/notes", "artifact");
        f.skill("common", "first", "first");
        let target = f.path("session");
        let prepare = |grants: &[String]| {
            prepare_gemini_dir(
                &target,
                Some(&f.path("user")),
                &f.path("agent"),
                true,
                Some(grants),
                &[f.path("common")],
            )
        };
        prepare(&["first".to_string()]).unwrap();
        assert_eq!(
            fs::read_link(target.join(CLI).join("conversations")).unwrap(),
            f.path("agent/antigravity-cli/conversations")
                .canonicalize()
                .unwrap()
        );
        assert_eq!(
            fs::read_to_string(target.join(CLI).join("brain/old/notes")).unwrap(),
            "artifact"
        );
        let login = target.join(CLI).join("jetski_state.pbtxt");
        assert_eq!(fs::read_to_string(&login).unwrap(), "login");
        fs::write(&login, "refreshed").unwrap();
        fs::write(target.join(CLI).join("conversations/new.db"), "new turn").unwrap();

        prepare(&[]).unwrap();
        assert!(fs::read_dir(target.join("config/skills"))
            .unwrap()
            .next()
            .is_none());
        assert_eq!(fs::read_to_string(login).unwrap(), "refreshed");
        assert_eq!(
            fs::read_to_string(f.path("user/antigravity/jetski_state.pbtxt")).unwrap(),
            "login"
        );
        assert_eq!(
            fs::read_to_string(f.path("agent/antigravity-cli/conversations/new.db")).unwrap(),
            "new turn"
        );
    }

    #[test]
    fn toggling_isolation_replaces_only_skill_discovery() {
        let f = Fixture::new();
        f.skill("user/config/skills", "selected", "chosen");
        f.skill("user/antigravity-cli/skills", "default", "native default");
        f.write("user/config/skills.json", r#"{"entries":[]}"#);
        let target = f.path("session");
        let prepare = |grants: Option<&[String]>| {
            prepare_gemini_dir(
                &target,
                Some(&f.path("user")),
                &f.path("legacy"),
                false,
                grants,
                &[],
            )
        };
        prepare(None).unwrap();
        assert!(target.join("config/skills.json").is_file());
        assert!(target.join(CLI).join("skills/default/SKILL.md").is_file());
        fs::write(target.join(CLI).join("native-id"), "retained").unwrap();

        prepare(Some(&["selected".to_string()])).unwrap();
        assert!(target.join("config/skills/selected/SKILL.md").is_file());
        assert!(!target.join("config/skills.json").exists());
        assert!(!target.join(CLI).join("skills/default/SKILL.md").exists());
        assert_eq!(
            fs::read_to_string(target.join(CLI).join("native-id")).unwrap(),
            "retained"
        );

        prepare(None).unwrap();
        assert!(target.join(CLI).join("skills/default/SKILL.md").is_file());
        assert!(f.path("user/config/skills.json").is_file());
    }

    #[test]
    fn restore_copies_redirected_state_and_rejects_redirected_target() {
        let f = Fixture::new();
        f.write("user/antigravity-cli/conversations/old.db", "read only");
        fs::create_dir_all(f.path("agent/antigravity-cli")).unwrap();
        symlink(
            f.path("user/antigravity-cli/conversations"),
            f.path("agent/antigravity-cli/conversations"),
        )
        .unwrap();
        let prepare = |target: &Path| {
            prepare_gemini_dir(
                target,
                Some(&f.path("user")),
                &f.path("agent"),
                true,
                Some(&[]),
                &[],
            )
        };
        prepare(&f.path("session")).unwrap();
        assert!(local_dir(&f.path("session/antigravity-cli/conversations")).unwrap());
        let local_db = f.path("session/antigravity-cli/conversations/old.db");
        assert_eq!(fs::read_to_string(&local_db).unwrap(), "read only");
        fs::write(local_db, "local").unwrap();
        symlink(f.path("user"), f.path("redirect")).unwrap();
        assert!(prepare(&f.path("redirect")).is_err());
        assert_eq!(
            fs::read_to_string(f.path("user/antigravity-cli/conversations/old.db")).unwrap(),
            "read only"
        );
    }
}
