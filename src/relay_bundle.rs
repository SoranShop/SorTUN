//! Official builds carry the fixed engines inside the signed executables. They are
//! materialized only for a relay and kept in its private directory for its lifetime.
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use crate::external_relay::RelayEngine;

include!(concat!(env!("OUT_DIR"), "/relay_bundle.rs"));

pub(super) fn program(engine: RelayEngine, directory: &Path) -> Result<PathBuf> {
    let name = engine.as_str();
    let payload = match engine {
        RelayEngine::GostV2 => GOST_V2,
        RelayEngine::GostV3 => GOST_V3,
        RelayEngine::HAProxy => HAPROXY,
    };
    match payload {
        Some(bytes) => materialize(name, bytes, directory)
            .with_context(|| format!("engine_start:{name}: cannot stage bundled engine")),
        None => Ok(PathBuf::from(name)),
    }
}

fn materialize(name: &str, bytes: &[u8], directory: &Path) -> Result<PathBuf> {
    use std::{fs::OpenOptions, io::Write};
    let path = directory.join(name);
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o700);
    }
    options.open(&path)?.write_all(bytes)?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_engine_is_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let p = materialize("haproxy", b"first", dir.path()).unwrap();
        assert_eq!(p.parent(), Some(dir.path()));
        assert!(materialize("haproxy", b"second", dir.path()).is_err());
        assert_eq!(std::fs::read(&p).unwrap(), b"first");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(p).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
    }
}
