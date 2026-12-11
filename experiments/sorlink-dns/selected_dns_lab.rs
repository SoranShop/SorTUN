//! Loopback-only integration test for using a selected resolver. This checks
//! the experiment, not the production SorTUN dialer or the host resolver.
#![cfg(test)]
mod resolver_policy;
use resolver_policy::{pick, Candidate, Decision};
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::{Duration, Instant};

const QUESTION: &[u8] = b"\x0dsorlink-probe\x04test\0\0\x10\0\x01";
const OK: &[u8] = b"sorlink-ok-v1";
const WAIT: Duration = Duration::from_millis(120);
static TRANSACTION: AtomicU16 = AtomicU16::new(1);

// The lab responders below emit exactly one fixed, unambiguous answer.
fn response(query: &[u8], marker: &[u8]) -> Vec<u8> {
    let mut response = query.to_vec();
    response[2..4].copy_from_slice(&[0x84, 0x00]);
    response[6..8].copy_from_slice(&[0, 1]);
    response.extend([
        0xc0,
        0x0c,
        0,
        16,
        0,
        1,
        0,
        0,
        0,
        0,
        0,
        marker.len() as u8 + 1,
    ]);
    response.push(marker.len() as u8);
    response.extend(marker);
    response
}

fn lookup(dst: SocketAddr) -> Option<Duration> {
    if !dst.ip().is_loopback() {
        return None;
    }
    let src = if dst.is_ipv4() {
        "127.0.0.1:0"
    } else {
        "[::1]:0"
    };
    let s = UdpSocket::bind(src).ok()?;
    s.connect(dst).ok()?;
    s.set_read_timeout(Some(WAIT)).ok()?;
    let id = TRANSACTION.fetch_add(1, Ordering::Relaxed);
    let mut query = Vec::from(id.to_be_bytes());
    query.extend([0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    query.extend(QUESTION);
    let began = Instant::now();
    s.send(&query).ok()?;
    let mut wire = [0; 512];
    let bytes = s.recv(&mut wire).ok()?;
    (wire[..bytes] == response(&query, OK)).then(|| began.elapsed())
}

struct LabState {
    primary: SocketAddr,
    standby: Option<SocketAddr>,
}
impl LabState {
    fn refresh(&mut self, allowed: &[SocketAddr]) -> Decision {
        let approved: Vec<_> = allowed.iter().map(SocketAddr::ip).collect();
        let measured: Vec<_> = allowed
            .iter()
            .map(|&server| Candidate {
                ip: server.ip(),
                samples: std::array::from_fn(|_| lookup(server)),
            })
            .collect();
        let decision = pick(&approved, &measured, Some(self.primary.ip()));
        if let Decision::Suggest { primary, standby } = decision {
            let endpoint = |ip: IpAddr| allowed.iter().copied().find(|s| s.ip() == ip);
            if let Some(new) = endpoint(primary) {
                self.primary = new;
                self.standby = standby.and_then(endpoint);
            }
        }
        decision
    }

    fn next_lookup(&self) -> Option<Duration> {
        lookup(self.primary).or_else(|| self.standby.and_then(lookup))
    }
}

struct Fixture {
    addr: SocketAddr,
    trace: std::sync::mpsc::Receiver<u16>,
    thread: std::thread::JoinHandle<()>,
}
impl Fixture {
    fn start(ip: &str, markers: Vec<Option<&'static [u8]>>) -> Self {
        let server = UdpSocket::bind((ip, 0)).unwrap();
        let addr = server.local_addr().unwrap();
        let (tx, trace) = std::sync::mpsc::channel();
        server
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let thread = std::thread::spawn(move || {
            for marker in markers {
                let mut wire = [0; 512];
                let (len, peer) = server.recv_from(&mut wire).unwrap();
                assert_eq!(wire[12..len], *QUESTION);
                tx.send(u16::from_be_bytes([wire[0], wire[1]])).unwrap();
                if let Some(marker) = marker {
                    server
                        .send_to(&response(&wire[..len], marker), peer)
                        .unwrap();
                }
            }
        });
        Self {
            addr,
            trace,
            thread,
        }
    }
    fn seen(self) -> Vec<u16> {
        self.thread.join().unwrap();
        self.trace.try_iter().collect()
    }
}

#[test]
fn next_wire_query_reaches_selected_resolver_not_previous_one() {
    let before = Fixture::start("127.0.0.1", vec![Some(OK), None, None, None]);
    let selected = Fixture::start("127.0.0.2", vec![Some(OK); 4]);
    let mut state = LabState {
        primary: before.addr,
        standby: None,
    };
    assert!(state.next_lookup().is_some());
    assert_eq!(
        state.refresh(&[before.addr, selected.addr]),
        Decision::Suggest {
            primary: selected.addr.ip(),
            standby: None,
        }
    );
    assert_eq!(state.primary, selected.addr);
    assert!(state.next_lookup().is_some());
    assert_eq!(before.seen().len(), 4);
    let got = selected.seen();
    assert_eq!(got.len(), 4);
    assert!(!got[..3].contains(&got[3]));
}

#[test]
fn wrong_answers_and_timeouts_preserve_working_setting() {
    let before = Fixture::start("127.0.0.1", vec![Some(OK)]);
    let wrong = Fixture::start("127.0.0.2", vec![Some(b"wrong"); 3]);
    let offline = Fixture::start("127.0.0.3", vec![None; 3]);
    let mut state = LabState {
        primary: before.addr,
        standby: None,
    };
    assert_eq!(
        state.refresh(&[wrong.addr, offline.addr]),
        Decision::KeepExisting
    );
    assert_eq!(state.primary, before.addr);
    assert!(state.next_lookup().is_some());
    assert_eq!(before.seen().len(), 1);
    assert_eq!(wrong.seen().len(), 3);
    assert_eq!(offline.seen().len(), 3);
}
