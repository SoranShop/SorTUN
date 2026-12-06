//! Benchmark the actual v2/v3 TCP forwarding executable, not the native GOST wire protocol.
use std::{io, net::SocketAddr, path::Path, process::Stdio, time::Duration};

use anyhow::{anyhow, bail, Result};
use tokio::process::Command;

fn major(engine: &str) -> Result<&'static str> {
    match engine {
        "gost-v2" => Ok("2"),
        "gost-v3" => Ok("3"),
        _ => bail!("bad_input"),
    }
}

fn reports_version(text: &str, version: &str) -> bool {
    let mut parts = text.split_whitespace();
    parts.next().is_some_and(|p| p.eq_ignore_ascii_case("gost"))
        && parts.next().is_some_and(|p| {
            p.trim_start_matches('v')
                .split_once('.')
                .is_some_and(|(v, _)| v == version)
        })
}

pub(crate) async fn verify(engine: &str, directory: &Path) -> Result<()> {
    let version = major(engine)?;
    let result = tokio::time::timeout(
        Duration::from_secs(2),
        Command::new(engine)
            .current_dir(directory)
            .arg("-V")
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .output(),
    )
    .await
    .map_err(|_| anyhow!("engine_start:{engine}"))?
    .map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            anyhow!("engine_missing:{engine}")
        } else {
            anyhow!("engine_start:{engine}")
        }
    })?;
    if !result.status.success()
        || ![result.stdout, result.stderr]
            .iter()
            .any(|out| reports_version(&String::from_utf8_lossy(out), version))
    {
        bail!("engine_version:{engine}");
    }
    Ok(())
}

pub(crate) fn command(engine: &str, frontend: SocketAddr, backend: SocketAddr) -> Result<Command> {
    major(engine)?;
    if !frontend.ip().is_loopback()
        || !backend.ip().is_loopback()
        || frontend.port() == 0
        || backend.port() == 0
        || frontend == backend
    {
        bail!("invalid benchmark relay addresses");
    }
    let mut cmd = Command::new(engine);
    cmd.arg("-L").arg(format!("tcp://{frontend}/{backend}"));
    Ok(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_installed_major_versions() {
        assert!(reports_version("gost 2.12.0 (go1.22.8 linux/amd64)", "2"));
        assert!(!reports_version("gost 2.12.0 (go1.22.8 linux/amd64)", "3"));
        assert!(reports_version("gost 3.3.3 (go1.27.3 linux/amd64)", "3"));
        assert!(!reports_version("gost 30.1.0", "3"));
        assert!(!reports_version("other 3.1.0", "3"));
    }
}
