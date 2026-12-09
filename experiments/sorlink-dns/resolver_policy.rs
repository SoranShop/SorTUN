//! Select candidates from fresh measurements obtained on the same server.
//! This module never contacts a resolver or changes live configuration.
use std::collections::BTreeMap;
use std::net::IpAddr;
use std::time::Duration;

/// A sample is present only if the caller verified the expected DNS answer.
/// Callers must use one completed batch; mixing old and new samples is invalid.
#[derive(Debug, Clone, Copy)]
pub struct Candidate {
    pub ip: IpAddr,
    pub samples: [Option<Duration>; 3],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    KeepExisting,
    Suggest {
        primary: IpAddr,
        standby: Option<IpAddr>,
    },
}

fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
        _ => ip,
    }
}

/// Require three verified results. A healthy existing primary stays preferred
/// when it is within 20 ms of the best median, avoiding changes for small jitter.
/// A second address is not proof of an independent provider or route.
pub fn pick(approved: &[IpAddr], measured: &[Candidate], existing: Option<IpAddr>) -> Decision {
    let mut hits = BTreeMap::new();
    for c in measured {
        let ip = canonical(c.ip);
        if !approved.iter().any(|candidate| canonical(*candidate) == ip) {
            continue;
        }
        let score = match c.samples {
            [Some(a), Some(b), Some(c)] => {
                let mut rtt = [a, b, c];
                rtt.sort_unstable();
                Some(rtt[1])
            }
            _ => None,
        };
        hits.entry(ip)
            .and_modify(|old: &mut Option<Duration>| *old = old.zip(score).map(|(a, b)| a.max(b)))
            .or_insert(score);
    }
    let mut ordered: Vec<_> = hits
        .into_iter()
        .filter_map(|(ip, time)| time.map(|rtt| (rtt, ip)))
        .collect();
    ordered.sort_unstable();
    let Some(&(fastest, leader)) = ordered.first() else {
        return Decision::KeepExisting;
    };
    let primary = existing
        .map(canonical)
        .filter(|old| {
            ordered.iter().any(|&(rtt, ip)| {
                ip == *old && rtt.saturating_sub(fastest) <= Duration::from_millis(20)
            })
        })
        .unwrap_or(leader);
    let standby = ordered
        .into_iter()
        .map(|(_, ip)| ip)
        .find(|ip| *ip != primary);
    Decision::Suggest { primary, standby }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }
    fn good(s: &str, ms: [u64; 3]) -> Candidate {
        Candidate {
            ip: ip(s),
            samples: ms.map(|n| Some(Duration::from_millis(n))),
        }
    }

    #[test]
    fn unapproved_or_incomplete_candidates_never_replace_existing() {
        let a = ip("10.0.0.1");
        let mut incomplete = good("10.0.0.1", [1, 1, 1]);
        incomplete.samples[1] = None;
        assert_eq!(
            pick(&[a], &[incomplete, good("10.0.0.2", [1, 1, 1])], Some(a)),
            Decision::KeepExisting
        );
    }

    #[test]
    fn prefers_verified_median_not_fastest_single_reply() {
        let a = ip("10.0.0.1");
        let b = ip("10.0.0.2");
        assert_eq!(
            pick(
                &[a, b],
                &[
                    good("10.0.0.1", [1, 75, 80]),
                    good("10.0.0.2", [12, 13, 15])
                ],
                Some(a)
            ),
            Decision::Suggest {
                primary: b,
                standby: Some(a)
            }
        );
    }

    #[test]
    fn preserves_primary_for_small_difference() {
        let a = ip("10.0.0.1");
        let b = ip("10.0.0.2");
        assert_eq!(
            pick(
                &[a, b],
                &[
                    good("10.0.0.1", [15, 20, 25]),
                    good("10.0.0.2", [10, 12, 13])
                ],
                Some(a)
            ),
            Decision::Suggest {
                primary: a,
                standby: Some(b)
            }
        );
    }

    #[test]
    fn alias_with_failed_sample_cannot_hide_the_failure() {
        let a = ip("10.0.0.1");
        let mut failed = good("::ffff:10.0.0.1", [1, 2, 3]);
        failed.samples[0] = None;
        assert_eq!(
            pick(&[a], &[good("10.0.0.1", [1, 2, 3]), failed], Some(a)),
            Decision::KeepExisting,
        );
    }

    #[test]
    fn mapped_address_cannot_be_its_own_standby() {
        let a = ip("10.0.0.1");
        let mapped = ip("::ffff:10.0.0.1");
        assert_eq!(
            pick(
                &[a, mapped],
                &[
                    good("10.0.0.1", [1, 2, 3]),
                    good("::ffff:10.0.0.1", [1, 2, 3])
                ],
                None
            ),
            Decision::Suggest {
                primary: a,
                standby: None
            }
        );
    }
}
