use anyhow::{bail, Result};
use serde::{de::DeserializeOwned, Serialize};
use std::{
    fs,
    io::{ErrorKind, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::Path,
};
use uuid::Uuid;

fn private_directory(directory: &Path) -> Result<bool> {
    match fs::symlink_metadata(directory) {
        Ok(metadata) if metadata.is_dir() && metadata.permissions().mode() & 0o077 == 0 => Ok(true),
        Ok(_) => bail!("协作空间凭证目录权限无效"),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub(crate) fn load<T: DeserializeOwned + Default>(directory: &Path) -> Result<T> {
    if !private_directory(directory)? {
        return Ok(T::default());
    }
    let file = directory.join("connections.json");
    match fs::symlink_metadata(&file) {
        Ok(metadata) if metadata.is_file() && metadata.permissions().mode() & 0o077 == 0 => {}
        Ok(_) => bail!("协作空间凭证文件权限无效"),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(T::default()),
        Err(error) => return Err(error.into()),
    }
    serde_json::from_slice(&fs::read(file)?)
        .map_err(|_| anyhow::anyhow!("协作空间连接记录无法读取"))
}

pub(crate) fn save<T: Serialize + ?Sized>(directory: &Path, connections: &T) -> Result<()> {
    if !private_directory(directory)? {
        fs::DirBuilder::new().mode(0o700).create(directory)?;
    }
    let temporary = directory.join(format!("connections-{}.tmp", Uuid::new_v4()));
    let persist = || -> Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(&serde_json::to_vec(connections)?)?;
        file.sync_all()?;
        fs::rename(&temporary, directory.join("connections.json"))?;
        fs::File::open(directory)?.sync_all()?;
        Ok(())
    };
    let result = persist();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}
