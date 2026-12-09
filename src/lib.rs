//! SorTUN: a high-performance, resource-efficient tunnel core.

pub mod allocator;
pub mod backup;
pub mod bench;
pub mod config;
pub mod control;
pub mod crypto;
pub mod link;
pub mod mux;
pub mod probe;
pub mod proto;
pub mod proxy_header;
pub mod session;
pub mod transport;

mod auto;
pub use auto::ordered_kinds as auto_transport_order;
mod channel;
mod entry;
mod exit;
pub mod external_relay;
mod failover;
mod limit;
mod relay;
mod relay_bundle;
mod relay_gost;
mod relay_haproxy;
pub mod speedtest;
pub mod stats;
mod udp;
pub mod wire;

use config::{Config, Role};

/// Runs one side of the tunnel until a fatal error occurs.
pub async fn run(config: Config) -> anyhow::Result<()> {
    if let Some(engine) = config.tunnel.relay.filter(|_| config.is_acceptor()) {
        let address = config
            .tunnel
            .listen
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("external relay has no listen address"))?;
        let front = tokio::net::TcpListener::bind(address).await?;
        let settings = transport::Settings::new(&config.tunnel, config.kcp());
        let listener =
            transport::Listener::bind(&settings, "127.0.0.1:0", &config.tuning()).await?;
        let relay = external_relay::Relay::start(engine, front, listener.local_addr()?).await?;
        tracing::info!(
            engine = engine.as_str(),
            address,
            "managed TCP relay is listening"
        );
        tokio::select! {
            result = relay.run(1024) => result,
            result = run_side(config, Some(listener)) => result,
        }
    } else {
        run_side(config, None).await
    }
}

async fn run_side(config: Config, listener: Option<transport::Listener>) -> anyhow::Result<()> {
    match config.role {
        Role::Entry => entry::run(config, listener).await,
        Role::Exit => exit::run(config, listener).await,
    }
}
