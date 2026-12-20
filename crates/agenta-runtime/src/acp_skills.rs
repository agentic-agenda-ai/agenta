use crate::skill_catalog::Catalog;
use anyhow::{Context, Result};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

pub(crate) fn materialize(target: &Path, grants: &[String], sources: &[PathBuf]) -> Result<()> {
    fs::create_dir(target)?;
    let catalog = Catalog::installed(sources)?;
    for name in grants {
        let Some((source, mut skill)) = catalog.granted_file(name) else {
            tracing::debug!(skill = name, "granted skill unavailable");
            continue;
        };
        let destination = target.join(name);
        if destination.exists() {
            continue;
        }
        fs::create_dir(&destination)?;
        io::copy(
            &mut skill,
            &mut fs::File::create_new(destination.join("SKILL.md"))?,
        )?;
        // An authorized directory is not a grant to read linked resources.
        for entry in WalkDir::new(&source).min_depth(1).follow_root_links(false) {
            let entry = entry.with_context(|| format!("read skill {}", source.display()))?;
            let relative = entry.path().strip_prefix(&source)?;
            if relative == Path::new("SKILL.md") || entry.file_type().is_symlink() {
                continue;
            }
            let output = destination.join(relative);
            if entry.file_type().is_dir() {
                fs::create_dir(&output)?;
            } else if entry.file_type().is_file() {
                let mut input = fs::File::open(entry.path())?;
                let meta = input.metadata()?;
                if !meta.is_file() || entry.path().canonicalize()? != entry.path() {
                    continue;
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    use walkdir::DirEntryExt;
                    if meta.nlink() != 1 || meta.ino() != entry.ino() {
                        continue;
                    }
                }
                let mut file = fs::File::create_new(&output)?;
                io::copy(&mut input, &mut file)?;
                file.set_permissions(meta.permissions())?;
            }
        }
    }
    Ok(())
}
