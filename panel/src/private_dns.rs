//! Opt-in private DNS for the existing backup diagnostic, not a host DNS change.
use simple_dns::rdata::RData;
use simple_dns::{Name, Packet, PacketFlag, Question, CLASS, OPCODE, QCLASS, RCODE, TYPE};
use std::collections::BTreeSet;
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;

pub const META_KEY: &str = "backup_private_dns";

pub fn validate(ips: &[IpAddr]) -> bool {
    ips.len() <= 3
        && ips.iter().all(|ip| match ip {
            IpAddr::V4(v4) => v4.is_private(),
            IpAddr::V6(v6) => v6.segments()[0] & 0xfe00 == 0xfc00,
        })
        && ips.iter().collect::<BTreeSet<_>>().len() == ips.len()
}

async fn lookup_at(server: SocketAddr, host: &str, kind: TYPE) -> Option<BTreeSet<IpAddr>> {
    let mut id = [0; 2];
    getrandom::fill(&mut id).ok()?;
    let id = u16::from_ne_bytes(id);
    let qname = Name::new(host.trim_end_matches('.')).ok()?;
    let mut q = Packet::new_query(id);
    q.set_flags(PacketFlag::RECURSION_DESIRED);
    q.questions.push(Question::new(
        qname.clone(),
        kind.into(),
        QCLASS::CLASS(CLASS::IN),
        false,
    ));
    let wire = q.build_bytes_vec().ok()?;
    let socket = UdpSocket::bind(if server.is_ipv4() {
        "0.0.0.0:0"
    } else {
        "[::]:0"
    })
    .await
    .ok()?;
    socket.connect(server).await.ok()?;
    socket.send(&wire).await.ok()?;
    let mut buf = [0; 4096];
    let len = tokio::time::timeout(Duration::from_millis(350), socket.recv(&mut buf))
        .await
        .ok()?
        .ok()?;
    if len >= buf.len() {
        return None;
    }
    let reply = Packet::parse(&buf[..len]).ok()?;
    if reply.id() != id
        || reply.opcode() != OPCODE::StandardQuery
        || !reply.has_flags(PacketFlag::RESPONSE)
        || reply.has_flags(PacketFlag::TRUNCATION)
        || reply.rcode() != RCODE::NoError
        || reply.questions.len() != 1
        || reply.questions[0].qname != qname
        || reply.questions[0].qtype != kind.into()
        || reply.questions[0].qclass != QCLASS::CLASS(CLASS::IN)
    {
        return None;
    }
    let mut results = BTreeSet::new();
    for answer in reply.answers {
        if answer.name != qname || answer.class != CLASS::IN {
            continue;
        }
        match (kind, answer.rdata) {
            (TYPE::A, RData::A(a)) => {
                results.insert(IpAddr::from(a.address.to_be_bytes()));
            }
            (TYPE::AAAA, RData::AAAA(a)) => {
                results.insert(IpAddr::from(a.address.to_be_bytes()));
            }
            _ => {}
        }
    }
    (results.len() <= 32).then_some(results)
}

pub async fn resolve(server: SocketAddr, endpoint: String) -> Option<BTreeSet<SocketAddr>> {
    if let Ok(ip) = endpoint.parse::<SocketAddr>() {
        return Some(BTreeSet::from([ip]));
    }
    let (host, port) = endpoint.rsplit_once(':')?;
    let port = port.parse::<u16>().ok().filter(|p| *p > 0)?;
    if !host.contains('.')
        || host.len() > 254
        || !host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
    {
        return None;
    }
    let (a, aaaa) = tokio::join!(
        lookup_at(server, host, TYPE::A),
        lookup_at(server, host, TYPE::AAAA)
    );
    let results: BTreeSet<_> = a?
        .into_iter()
        .chain(aaaa?)
        .filter(|ip: &IpAddr| !ip.is_unspecified() && !ip.is_multicast())
        .map(|ip| SocketAddr::new(ip, port))
        .collect();
    (!results.is_empty() && results.len() <= 32).then_some(results)
}

async fn score(ip: IpAddr, endpoint: &str) -> Option<(Duration, IpAddr)> {
    let mut measurements = [Duration::ZERO; 3];
    for elapsed in &mut measurements {
        let start = Instant::now();
        resolve(SocketAddr::new(ip, 53), endpoint.to_owned()).await?;
        *elapsed = start.elapsed();
    }
    measurements.sort_unstable();
    Some((measurements[1], ip))
}

pub async fn rank(ips: &[IpAddr], endpoint: &str) -> Vec<IpAddr> {
    let mut tasks = tokio::task::JoinSet::new();
    for &ip in ips {
        let endpoint = endpoint.to_owned();
        tasks.spawn(async move { score(ip, &endpoint).await });
    }
    let mut ranked = Vec::new();
    while let Some(Ok(result)) = tasks.join_next().await {
        ranked.extend(result);
    }
    ranked.sort_unstable();
    ranked.into_iter().map(|(_, ip)| ip).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn direct_lookup_uses_only_the_selected_socket_and_saved_name() {
        let sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let addr = sock.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let mut buf = [0; 512];
            let mut seen = Vec::new();
            for _ in 0..2 {
                let (count, peer) =
                    tokio::time::timeout(Duration::from_secs(1), sock.recv_from(&mut buf))
                        .await
                        .unwrap()
                        .unwrap();
                let q = Packet::parse(&buf[..count]).unwrap();
                let name = q.questions[0].qname.clone();
                assert_eq!(name, Name::new("backup.test").unwrap());
                seen.push(q.questions[0].qtype);
                let mut reply = Packet::new_reply(q.id());
                reply.questions = q.questions.clone();
                if q.questions[0].qtype == TYPE::A.into() {
                    reply.answers.push(simple_dns::ResourceRecord::new(
                        name,
                        CLASS::IN,
                        10,
                        RData::A(simple_dns::rdata::A {
                            address: u32::from(std::net::Ipv4Addr::new(192, 0, 2, 7)),
                        }),
                    ));
                }
                sock.send_to(&reply.build_bytes_vec_compressed().unwrap(), peer)
                    .await
                    .unwrap();
            }
            assert!(seen.contains(&TYPE::A.into()) && seen.contains(&TYPE::AAAA.into()));
        });
        let resolved = resolve(addr, "backup.test:3080".to_string()).await.unwrap();
        assert_eq!(
            resolved,
            BTreeSet::from(["192.0.2.7:3080".parse().unwrap()])
        );
        task.await.unwrap();
    }

    #[test]
    fn only_bounded_unique_private_resolvers_are_accepted() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        assert!(validate(&[ip("10.1.2.3"), ip("fd00::42")]));
        assert!(!validate(&[ip("8.8.8.8")]));
        assert!(!validate(&[ip("127.0.0.1")]));
        assert!(!validate(&[ip("::ffff:10.1.2.3")]));
        assert!(!validate(&[ip("10.1.2.3"), ip("10.1.2.3")]));
    }
}
