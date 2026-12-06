//! An isolated HAProxy TCP relay for one authenticated SorTUN benchmark.
//! It neither loads the system HAProxy configuration nor exposes an admin socket.

use std::{fs::OpenOptions, io::Write, net::SocketAddr, path::Path};

use anyhow::{bail, Context, Result};
use tokio::process::Command;

fn config_text(frontend: SocketAddr, backend: SocketAddr) -> Result<String> {
    if !frontend.ip().is_loopback()
        || frontend.port() == 0
        || !backend.ip().is_loopback()
        || backend.port() == 0
        || frontend == backend
    {
        bail!("invalid benchmark relay addresses");
    }
    // Only numeric SocketAddr values are interpolated: no user text, ACLs, or targets.
    // Avoid reusing a production listener and limit how much work one benchmark can do.
    Ok(format!(
        "global\n    maxconn 16\n    nbthread 1\n\n\
         defaults\n    mode tcp\n    timeout connect 3s\n    timeout client 6s\n    timeout server 6s\n    retries 0\n\n\
         frontend sortun_benchmark\n    bind {frontend}\n    default_backend local_benchmark\n\n\
         backend local_benchmark\n    server local {backend}\n"
    ))
}

/// `config` must be a new path in a private directory kept alive by the caller.
pub(crate) fn command(frontend: SocketAddr, backend: SocketAddr, config: &Path) -> Result<Command> {
    let contents = config_text(frontend, backend)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(config)
        .context("create benchmark HAProxy config")?;
    file.write_all(contents.as_bytes())
        .context("write benchmark HAProxy config")?;
    let mut cmd = Command::new("haproxy");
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
    fn rejects_nonlocal_backends_and_recursive_relay() {
        let local = "127.0.0.1:21111".parse().unwrap();
        assert!(config_text(local, local).is_err());
        assert!(config_text(local, "192.0.2.1:21112".parse().unwrap()).is_err());
        assert!(config_text("0.0.0.0:21112".parse().unwrap(), local).is_err());
    }

    #[test]
    fn config_is_isolated_and_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("relay.cfg");
        let external = "[::1]:21112".parse().unwrap();
        let internal = "127.0.0.1:21111".parse().unwrap();
        assert!(command(external, internal, &config).is_ok());
        let contents = std::fs::read_to_string(&config).unwrap();
        assert!(contents.contains("bind [::1]:21112"));
        assert!(contents.contains("server local 127.0.0.1:21111"));
        assert!(command(external, internal, &config).is_err());
    }

    #[tokio::test]
    #[ignore = "requires HAProxy in PATH"]
    async fn relay_delivers_bytes_to_loopback_backend() {
        use std::{process::Stdio, time::Duration};

        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::{TcpListener, TcpStream},
            time::{sleep, timeout},
        };

        let backend = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_addr = backend.local_addr().unwrap();
        let slot = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let frontend = slot.local_addr().unwrap();
        drop(slot);

        let dir = tempfile::tempdir().unwrap();
        let mut relay = command(frontend, backend_addr, &dir.path().join("relay.cfg"))
            .unwrap()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        timeout(Duration::from_secs(5), async {
            let mut client = loop {
                assert!(
                    relay.try_wait().unwrap().is_none(),
                    "HAProxy exited at startup"
                );
                if let Ok(stream) = TcpStream::connect(frontend).await {
                    break stream;
                }
                sleep(Duration::from_millis(25)).await;
            };
            let (mut server, _) = backend.accept().await.unwrap();
            client.write_all(b"query").await.unwrap();
            let mut query = [0; 5];
            server.read_exact(&mut query).await.unwrap();
            assert_eq!(&query, b"query");
            server.write_all(b"reply").await.unwrap();
            let mut reply = [0; 5];
            client.read_exact(&mut reply).await.unwrap();
            assert_eq!(&reply, b"reply");
        })
        .await
        .unwrap();
        relay.kill().await.unwrap();
    }
}
