//! Build a production GOST TCP forwarder using only validated numeric endpoints.
use std::{io, net::SocketAddr, path::Path, process::Stdio, time::Duration};

use anyhow::{anyhow, bail, Result};
use tokio::process::Command;

use super::external_relay::RelayEngine;

fn reports_version(text: &str, major: &str) -> bool {
    let mut parts = text.split_whitespace();
    parts.next().is_some_and(|p| p.eq_ignore_ascii_case("gost"))
        && parts.next().is_some_and(|p| {
            p.trim_start_matches('v')
                .split_once('.')
                .is_some_and(|(v, _)| v == major)
        })
}

fn listen_arg(frontend: SocketAddr, backend: SocketAddr) -> Result<String> {
    // Reject scoped addresses rather than interpolate '%' into the GOST URL.
    let scoped = |addr: SocketAddr| matches!(addr, SocketAddr::V6(v6) if v6.scope_id() != 0 || v6.flowinfo() != 0);
    if frontend.port() == 0
        || backend.port() == 0
        || frontend.ip().is_multicast()
        || matches!(frontend.ip(), std::net::IpAddr::V4(ip) if ip.is_broadcast())
        || !backend.ip().is_loopback()
        || frontend == backend
        || (frontend.ip().is_unspecified() && frontend.port() == backend.port())
        || scoped(frontend)
        || scoped(backend)
    {
        bail!("invalid GOST TCP forwarding endpoints");
    }
    Ok(format!("tcp://{frontend}/{backend}"))
}

pub(super) async fn command(
    engine: RelayEngine,
    frontend: SocketAddr,
    backend: SocketAddr,
    directory: &Path,
) -> Result<Command> {
    let major = match engine {
        RelayEngine::GostV2 => "2",
        RelayEngine::GostV3 => "3",
        RelayEngine::HAProxy => bail!("not a GOST TCP relay"),
    };
    let arg = listen_arg(frontend, backend)?;
    let executable = engine.as_str();
    let program = super::relay_bundle::program(engine, directory)?;
    let output = tokio::time::timeout(
        Duration::from_secs(2),
        Command::new(&program)
            .current_dir(directory)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .arg("-V")
            .output(),
    )
    .await
    .map_err(|_| anyhow!("engine_start:{executable}"))?
    .map_err(|err| match err.kind() {
        io::ErrorKind::NotFound => anyhow!("engine_missing:{executable}"),
        _ => anyhow!("engine_start:{executable}"),
    })?;
    if !output.status.success()
        || ![&output.stdout, &output.stderr]
            .iter()
            .any(|out| reports_version(&String::from_utf8_lossy(out), major))
    {
        bail!("engine_version:{executable}");
    }
    let mut command = Command::new(&program);
    command
        .current_dir(directory)
        .kill_on_drop(true)
        .arg("-L")
        .arg(arg);
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    #[test]
    fn accepts_wildcard_frontend_and_preserves_ipv6_brackets() {
        assert_eq!(
            listen_arg(addr("0.0.0.0:1234"), addr("127.0.0.1:2000")).unwrap(),
            "tcp://0.0.0.0:1234/127.0.0.1:2000"
        );
        assert_eq!(
            listen_arg(addr("[::]:1234"), addr("[::1]:2000")).unwrap(),
            "tcp://[::]:1234/[::1]:2000"
        );
    }

    #[test]
    fn rejects_nonlocal_backends_self_forwarding_and_multicast() {
        let local = addr("127.0.0.1:2000");
        assert!(listen_arg(local, local).is_err());
        assert!(listen_arg(addr("0.0.0.0:2000"), local).is_err());
        assert!(listen_arg(addr("127.0.0.1:0"), local).is_err());
        assert!(listen_arg(addr("224.0.0.1:5010"), local).is_err());
        assert!(listen_arg(addr("255.255.255.255:5010"), local).is_err());
        assert!(listen_arg(addr("127.0.0.1:5010"), addr("10.0.0.1:2000")).is_err());
        assert!(listen_arg(addr("[fe80::1%1]:5010"), local).is_err());
    }

    #[test]
    fn rejects_a_wrong_or_ambiguous_gost_major() {
        assert!(reports_version("gost v2.12.0 (go1.22.8 linux/amd64)", "2"));
        assert!(reports_version("gost 3.3.3 (go1.27.3 linux/amd64)", "3"));
        assert!(!reports_version("gost 2.12.0", "3"));
        assert!(!reports_version("gost 30.1.0", "3"));
        assert!(!reports_version("other 3.1.0", "3"));
    }
}
