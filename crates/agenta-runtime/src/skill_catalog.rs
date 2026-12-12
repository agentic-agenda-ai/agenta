use agenta_protocol::RuntimeKind;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

#[derive(Serialize)]
pub struct InstalledSkill {
    pub name: String,
    description: Option<String>,
}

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

pub(crate) fn roots(runtime: Option<RuntimeKind>, source_codex: &Path) -> Vec<PathBuf> {
    let home = dirs::home_dir();
    let shared = home.iter().map(|home| home.join(".agents/skills"));
    let codex = source_codex.join("skills");
    let dsh = dsh_roots(home.as_deref());
    let gemini = gemini_roots(home.as_deref());
    let mut roots = match runtime {
        Some(RuntimeKind::Dsh) => dsh.clone(),
        Some(RuntimeKind::Antigravity) => gemini.clone(),
        _ => vec![codex.clone()],
    };
    for root in shared.chain([codex]).chain(dsh).chain(gemini) {
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    roots
}

pub fn list(runtime: Option<RuntimeKind>, source_codex: &Path) -> io::Result<Vec<InstalledSkill>> {
    scan(&roots(runtime, source_codex))
}

pub fn for_conversation(
    agent: &agenta_protocol::Agent,
    source_codex: &Path,
    workspace: Option<&Path>,
) -> io::Result<Vec<InstalledSkill>> {
    let paths = conversation_roots(
        agent.runtime,
        agent.skill_isolation,
        source_codex,
        workspace,
    );
    let mut results = scan(&paths)?;
    if agent.skill_isolation {
        results.retain(|skill| agent.skills.contains(&skill.name));
    }
    Ok(results)
}

fn conversation_roots(
    runtime: RuntimeKind,
    isolated: bool,
    source_codex: &Path,
    workspace: Option<&Path>,
) -> Vec<PathBuf> {
    let mut paths = workspace.map_or_else(Vec::new, |root| vec![root.join(".agents/skills")]);
    if runtime == RuntimeKind::Codex && !isolated {
        // prepare_codex_home links skills from other runtimes only for explicit grants.
        paths.push(source_codex.join("skills"));
        if let Some(home) = dirs::home_dir() {
            paths.push(home.join(".agents/skills"));
        }
    } else {
        paths.extend(roots(Some(runtime), source_codex));
    }
    paths
}

fn scan(roots: &[PathBuf]) -> io::Result<Vec<InstalledSkill>> {
    let mut installed = BTreeMap::new();
    for root in roots {
        let entries = match fs::read_dir(root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        for entry in entries {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if name.is_empty() || name.starts_with('.') || name.contains(['/', '\\']) {
                continue;
            }
            let skill = entry.path().join("SKILL.md");
            if skill.is_file() {
                installed
                    .entry(name.clone())
                    .or_insert_with(|| InstalledSkill {
                        name,
                        description: description(&skill),
                    });
            }
        }
    }
    Ok(installed.into_values().collect())
}

fn description(path: &Path) -> Option<String> {
    let mut prefix = Vec::new();
    File::open(path)
        .ok()?
        .take(32 * 1024)
        .read_to_end(&mut prefix)
        .ok()?;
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

    #[test]
    fn codex_conversation_only_includes_other_runtimes_for_explicit_grants() {
        let account = Path::new("/fixture/account");
        let project = Path::new("/fixture/project");
        let paths = conversation_roots(RuntimeKind::Codex, false, account, Some(project));
        assert_eq!(paths[0], project.join(".agents/skills"));
        assert_eq!(paths[1], account.join("skills"));
        assert!(paths[2..]
            .iter()
            .all(|path| path.ends_with(".agents/skills")));

        let granted = conversation_roots(RuntimeKind::Codex, true, account, None);
        assert_eq!(granted, roots(Some(RuntimeKind::Codex), account));
    }

    #[test]
    fn installed_catalog_deduplicates_roots_and_reads_frontmatter() -> io::Result<()> {
        let root =
            std::env::temp_dir().join(format!("agenta-skill-catalog-{}", uuid::Uuid::new_v4()));
        let first = root.join("first");
        let second = root.join("second");
        for folder in [
            first.join("aa"),
            second.join("aa"),
            second.join("bb"),
            second.join("empty"),
        ] {
            fs::create_dir_all(folder)?;
        }
        fs::write(
            first.join("aa/SKILL.md"),
            "---\ndescription: >\n  Multi-line\n  description\n---\nBody",
        )?;
        fs::write(
            second.join("aa/SKILL.md"),
            "---\ndescription: alternate\n---",
        )?;
        fs::write(second.join("bb/SKILL.md"), "description: plain body")?;
        let result = scan(&[first, second])?;
        assert_eq!(
            result
                .iter()
                .map(|entry| (entry.name.as_str(), entry.description.as_deref()))
                .collect::<Vec<_>>(),
            [("aa", Some("Multi-line description")), ("bb", None)]
        );
        fs::remove_dir_all(root)?;
        Ok(())
    }
}
