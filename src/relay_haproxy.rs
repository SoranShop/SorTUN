//! A single foreground HAProxy TCP relay to a local, authenticated SorTUN acceptor.
//! No distribution, system configuration, or management socket is involved.

use std::{fs::OpenOptions, io::Write, net::SocketAddr, path::Path};

use anyhow::{bail, Context, Result};
use tokio::process::Command;

fn config_text(frontend: SocketAddr, backend: SocketAddr) -> Result<String> {
    let scoped = |addr| matches!(addr, SocketAddr::V6(v6) if v6.scope_id() != 0);
    if frontend.port() == 0
        || frontend.ip().is_multicast()
        || matches!(frontend.ip(), std::net::IpAddr::V4(ip) if ip.is_broadcast())
        || scoped(frontend)
        || backend.port() == 0
        || !backend.ip().is_loopback()
        || scoped(backend)
        || frontend == backend
        || (frontend.ip().is_unspecified() && frontend.port() == backend.port())
    {
        bail!("invalid HAProxy relay endpoints");
    }
    // Only numeric SocketAddr values are interpolated. Keeping the idle and FIN
    // limits separate preserves ordinary TCP half-close while bounding stale sockets.
    Ok(format!(
        "global\n    maxconn 4096\n\n\
         defaults\n    mode tcp\n    timeout connect 3s\n    timeout client 1h\n    timeout server 1h\n    timeout tunnel 1h\n    timeout client-fin 30s\n    timeout server-fin 30s\n    retries 0\n\n\
         frontend sortun_relay\n    bind {frontend}\n    default_backend sortun_core\n\n\
         backend sortun_core\n    server local {backend}\n"
    ))
}

/// `directory` is private, newly created and retained for the child by the caller.
pub(super) fn command(
    frontend: SocketAddr,
    backend: SocketAddr,
    directory: &Path,
) -> Result<Command> {
    let contents = config_text(frontend, backend)?;
    let config = directory.join("haproxy.cfg");
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&config)
        .context("create private HAProxy relay config")?;
    file.write_all(contents.as_bytes())
        .context("write HAProxy relay config")?;
    let program =
        super::relay_bundle::program(super::external_relay::RelayEngine::HAProxy, directory)?;
    let mut cmd = Command::new(program);
    cmd.arg("-db")
        .arg("-dR")
        .arg("-f")
        .arg(config)
        .kill_on_drop(true);
    Ok(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_dedicated_loopback_backend_is_accepted() {
        let local = "127.0.0.1:21111".parse().unwrap();
        assert!(config_text(local, local).is_err());
        assert!(config_text("0.0.0.0:21111".parse().unwrap(), local).is_err());
        assert!(config_text("224.0.0.1:21112".parse().unwrap(), local).is_err());
        assert!(config_text("255.255.255.255:21112".parse().unwrap(), local).is_err());
        assert!(config_text("127.0.0.1:0".parse().unwrap(), local).is_err());
        assert!(config_text(local, "192.0.2.1:21112".parse().unwrap()).is_err());
        assert!(config_text(local, "[::1]:0".parse().unwrap()).is_err());
    }

    #[test]
    fn config_uses_the_requested_bind_and_a_single_tcp_backend() {
        let conf = config_text(
            "[::]:21112".parse().unwrap(),
            "[::1]:21111".parse().unwrap(),
        )
        .unwrap();
        assert!(conf.contains("bind [::]:21112"));
        assert!(conf.contains("server local [::1]:21111"));
        assert!(conf.contains("mode tcp"));
        assert!(conf.contains("timeout tunnel 1h"));
        assert!(!conf.contains("stats socket"));
        assert!(!conf.contains("send-proxy"));
    }
}
