//! An owned, supervised TCP forwarding engine shared by managed tunnels and Bench.
use std::{io, net::SocketAddr, process::Stdio, time::Duration};

use anyhow::{anyhow, bail, Result};
use serde::Deserialize;
use tokio::{
    net::{TcpListener, TcpStream},
    process::Child,
    task::JoinSet,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RelayEngine {
    #[serde(rename = "gost-v2")]
    GostV2,
    #[serde(rename = "gost-v3")]
    GostV3,
    #[serde(rename = "haproxy")]
    HAProxy,
}

impl RelayEngine {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "gost-v2" => Some(Self::GostV2),
            "gost-v3" => Some(Self::GostV3),
            "haproxy" => Some(Self::HAProxy),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::GostV2 => "gost-v2",
            Self::GostV3 => "gost-v3",
            Self::HAProxy => "haproxy",
        }
    }
}

/// Check the listening server before an edit can stop its existing tunnel.
pub async fn check_engine(engine: RelayEngine) -> Result<()> {
    let dir = tempfile::Builder::new()
        .prefix("sortun-relay-check-")
        .tempdir()?;
    match engine {
        RelayEngine::GostV2 | RelayEngine::GostV3 => {
            let front = SocketAddr::from(([127, 0, 0, 1], 11111));
            let back = SocketAddr::from(([127, 0, 0, 1], 11112));
            super::relay_gost::command(engine, front, back, dir.path()).await?;
        }
        RelayEngine::HAProxy => {
            let output = tokio::time::timeout(
                Duration::from_secs(2),
                tokio::process::Command::new(engine.as_str())
                    .current_dir(dir.path())
                    .stdin(Stdio::null())
                    .kill_on_drop(true)
                    .arg("-v")
                    .output(),
            )
            .await
            .map_err(|_| anyhow!("engine_start:haproxy"))?
            .map_err(|e| {
                if e.kind() == io::ErrorKind::NotFound {
                    anyhow!("engine_missing:haproxy")
                } else {
                    anyhow!("engine_start:haproxy: {e}")
                }
            })?;
            if !output.status.success() {
                bail!("engine_start:haproxy");
            }
        }
    }
    Ok(())
}

/// The core owns the public listener. The external process knows only two loopback
/// addresses, and only the authenticated SorTUN listener is reachable through it.
pub struct Relay {
    child: Child,
    _directory: tempfile::TempDir,
    front: TcpListener,
    local: SocketAddr,
    engine: RelayEngine,
}

impl Relay {
    pub async fn start(
        engine: RelayEngine,
        front: TcpListener,
        backend: SocketAddr,
    ) -> Result<Self> {
        if !backend.ip().is_loopback() || backend.port() == 0 {
            bail!("relay backend must be a loopback listener");
        }
        let name = engine.as_str();
        let reserved = TcpListener::bind("127.0.0.1:0").await?;
        let local = reserved.local_addr()?;
        let directory = tempfile::Builder::new().prefix("sortun-relay-").tempdir()?;
        let mut command = match engine {
            RelayEngine::GostV2 | RelayEngine::GostV3 => {
                super::relay_gost::command(engine, local, backend, directory.path()).await?
            }
            RelayEngine::HAProxy => {
                super::relay_haproxy::command(local, backend, directory.path())?
            }
        };
        drop(reserved);
        let mut child = command
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .current_dir(directory.path())
            .spawn()
            .map_err(|error| {
                if error.kind() == io::ErrorKind::NotFound {
                    anyhow!("engine_missing:{name}")
                } else {
                    anyhow!("engine_start:{name}: {error}")
                }
            })?;
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if child.try_wait()?.is_some() {
                    bail!("engine_start:{name}");
                }
                if TcpStream::connect(local).await.is_ok() {
                    // A bind race must not make us accept an unrelated listener as ready.
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    if child.try_wait()?.is_none() {
                        return Ok(());
                    }
                    bail!("engine_start:{name}");
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .map_err(|_| anyhow!("engine_start:{name}"))??;
        Ok(Self {
            child,
            _directory: directory,
            front,
            local,
            engine,
        })
    }

    /// Stops as soon as the engine fails; dropping the supervisor kills the engine
    /// and aborts its active sockets. No bypass to the backend is attempted.
    pub async fn run(mut self, max_pipes: usize) -> Result<()> {
        let mut pipes = JoinSet::new();
        loop {
            tokio::select! {
                status = self.child.wait() => {
                    bail!("engine_start:{}: external process exited ({})", self.engine.as_str(), status?);
                }
                incoming = self.front.accept() => {
                    let (mut client, _) = incoming?;
                    if pipes.len() >= max_pipes {
                        continue;
                    }
                    let local = self.local;
                    pipes.spawn(async move {
                        let mut upstream = TcpStream::connect(local).await?;
                        client.set_nodelay(true)?;
                        upstream.set_nodelay(true)?;
                        tokio::io::copy_bidirectional(&mut client, &mut upstream).await
                    });
                }
                _ = pipes.join_next(), if !pipes.is_empty() => {}
            }
        }
    }
}
