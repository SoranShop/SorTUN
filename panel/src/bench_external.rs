//! Bench measures the same TCPMux relay supervisor as managed tunnels.
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use anyhow::{anyhow, Result};
use sortun::{
    config::TransportKind,
    external_relay::{Relay, RelayEngine},
};
use tokio::net::TcpListener;

pub(crate) const ENGINES: [&str; 3] = ["gost-v2", "gost-v3", "haproxy"];

pub(crate) fn is_engine(name: &str) -> bool {
    RelayEngine::from_name(name).is_some()
}

pub(crate) async fn listen(
    engine: &str,
    token: &str,
    profile: &str,
    port: u16,
    ip: Option<IpAddr>,
    wait: Duration,
    slot: super::bench::Slot,
) -> Result<(SocketAddr, bool)> {
    let engine = RelayEngine::from_name(engine).ok_or_else(|| anyhow!("bad_input"))?;
    let backend =
        sortun::bench::listen("127.0.0.1:0", token, TransportKind::Tcpmux, profile, None).await?;
    let public = ip.unwrap_or_else(|| Ipv4Addr::UNSPECIFIED.into());
    let front = match TcpListener::bind(SocketAddr::new(public, port)).await {
        Ok(front) => front,
        Err(_) if port != 0 => TcpListener::bind(SocketAddr::new(public, 0)).await?,
        Err(e) => return Err(e.into()),
    };
    let addr = front.local_addr()?;
    let relay = Relay::start(engine, front, backend.local_addr()?).await?;
    tokio::spawn(async move {
        let _slot = slot;
        tokio::select! {
            _ = sortun::bench::answer(backend, wait) => {}
            _ = relay.run(8) => {}
        }
    });
    Ok((addr, ip.is_some()))
}
