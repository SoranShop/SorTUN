//! An on-demand comparison of authenticated paths on a direct multiplexed entry.
use std::time::Duration;

use anyhow::{bail, Result};
use bytes::Bytes;
use serde::Serialize;
use tokio::time::{sleep, timeout, Instant};

use crate::channel;
use crate::config::{Config, Encryption, Mode, Role, TransportKind};
use crate::crypto::Crypto;
use crate::mux::{MuxSession, SessionConfig, Side};
use crate::proto::{Open, STATUS_OK};
#[cfg(feature = "quic")]
use crate::session::quic::QuicSession;
use crate::session::Session;
#[cfg(feature = "quic")]
use crate::transport::quic::{QuicDialer, QuicSettings};
use crate::transport::{Dialer, Settings};

const MAX_PATHS: usize = 8;
const MAX_SAMPLES: u8 = 10;
const CONNECT_LIMIT: Duration = Duration::from_secs(3);
const SAMPLE_LIMIT: Duration = Duration::from_millis(750);
const SAMPLE_GAP: Duration = Duration::from_millis(100);

#[derive(Debug, Serialize)]
pub struct PathReport {
    pub transport: &'static str,
    pub paths: Vec<PathReading>,
    /// A recommendation only. This command never changes the configuration.
    pub recommended: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct PathReading {
    pub address: String,
    pub primary: bool,
    pub connected: bool,
    pub handshake_ms: Option<f64>,
    pub probes: u8,
    pub replies: u8,
    pub median_rtt_ms: Option<f64>,
    /// Mean absolute difference between consecutive successful probe times.
    pub jitter_ms: Option<f64>,
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1_000.0
}

fn summarize(reading: &mut PathReading, samples: &[Option<f64>]) {
    let mut replies: Vec<f64> = samples.iter().copied().flatten().collect();
    reading.replies = replies.len() as u8;
    replies.sort_by(f64::total_cmp);
    if !replies.is_empty() {
        let middle = replies.len() / 2;
        reading.median_rtt_ms = Some(if replies.len() % 2 == 0 {
            (replies[middle - 1] + replies[middle]) / 2.0
        } else {
            replies[middle]
        });
    }
    let (sum, n) = samples.windows(2).fold((0.0, 0), |(sum, n), pair| {
        if let [Some(a), Some(b)] = pair {
            (sum + (a - b).abs(), n + 1)
        } else {
            (sum, n)
        }
    });
    reading.jitter_ms = (n > 0).then(|| sum / f64::from(n));
}

fn recommend(paths: &[PathReading]) -> Option<String> {
    paths
        .iter()
        .filter(|r| r.replies > 0)
        .min_by(|a, b| {
            (a.probes - a.replies)
                .cmp(&(b.probes - b.replies))
                .then_with(|| {
                    a.median_rtt_ms
                        .unwrap_or(f64::INFINITY)
                        .total_cmp(&b.median_rtt_ms.unwrap_or(f64::INFINITY))
                })
                .then_with(|| {
                    a.jitter_ms
                        .unwrap_or(f64::INFINITY)
                        .total_cmp(&b.jitter_ms.unwrap_or(f64::INFINITY))
                })
                .then_with(|| b.primary.cmp(&a.primary))
        })
        .map(|r| r.address.clone())
}

fn plan(config: &Config, samples: u8) -> Result<Vec<&str>> {
    if config.role != Role::Entry || config.mode != Mode::Direct {
        bail!("pathcheck requires a direct entry configuration");
    }
    let kind = config.tunnel.transport;
    if !matches!(
        kind,
        TransportKind::Tcpmux
            | TransportKind::Ws
            | TransportKind::Wss
            | TransportKind::Kcp
            | TransportKind::Quic
    ) || !config.mux().enabled
    {
        bail!("pathcheck requires TCPMux, WS/WSS/KCP with mux enabled, or QUIC");
    }
    if kind == TransportKind::Quic && !cfg!(feature = "quic") {
        bail!("pathcheck: QUIC is not compiled into this binary");
    }
    if kind == TransportKind::Kcp && !cfg!(feature = "kcp") {
        bail!("pathcheck: KCP is not compiled into this binary");
    }
    if config.tunnel.encryption == Encryption::None {
        bail!("pathcheck requires encryption");
    }
    if !(1..=MAX_SAMPLES).contains(&samples) {
        bail!("samples must be between 1 and {MAX_SAMPLES}");
    }
    let Some(remote) = config.tunnel.remote.as_deref() else {
        bail!("pathcheck needs a configured primary address");
    };
    let mut paths = vec![remote];
    for backup in &config.tunnel.fallback {
        let backup = backup.as_str();
        if !paths.contains(&backup) {
            paths.push(backup);
        }
    }
    if paths.len() < 2 || paths.len() > MAX_PATHS {
        bail!("pathcheck needs 2 to {MAX_PATHS} distinct configured path addresses");
    }
    Ok(paths)
}

struct PathSession {
    session: Session,
    // Keep the QUIC endpoint alive for the lifetime of the test streams.
    #[cfg(feature = "quic")]
    _quic: Option<QuicDialer>,
}

async fn connect(config: &Config, address: &str, crypto: &Crypto) -> std::io::Result<PathSession> {
    let mux = config.mux();
    let tuning = config.tuning();
    let sessions = SessionConfig::new(&mux);
    #[cfg(feature = "quic")]
    if config.tunnel.transport == TransportKind::Quic {
        let options = config.tunnel.quic.clone().unwrap_or_default();
        let quic = QuicSettings::new(crypto.psk(), &options, &mux, &tuning)?;
        let dialer = QuicDialer::new(address, options.sni.as_deref(), &quic)?;
        let connection = dialer.connect().await?;
        return Ok(PathSession {
            session: Session::Quic(QuicSession::new(connection, &sessions, SAMPLE_LIMIT)),
            _quic: Some(dialer),
        });
    }
    let settings = Settings::new(&config.tunnel, config.kcp());
    let dialer = Dialer::new(&settings, address, &tuning)?;
    let link = channel::connect(&dialer, crypto, &[]).await?;
    Ok(PathSession {
        session: Session::Kmux(MuxSession::over(link, Side::Client, sessions)),
        #[cfg(feature = "quic")]
        _quic: None,
    })
}

/// Open a temporary authenticated session to each configured address in order. Never
/// use the running tunnel's session pool or change which route it selects.
pub async fn check(config: &Config, samples: u8) -> Result<PathReport> {
    let addresses = plan(config, samples)?;
    let crypto = Crypto::new(&config.tunnel.token, config.tunnel.encryption).with_mux(true);
    let mut frame = Vec::new();
    Open::probe("").encode(&mut frame);
    let probe = Bytes::from(frame);
    let mut paths = Vec::new();
    for (i, address) in addresses.into_iter().enumerate() {
        let mut reading = PathReading {
            address: address.to_owned(),
            primary: i == 0,
            connected: false,
            handshake_ms: None,
            probes: samples,
            replies: 0,
            median_rtt_ms: None,
            jitter_ms: None,
        };
        let started = Instant::now();
        if let Ok(Ok(connection)) = timeout(CONNECT_LIMIT, connect(config, address, &crypto)).await
        {
            reading.connected = true;
            reading.handshake_ms = Some(ms(started.elapsed()));
            let session = &connection.session;
            let mut timings = Vec::new();
            for index in 0..samples {
                if index > 0 {
                    sleep(SAMPLE_GAP).await;
                }
                let started = Instant::now();
                let result = timeout(SAMPLE_LIMIT, async {
                    let stream = session.open(probe.clone())?;
                    let reply = stream.recv().await?;
                    let valid = matches!(reply.as_deref(), Some([STATUS_OK]));
                    let elapsed = started.elapsed();
                    let _ = stream.finish();
                    Ok::<_, std::io::Error>(valid.then(|| ms(elapsed)))
                })
                .await;
                timings.push(result.ok().and_then(Result::ok).flatten());
            }
            session.close();
            summarize(&mut reading, &timings);
        }
        paths.push(reading);
    }
    let recommended = recommend(&paths);
    Ok(PathReport {
        transport: config.tunnel.transport.name(),
        paths,
        recommended,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::net::TcpListener;

    #[test]
    fn ranking_prefers_replies_over_latency() {
        let reading = |address: &str, primary: bool, replies: u8, median_rtt_ms: f64| PathReading {
            address: address.into(),
            primary,
            connected: true,
            handshake_ms: None,
            probes: 5,
            replies,
            median_rtt_ms: Some(median_rtt_ms),
            jitter_ms: None,
        };
        let paths = [
            reading("primary", true, 4, 10.0),
            reading("backup", false, 5, 25.0),
        ];
        assert_eq!(recommend(&paths).as_deref(), Some("backup"));
        let tied = [
            reading("backup", false, 5, 25.0),
            reading("primary", true, 5, 25.0),
        ];
        assert_eq!(recommend(&tied).as_deref(), Some("primary"));
    }

    #[tokio::test]
    async fn comparison_uses_the_configured_backup_when_primary_does_not_answer() {
        let primary = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let unavailable = primary.local_addr().unwrap();
        let token = "pathcheck-test-token-123456";
        let exit = Config::parse(&format!(
            r#"
role = "exit"
mode = "direct"
[tunnel]
transport = "tcpmux"
listen = "127.0.0.1:0"
token = "{token}"
"#
        ))
        .unwrap();
        let settings = Settings::new(&exit.tunnel, exit.kcp());
        let backup = crate::transport::Listener::bind(&settings, "127.0.0.1:0", &exit.tuning())
            .await
            .unwrap();
        let address = backup.local_addr().unwrap();
        let entry = Config::parse(&format!(
            r#"
role = "entry"
mode = "direct"
[tunnel]
transport = "tcpmux"
remote = "{unavailable}"
fallback = ["{address}"]
token = "{token}"
[[forward]]
listen = "127.0.0.1:0"
target = "127.0.0.1:9"
"#
        ))
        .unwrap();

        // The primary accepts TCP but never performs the tunnel handshake.
        let primary = tokio::spawn(async move {
            let (_stream, _) = primary.accept().await.unwrap();
            std::future::pending::<()>().await;
        });
        let server = tokio::spawn(async move {
            let (stream, _) = backup.accept().await.unwrap();
            let crypto = Crypto::new(&exit.tunnel.token, exit.tunnel.encryption).with_mux(true);
            let accepted = channel::accept(stream, &crypto, &Default::default(), CONNECT_LIMIT)
                .await
                .unwrap();
            let mux = MuxSession::over(accepted, Side::Server, SessionConfig::new(&exit.mux()));
            crate::exit::serve_for_test(&exit, Arc::new(crate::session::Session::Kmux(mux)));
        });

        let result = check(&entry, 3).await.unwrap();
        primary.abort();
        server.await.unwrap();
        assert_eq!(result.paths.len(), 2);
        assert!(!result.paths[0].connected);
        assert_eq!(result.paths[1].replies, 3);
        assert_eq!(
            result.recommended.as_deref(),
            Some(address.to_string().as_str())
        );
    }
}
