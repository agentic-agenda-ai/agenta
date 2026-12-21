pub use agenta_protocol::ConversationSkill as InstalledSkill;
use agenta_protocol::{Agent, ConversationSkillDetail, RuntimeKind};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

const MAX_SKILL_BYTES: u64 = 512 * 1024;
const FRONTMATTER_BYTES: usize = 32 * 1024;

#[derive(Deserialize)]
struct SkillFrontmatter {
    description: Option<String>,
}

pub(crate) fn dsh_roots(home: Option<&Path>) -> Vec<PathBuf> {
    [
        std::env::var_os("AGENTA_DSH_HOME").map(PathBuf::from),
        std::env::var_os("DSH_HOME")
            .map(PathBuf::from)
            .or_else(|| home.map(|home| home.join(".dsh"))),
        std::env::var_os("DSH_AGENTS_HOME").map(PathBuf::from),
    ]
    .into_iter()
    .flatten()
    .map(|root| root.join("skills"))
    .collect()
}

fn gemini_roots(home: Option<&Path>) -> Vec<PathBuf> {
    let Some(home) = home else {
        return Vec::new();
    };
    let gemini = home.join(".gemini");
    [
        "config/skills",
        "antigravity-cli/skills",
        "antigravity/skills",
        "skills",
    ]
    .into_iter()
    .map(|directory| gemini.join(directory))
    .collect()
}

type Env = BTreeMap<String, String>;

fn claude_skills(home: Option<&Path>, env: &Env) -> Option<PathBuf> {
    env.get("CLAUDE_CONFIG_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from))
        .or_else(|| home.map(|home| home.join(".claude")))
        .map(|root| root.join("skills"))
}

pub(crate) fn roots(runtime: Option<RuntimeKind>, source_codex: &Path) -> Vec<PathBuf> {
    configured_roots(runtime, source_codex, &Env::new())
}

pub(crate) fn configured_roots(
    runtime: Option<RuntimeKind>,
    source_codex: &Path,
    env: &Env,
) -> Vec<PathBuf> {
    let home = dirs::home_dir();
    let shared = home.iter().map(|home| home.join(".agents/skills"));
    let codex = source_codex.join("skills");
    let dsh = dsh_roots(home.as_deref());
    let gemini = gemini_roots(home.as_deref());
    let mut roots = match runtime {
        Some(RuntimeKind::Claude) => claude_skills(home.as_deref(), env).into_iter().collect(),
        Some(RuntimeKind::Dsh) => dsh.clone(),
        Some(RuntimeKind::Antigravity) => gemini.clone(),
        _ => vec![codex.clone()],
    };
    let extra = if runtime.is_none() {
        claude_skills(home.as_deref(), env)
    } else {
        None
    };
    for root in shared.chain([codex]).chain(dsh).chain(gemini).chain(extra) {
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    roots
}

pub fn list(
    runtime: Option<RuntimeKind>,
    source_codex: &Path,
    environments: &BTreeMap<String, Env>,
) -> io::Result<Vec<InstalledSkill>> {
    let empty = Env::new();
    let env = environments
        .get(runtime.unwrap_or(RuntimeKind::Claude).as_str())
        .unwrap_or(&empty);
    Catalog::new(configured_roots(runtime, source_codex, env), None, None)?.summaries(false)
}

pub fn for_conversation(
    agent: &Agent,
    source_codex: &Path,
    env: &Env,
    workspace: Option<&Path>,
) -> io::Result<Vec<InstalledSkill>> {
    Catalog::conversation(agent, source_codex, workspace, env)?.summaries(true)
}

pub fn detail_for_conversation(
    agent: &Agent,
    source_codex: &Path,
    env: &Env,
    workspace: Option<&Path>,
    name: &str,
) -> io::Result<Option<ConversationSkillDetail>> {
    if !valid_name(name) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "技能名称无效"));
    }
    Catalog::conversation(agent, source_codex, workspace, env)?.detail(name)
}

fn conversation_roots(
    runtime: RuntimeKind,
    isolated: bool,
    source_codex: &Path,
    env: &Env,
) -> Vec<PathBuf> {
    if runtime == RuntimeKind::Claude && !isolated {
        return claude_skills(dirs::home_dir().as_deref(), env)
            .into_iter()
            .collect();
    }
    if runtime == RuntimeKind::Codex && !isolated {
        // prepare_codex_home links skills from other runtimes only for explicit grants.
        let mut paths = vec![source_codex.join("skills")];
        if let Some(home) = dirs::home_dir() {
            paths.push(home.join(".agents/skills"));
        }
        paths
    } else {
        configured_roots(Some(runtime), source_codex, env)
    }
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub(crate) struct Catalog<'a> {
    roots: Vec<PathBuf>,
    grants: Option<&'a [String]>,
}

impl<'a> Catalog<'a> {
    fn conversation(
        agent: &'a Agent,
        source: &Path,
        workspace: Option<&Path>,
        env: &Env,
    ) -> io::Result<Self> {
        let mut roots = conversation_roots(agent.runtime, agent.skill_isolation, source, env);
        let mut workspace = workspace;
        if agent.runtime == RuntimeKind::Claude {
            if let Some(cwd) = workspace.take().filter(|_| !agent.skill_isolation) {
                let path = cwd.canonicalize()?.join(".claude/skills");
                if path.canonicalize().is_ok_and(|root| root == path) {
                    roots.insert(0, path);
                }
            }
        }
        Self::new(
            roots,
            workspace,
            agent.skill_isolation.then_some(agent.skills.as_slice()),
        )
    }

    fn new(
        paths: Vec<PathBuf>,
        workspace: Option<&Path>,
        grants: Option<&'a [String]>,
    ) -> io::Result<Self> {
        let mut roots = Vec::new();
        for path in paths {
            match path.canonicalize() {
                Ok(root) if !roots.contains(&root) => roots.push(root),
                Ok(_) => (),
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                Err(error) => return Err(error),
            }
        }
        // A checkout must not add an arbitrary external catalog through .agents or skills.
        if let Some(workspace) = workspace {
            let path = workspace.join(".agents/skills");
            match path.canonicalize() {
                Ok(root) => {
                    if root == workspace.canonicalize()?.join(".agents/skills")
                        || roots.contains(&root)
                    {
                        roots.insert(0, root);
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => (),
                Err(error) => return Err(error),
            }
        }
        Ok(Self { roots, grants })
    }

    fn summaries(&self, include_path: bool) -> io::Result<Vec<InstalledSkill>> {
        self.scan(None, |name, path, file, directory| {
            let mut prefix = Vec::new();
            file.take(FRONTMATTER_BYTES as u64)
                .read_to_end(&mut prefix)?;
            // Codex can cite the same authorized file via its installed symlink.
            // Keep the spelling for link matching only. Details always resolve by name.
            let alias = directory.join("SKILL.md");
            let alias_path = if include_path && alias != Path::new(&path) {
                alias.into_os_string().into_string().ok()
            } else {
                None
            };
            Ok(InstalledSkill {
                name,
                description: description(&prefix),
                path: include_path.then_some(path),
                alias_path,
            })
        })
    }

    fn detail(&self, name: &str) -> io::Result<Option<ConversationSkillDetail>> {
        let mut matches = self.scan(Some(name), |name, path, file, _| {
            let mut content = String::new();
            file.take(MAX_SKILL_BYTES + 1)
                .read_to_string(&mut content)?;
            if content.len() as u64 > MAX_SKILL_BYTES {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "技能文件过大"));
            }
            Ok(ConversationSkillDetail {
                name,
                description: description(content.as_bytes()),
                path,
                content,
            })
        })?;
        Ok(matches.pop())
    }

    fn scan<T>(
        &self,
        requested: Option<&str>,
        read: impl Fn(String, String, File, &Path) -> io::Result<T>,
    ) -> io::Result<Vec<T>> {
        let mut installed = BTreeMap::new();
        for root in &self.roots {
            for entry in fs::read_dir(root)? {
                let entry = entry?;
                let Ok(name) = entry.file_name().into_string() else {
                    continue;
                };
                if requested.is_some_and(|wanted| wanted != name)
                    || !valid_name(&name)
                    || self.grants.is_some_and(|grants| !grants.contains(&name))
                    || installed.contains_key(&name)
                {
                    continue;
                }
                let directory = entry.path();
                let Some((path, file)) = self.open_skill(&directory, &name) else {
                    continue;
                };
                let result = read(name.clone(), path, file, &directory)?;
                if requested.is_some() {
                    return Ok(vec![result]);
                }
                installed.insert(name, result);
            }
        }
        Ok(installed.into_values().collect())
    }

    pub(crate) fn installed(paths: &[PathBuf]) -> io::Result<Self> {
        Self::new(paths.to_vec(), None, None)
    }

    pub(crate) fn granted_file(&self, name: &str) -> Option<(PathBuf, File)> {
        if !valid_name(name) {
            return None;
        }
        self.roots.iter().find_map(|root| {
            let (path, file) = self.open_skill(&root.join(name), name)?;
            Some((PathBuf::from(path).parent()?.to_owned(), file))
        })
    }

    fn open_skill(&self, directory: &Path, name: &str) -> Option<(String, File)> {
        // A shared directory may be linked between catalogs, but an alias must
        // never turn a grant for one skill into access to a different one.
        let directory = directory.canonicalize().ok()?;
        if directory.file_name()? != name
            || !self
                .roots
                .iter()
                .any(|root| directory.parent() == Some(root))
        {
            return None;
        }
        let path = directory.join("SKILL.md");
        let before = path.symlink_metadata().ok()?;
        if !before.is_file() || before.len() > MAX_SKILL_BYTES || path.canonicalize().ok()? != path
        {
            return None;
        }
        let file = File::open(&path).ok()?;
        let opened = file.metadata().ok()?;
        if !opened.is_file() || opened.len() > MAX_SKILL_BYTES || path.canonicalize().ok()? != path
        {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            if (opened.dev(), opened.ino()) != (before.dev(), before.ino()) || opened.nlink() != 1 {
                return None;
            }
        }
        Some((path.into_os_string().into_string().ok()?, file))
    }
}

fn description(bytes: &[u8]) -> Option<String> {
    let prefix = &bytes[..bytes.len().min(FRONTMATTER_BYTES)];
    let mut lines = prefix.split(|byte| *byte == b'\n');
    let opening = lines.next()?;
    if opening.strip_suffix(b"\r").unwrap_or(opening) != b"---" {
        return None;
    }
    let mut yaml = Vec::new();
    for line in lines {
        if line.strip_suffix(b"\r").unwrap_or(line) == b"---" {
            let value = serde_yaml::from_slice::<SkillFrontmatter>(&yaml)
                .ok()?
                .description?;
            return Some(value.split_whitespace().collect::<Vec<_>>().join(" "));
        }
        yaml.extend_from_slice(line);
        yaml.push(b'\n');
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> PathBuf {
        std::env::temp_dir().join(format!("agenta-skill-catalog-{}", uuid::Uuid::new_v4()))
    }

    fn write_skill(directory: &Path, content: impl AsRef<[u8]>) -> io::Result<PathBuf> {
        fs::create_dir_all(directory)?;
        let path = directory.join("SKILL.md");
        fs::write(&path, content)?;
        path.canonicalize()
    }

    #[test]
    fn codex_conversation_only_includes_other_runtimes_for_explicit_grants() {
        let account = Path::new("/fixture/account");
        let paths = conversation_roots(RuntimeKind::Codex, false, account, &Env::new());
        assert_eq!(paths[0], account.join("skills"));
        assert!(paths[1..]
            .iter()
            .all(|path| path.ends_with(".agents/skills")));

        let granted = conversation_roots(RuntimeKind::Codex, true, account, &Env::new());
        assert_eq!(granted, roots(Some(RuntimeKind::Codex), account));
    }

    #[test]
    fn installed_catalog_deduplicates_roots_and_reads_frontmatter() -> io::Result<()> {
        let root = fixture();
        let first = root.join("first");
        let second = root.join("second");
        fs::create_dir_all(second.join("empty"))?;
        write_skill(
            &first.join("aa"),
            "---\ndescription: >\n  Multi-line\n  description\n---\nBody",
        )?;
        write_skill(&second.join("aa"), "---\ndescription: alternate\n---")?;
        write_skill(&second.join("bb"), "description: plain body")?;
        let result = Catalog::new(vec![first, second], None, None)?.summaries(false)?;
        assert_eq!(
            result
                .iter()
                .map(|entry| (entry.name.as_str(), entry.description.as_deref()))
                .collect::<Vec<_>>(),
            [("aa", Some("Multi-line description")), ("bb", None)]
        );
        assert!(serde_json::to_value(result)?[0].get("path").is_none());
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn conversation_uses_the_first_granted_skill_and_preserves_its_bytes() -> io::Result<()> {
        let root = fixture();
        let workspace = root.join("project");
        let installed = root.join("account/skills");
        let content = "---\r\ndescription: 例子\r\n---\r\n# 测试\r\n  \r\n";
        let path = write_skill(&workspace.join(".agents/skills/fixture-skill"), content)?;
        write_skill(&installed.join("fixture-skill"), "shadowed")?;
        write_skill(&installed.join("denied"), "secret")?;
        let grants = ["fixture-skill".to_owned()];
        let catalog = Catalog::new(vec![installed], Some(&workspace), Some(&grants))?;
        let list = catalog.summaries(true)?;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].path.as_deref(), path.to_str());
        assert!(list[0].alias_path.is_none());
        let detail = catalog.detail("fixture-skill")?.unwrap();
        assert_eq!(detail.name, list[0].name);
        assert_eq!(detail.description, list[0].description);
        assert_eq!(detail.description.as_deref(), Some("例子"));
        assert_eq!(Path::new(&detail.path), path);
        assert_eq!(detail.content, content);
        assert!(catalog.detail("denied")?.is_none());
        assert!(catalog.detail("missing")?.is_none());
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn skill_files_are_regular_bounded_and_strictly_utf8() -> io::Result<()> {
        let root = fixture();
        fs::create_dir_all(root.join("directory/SKILL.md"))?;
        let path = write_skill(&root.join("large"), "")?;
        let file = File::create(path)?;
        file.set_len(MAX_SKILL_BYTES + 1)?;
        let catalog = Catalog::new(vec![root.clone()], None, None)?;
        assert!(catalog.summaries(true)?.is_empty());
        for name in ["directory", "large"] {
            assert!(catalog.detail(name)?.is_none());
        }
        file.set_len(MAX_SKILL_BYTES)?;
        assert_eq!(
            catalog.detail("large")?.unwrap().content.len() as u64,
            MAX_SKILL_BYTES
        );
        write_skill(&root.join("invalid"), [0xff])?;
        assert_eq!(
            catalog.detail("invalid").unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        fs::remove_dir_all(root)?;
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn shared_directory_links_cannot_escape_the_catalog_or_disguise_another_skill() -> io::Result<()>
    {
        use std::os::unix::fs::symlink;
        let root = fixture();
        let account = root.join("account/skills");
        let shared = root.join("home/.agents/skills");
        let workspace = root.join("project");
        let project = workspace.join(".agents/skills");
        fs::create_dir_all(&project)?;
        let path = write_skill(&shared.join("demo"), "shared")?;
        write_skill(&account.join("demo"), "lower priority")?;
        symlink(shared.join("demo"), project.join("demo"))?;
        let denied = write_skill(&shared.join("denied"), "secret")?;
        symlink(shared.join("denied"), project.join("alias"))?;
        fs::create_dir_all(project.join("linked-file"))?;
        symlink(&denied, project.join("linked-file/SKILL.md"))?;
        let outside = root.join("unrelated/skills");
        let external = write_skill(&outside.join("escape"), "outside")?;
        symlink(outside.join("escape"), project.join("escape"))?;
        fs::create_dir_all(project.join("hard-link"))?;
        fs::hard_link(external, project.join("hard-link/SKILL.md"))?;

        let grants = ["demo", "alias", "linked-file", "escape", "hard-link"].map(String::from);
        let catalog = Catalog::new(vec![account, shared], Some(&workspace), Some(&grants))?;
        let list = catalog.summaries(true)?;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].path.as_deref(), path.to_str());
        let alias = project.canonicalize()?.join("demo/SKILL.md");
        assert_eq!(list[0].alias_path.as_deref(), alias.to_str());
        let detail = catalog.detail("demo")?.unwrap();
        assert_eq!(detail.content, "shared");
        assert_eq!(Path::new(&detail.path), path);
        for name in ["alias", "linked-file", "escape", "hard-link", "denied"] {
            assert!(catalog.detail(name)?.is_none(), "{name}");
        }
        symlink(&denied, project.join("demo/linked-resource"))?;
        fs::hard_link(&denied, project.join("demo/hard-resource"))?;
        let target = root.join("isolated");
        crate::acp_skills::materialize(&target, &grants, &catalog.roots).unwrap();
        assert_eq!(fs::read_to_string(target.join("demo/SKILL.md"))?, "shared");
        assert_eq!(fs::read_dir(&target)?.count(), 1);
        assert_eq!(fs::read_dir(target.join("demo"))?.count(), 1);
        let redirected = root.join("redirected");
        fs::create_dir_all(redirected.join(".agents"))?;
        symlink(outside, redirected.join(".agents/skills"))?;
        let catalog = Catalog::new(Vec::new(), Some(&redirected), None)?;
        assert!(catalog.summaries(true)?.is_empty());
        assert!(catalog.detail("escape")?.is_none());
        fs::remove_dir_all(root)?;
        Ok(())
    }
}

/// Drafts never start a provider in a repository. List only local command names;
/// the live session remains authoritative for availability and descriptions.
pub fn workspace_commands(agent: &Agent, cwd: Option<&Path>) -> Vec<serde_json::Value> {
    let roots: &[&str] = match agent.runtime {
        RuntimeKind::Claude => &[".claude/commands"],
        RuntimeKind::Antigravity => &[".agents/workflows", ".agent/workflows"],
        _ => return vec![],
    };
    let Some(cwd) = cwd.and_then(|p| p.canonicalize().ok()) else { return vec![] };
    let mut names = std::collections::BTreeSet::new();
    for root in roots {
        let root = cwd.join(root);
        if root.canonicalize().ok().as_ref() != Some(&root) {
            continue;
        }
        let Ok(files) = fs::read_dir(root) else { continue };
        for file in files.flatten().take(512) {
            if !file.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let path = file.path();
            let Some(name) = path.file_stem().and_then(|s| s.to_str()) else { continue };
            if path.extension().is_some_and(|ext| ext == "md")
                && !name.is_empty() && name.chars().all(|c| c.is_alphanumeric() || "-_.".contains(c))
                && (!agent.skill_isolation || agent.skills.iter().any(|s| s == name)) {
                names.insert(name.to_owned());
            }
        }
    }
    names.into_iter().map(|name| serde_json::json!({"name": name, "description": ""})).collect()
}
