//! An on-demand check of an already configured direct tunnel fallback.
//! It uses a separate authenticated connection, never the active connection pool.
use std::collections::BTreeSet;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::net::lookup_host;
use tokio::time::timeout;

use crate::auto::Dial;
use crate::config::{Config, Mode, Role, TransportKind};
use crate::crypto::Crypto;
use crate::mux::{MuxSession, SessionConfig, Side};
use crate::proto::{Open, STATUS_DIAL_FAILED, STATUS_OK};
use crate::transport::Settings;

const RESOLVE: Duration = Duration::from_secs(2);
const HANDSHAKE: Duration = Duration::from_secs(3);
const PROBE: Duration = Duration::from_secs(4);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Ready,
    Unsupported,
    Changed,
    ResolveFailed,
    SharedIp,
    AmbiguousIp,
    CannotConnect,
    TargetUnreachable,
    NoProbeReply,
    Busy,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Report {
    pub outcome: Outcome,
    pub endpoint: Option<SocketAddr>,
    pub elapsed_ms: Option<u64>,
}

impl Report {
    pub fn new(outcome: Outcome) -> Self {
        Self {
            outcome,
            endpoint: None,
            elapsed_ms: None,
        }
    }
}

fn host_ip(addr: SocketAddr) -> IpAddr {
    match addr.ip() {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        ip => ip,
    }
}

fn distinct(
    primary: &BTreeSet<SocketAddr>,
    other: &BTreeSet<SocketAddr>,
) -> Result<SocketAddr, Outcome> {
    if primary.is_empty() || other.is_empty() {
        return Err(Outcome::ResolveFailed);
    }
    if primary
        .iter()
        .any(|a| other.iter().any(|b| host_ip(*a) == host_ip(*b)))
    {
        return Err(Outcome::SharedIp);
    }
    if other.len() != 1 {
        return Err(Outcome::AmbiguousIp);
    }
    Ok(*other.first().expect("checked nonempty"))
}

async fn resolve(addr: String) -> Option<BTreeSet<SocketAddr>> {
    let result: Vec<_> = lookup_host(addr).await.ok()?.take(33).collect();
    (result.len() <= 32).then(|| result.into_iter().collect())
}

/// Check one saved fallback and one existing TCP forward. Comparing expected strings
/// rejects a request made from an outdated view of the tunnel. No arbitrary target is dialed.
pub async fn check(config: &Config, expected: &str, target: &str) -> Report {
    check_with_resolver(config, expected, target, resolve).await
}

/// A resolver scoped to this diagnostic. It receives only the two saved
/// tunnel endpoints. Returned numeric addresses are validated and pinned for
/// the entire check; a lookup failure never falls back through another resolver.
pub async fn check_with_resolver<R, F>(
    config: &Config,
    expected: &str,
    target: &str,
    resolver: R,
) -> Report
where
    R: Fn(String) -> F,
    F: Future<Output = Option<BTreeSet<SocketAddr>>>,
{
    let kind = config.tunnel.transport;
    if config.role != Role::Entry
        || config.mode != Mode::Direct
        || !config.mux().enabled
        || !matches!(kind, TransportKind::Tcpmux | TransportKind::Auto)
        || config.tunnel.relay.is_some()
    {
        return Report::new(Outcome::Unsupported);
    }
    let Some(primary) = config.tunnel.remote.as_deref() else {
        return Report::new(Outcome::Unavailable);
    };
    if !config.tunnel.fallback.iter().any(|a| a == expected)
        || !config
            .forward
            .iter()
            .any(|f| f.protocol.has_tcp() && f.target == target)
    {
        return Report::new(Outcome::Changed);
    }
    let Ok((Some(primary), Some(other))) = timeout(RESOLVE, async {
        tokio::join!(resolver(primary.to_owned()), resolver(expected.to_owned()))
    })
    .await
    else {
        return Report::new(Outcome::ResolveFailed);
    };
    if primary.len() > 32 || other.len() > 32 {
        return Report::new(Outcome::ResolveFailed);
    }
    let endpoint = match distinct(&primary, &other) {
        Ok(addr) => addr,
        Err(outcome) => return Report::new(outcome),
    };
    let tuning = config.tuning();
    let mut settings = Settings::new(&config.tunnel, config.kcp());
    // Start with the shared TCPMux listener in Auto. Do not equate this evidence with
    // proof that the other Auto transports, host routing, or the same DNS later will work.
    settings.kind = TransportKind::Tcpmux;
    let crypto = Crypto::new(&config.tunnel.token, config.tunnel.encryption).with_mux(true);
    let at = endpoint.to_string();
    let start = Instant::now();
    let result = async {
        let dial = Dial::one(&settings, &at, &tuning).map_err(|_| Outcome::CannotConnect)?;
        let (link, _) = dial
            .connect(&crypto, HANDSHAKE)
            .await
            .map_err(|_| Outcome::CannotConnect)?;
        let mux = MuxSession::over(link, Side::Client, SessionConfig::new(&config.mux()));
        let read = async {
            let mut syn = Vec::new();
            Open::probe(target).encode(&mut syn);
            let stream = mux.open(syn.into()).map_err(|_| Outcome::NoProbeReply)?;
            let answer = stream.recv().await.map_err(|_| Outcome::NoProbeReply)?;
            let _ = stream.finish();
            match answer.as_deref() {
                Some([STATUS_OK]) => Ok(()),
                Some([STATUS_DIAL_FAILED]) => Err(Outcome::TargetUnreachable),
                _ => Err(Outcome::NoProbeReply),
            }
        };
        let outcome = timeout(PROBE, read)
            .await
            .unwrap_or(Err(Outcome::NoProbeReply));
        mux.close();
        outcome
    }
    .await;
    Report {
        outcome: result.err().unwrap_or(Outcome::Ready),
        endpoint: Some(endpoint),
        elapsed_ms: Some(start.elapsed().as_millis() as u64),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "linux")]
    use tokio::net::TcpListener;

    fn addrs(list: &[&str]) -> BTreeSet<SocketAddr> {
        list.iter().map(|a| a.parse().unwrap()).collect()
    }

    #[test]
    fn same_address_with_another_port_or_mapped_ipv6_is_not_independent() {
        let primary = addrs(&["192.0.2.1:3080", "[2001:db8::f]:3080"]);
        assert_eq!(
            distinct(&primary, &addrs(&["192.0.2.1:9999"])),
            Err(Outcome::SharedIp)
        );
        assert_eq!(
            distinct(&primary, &addrs(&["[::ffff:192.0.2.1]:9999"])),
            Err(Outcome::SharedIp)
        );
        assert_eq!(
            distinct(&primary, &addrs(&["192.0.2.2:3080", "[2001:db8::f]:3080"])),
            Err(Outcome::SharedIp)
        );
        assert_eq!(
            distinct(&primary, &addrs(&["192.0.2.2:3080", "192.0.2.3:3080"])),
            Err(Outcome::AmbiguousIp)
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn direct_probe_uses_the_standby_and_requires_the_real_tcp_target() {
        let pin = TcpListener::bind("127.0.0.2:0").await.unwrap();
        let fallback = pin.local_addr().unwrap().to_string();
        drop(pin);
        let primary = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let primary_addr = primary.local_addr().unwrap();
        let service = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = service.local_addr().unwrap().to_string();
        let token = "local-backup-evidence-test-token";
        let exit = Config::parse(&format!(
            r#"
            role = "exit"
            mode = "direct"
            [tunnel]
            transport = "tcpmux"
            listen = "{fallback}"
            token = "{token}"
        "#
        ))
        .unwrap();
        let entry = Config::parse(&format!(
            r#"
            role = "entry"
            mode = "direct"
            [tunnel]
            transport = "tcpmux"
            remote = "{primary_addr}"
            fallback = ["{fallback}"]
            token = "{token}"
            [[forward]]
            listen = "127.0.0.1:4080"
            target = "{target}"
        "#
        ))
        .unwrap();
        let server = tokio::spawn(crate::run(exit));
        // Wait for the real listener; this connection sends no application data.
        timeout(Duration::from_secs(2), async {
            while tokio::net::TcpStream::connect(&fallback).await.is_err() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            check(&entry, &fallback, "127.0.0.1:9").await.outcome,
            Outcome::Changed
        );
        assert_eq!(
            check(&entry, &fallback, &target).await.outcome,
            Outcome::Ready
        );
        let _ = timeout(Duration::from_secs(1), service.accept())
            .await
            .unwrap()
            .unwrap();
        // Synthetic names are intentionally not on the system resolver. The
        // custom resolver supplies fixture addresses, but the full authenticated
        // standby connection and target service below are real.
        let mut named = entry.clone();
        let primary_name = format!("primary.test:{}", primary_addr.port());
        let backup_name = format!(
            "backup.test:{}",
            fallback.parse::<SocketAddr>().unwrap().port()
        );
        named.tunnel.remote = Some(primary_name.clone());
        named.tunnel.fallback = vec![backup_name.clone()];
        let seen = std::sync::Mutex::new(Vec::new());
        let resolve_fixture = |name: String| {
            let result = if name == primary_name {
                Some(addrs(&[&primary_addr.to_string()]))
            } else if name == backup_name {
                Some(addrs(&[&fallback]))
            } else {
                None
            };
            seen.lock().unwrap().push(name);
            std::future::ready(result)
        };
        let wrong =
            check_with_resolver(&named, "not-saved.test:3080", &target, &resolve_fixture).await;
        assert_eq!(wrong.outcome, Outcome::Changed);
        assert!(seen.lock().unwrap().is_empty());
        let report = check_with_resolver(&named, &backup_name, &target, &resolve_fixture).await;
        assert_eq!(report.outcome, Outcome::Ready);
        assert_eq!(report.endpoint, fallback.parse().ok());
        {
            let mut seen = seen.lock().unwrap();
            seen.sort();
            assert_eq!(*seen, vec![backup_name.clone(), primary_name.clone()]);
        }
        let _ = timeout(Duration::from_secs(1), service.accept())
            .await
            .unwrap()
            .unwrap();
        // Even a numeric saved endpoint cannot accidentally connect if the scoped
        // resolver did not return evidence for it.
        let failed =
            check_with_resolver(&entry, &fallback, &target, |_| std::future::ready(None)).await;
        assert_eq!(failed.outcome, Outcome::ResolveFailed);
        assert!(timeout(Duration::from_millis(50), service.accept())
            .await
            .is_err());
        drop(service);
        assert_eq!(
            check(&entry, &fallback, &target).await.outcome,
            Outcome::TargetUnreachable
        );
        assert!(timeout(Duration::from_millis(50), primary.accept())
            .await
            .is_err());
        server.abort();
    }
}
