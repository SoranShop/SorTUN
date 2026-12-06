//! Short-lived, opt-in measurement through a locally installed TCP forwarding engine.
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use sortun::config::TransportKind;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;

pub(crate) const ENGINES: [&str; 3] = ["gost-v2", "gost-v3", "haproxy"];

pub(crate) fn is_engine(name: &str) -> bool {
    ENGINES.contains(&name)
}

/// Each real engine forwards only an authenticated benchmark to the ephemeral loopback
/// backend. The agent owns the public socket; the engine's own socket is never public.
pub(crate) async fn listen(
    engine: &str,
    token: &str,
    profile: &str,
    port: u16,
    ip: Option<IpAddr>,
    wait: Duration,
    slot: super::bench::Slot,
) -> Result<(SocketAddr, bool)> {
    let backend =
        sortun::bench::listen("127.0.0.1:0", token, TransportKind::Tcpmux, profile, None).await?;
    let public = match ip {
        Some(ip) => ip,
        None => Ipv4Addr::UNSPECIFIED.into(),
    };
    let front = match TcpListener::bind(SocketAddr::new(public, port)).await {
        Ok(front) => front,
        Err(_) if port != 0 => TcpListener::bind(SocketAddr::new(public, 0)).await?,
        Err(e) => return Err(e.into()),
    };
    let addr = front.local_addr()?;
    // Only the engine can own its listen socket. Reserve an unused ephemeral address just
    // long enough to get its port; a bind race fails closed (the child must remain alive).
    let reserved = TcpListener::bind("127.0.0.1:0").await?;
    let relay = reserved.local_addr()?;
    let dir = tempfile::Builder::new().prefix("sortun-bench-").tempdir()?;
    let target = backend.local_addr()?;
    let mut cmd = match engine {
        "gost-v2" | "gost-v3" => {
            super::bench_gost::verify(engine, dir.path()).await?;
            super::bench_gost::command(engine, relay, target)?
        }
        "haproxy" => super::bench_haproxy::command(relay, target, &dir.path().join("haproxy.cfg"))?,
        _ => bail!("bad_input"),
    };
    drop(reserved);
    let mut child = cmd
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .current_dir(dir.path())
        .spawn()
        .map_err(|e| match e.kind() {
            io::ErrorKind::NotFound => anyhow::anyhow!("engine_missing:{engine}"),
            _ => anyhow::anyhow!(e).context("could not launch benchmark engine"),
        })?;
    let ready = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if child.try_wait()?.is_some() {
                bail!("engine_start:{engine}");
            }
            if TcpStream::connect(relay).await.is_ok() {
                // In particular, do not treat an occupied port as a ready child.
                tokio::time::sleep(Duration::from_millis(40)).await;
                if child.try_wait()?.is_none() {
                    return Ok(());
                }
                bail!("engine_start:{engine}");
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .with_context(|| format!("engine_start:{engine}"))?;
    ready?;

    tokio::spawn(async move {
        let _dir = dir;
        let _slot = slot;
        let mut pipes = JoinSet::new();
        let answer = sortun::bench::answer(backend, wait);
        tokio::pin!(answer);
        loop {
            tokio::select! {
                _ = &mut answer => break,
                _ = child.wait() => break,
                incoming = front.accept() => match incoming {
                    Ok((mut incoming, _)) if pipes.len() < 8 => {
                        pipes.spawn(async move {
                            let mut upstream = TcpStream::connect(relay).await?;
                            incoming.set_nodelay(true)?;
                            upstream.set_nodelay(true)?;
                            tokio::io::copy_bidirectional(&mut incoming, &mut upstream).await
                        });
                    }
                    Ok(_) => {}
                    Err(_) => break,
                },
                _ = pipes.join_next(), if !pipes.is_empty() => {}
            }
        }
        pipes.abort_all();
        let _ = child.kill().await;
    });
    Ok((addr, ip.is_some()))
}
