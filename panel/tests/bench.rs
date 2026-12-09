//! The benchmark between the panel's own server and a real agent, on this machine: every
//! transport in both directions is probed, the best few are measured, scored and kept; a
//! second run of the same pair waits for the first, and a run can be stopped.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use sortun_panel::agent::{self, Agent};
use sortun_panel::bench::{self, Ask, Bench};
use sortun_panel::db::Db;
use sortun_panel::hub::{Hub, LOCAL};
use sortun_panel::manage::Systemd;

async fn ended(hub: &Hub, id: &str) -> Bench {
    ended_within(hub, id, Duration::from_secs(60)).await
}

async fn ended_within(hub: &Hub, id: &str, wait: Duration) -> Bench {
    let deadline = tokio::time::Instant::now() + wait;
    while tokio::time::Instant::now() < deadline {
        let b = hub.bench.get(id).expect("the run is known");
        if !matches!(b.state.as_str(), "probe" | "speed") {
            return b;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the benchmark did not end");
}

#[tokio::test]
async fn two_servers_are_benchmarked_scored_and_the_result_kept() {
    let root = tempfile::tempdir().unwrap();
    let hub = Hub::with_options(
        Db::in_memory().unwrap(),
        root.path().join("sortun"),
        Arc::new(Systemd),
        Duration::from_secs(5),
        Some(root.path().join("panel")),
        None,
    );
    std::fs::create_dir_all(root.path().join("panel")).unwrap();
    let acceptor = sortun::link::Acceptor::bind("127.0.0.1:0", &hub.link_token().unwrap())
        .await
        .unwrap();
    let addr = acceptor.local_addr().unwrap().to_string();
    tokio::spawn(hub.clone().serve_agents(acceptor));
    let code = hub.create_join(Some("far-away"), &addr).unwrap();
    let agent_dir = root.path().join("agent");
    std::fs::create_dir_all(&agent_dir).unwrap();
    let agent_file = agent_dir.join("agent.toml");
    let config = agent::enroll_from_code(&code, &agent_file).unwrap();
    config.save(&agent_file).unwrap();
    tokio::spawn(Agent::new(&agent_file, config).run());
    let mut remote = None;
    for _ in 0..100 {
        remote = hub
            .snapshot()
            .unwrap()
            .into_iter()
            .find(|s| !s.local && s.online)
            .map(|s| s.id);
        if remote.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let remote = remote.expect("the agent joined");
    // Over IPv6 too, where this machine has it.
    let v6 = std::net::TcpListener::bind("[::1]:0").is_ok();
    let installed = std::env::var("SORTUN_TEST_ENGINES").unwrap_or_default();
    let engines = ["gost-v2", "gost-v3", "haproxy"];
    let ask = |profile: &str| Ask {
        entry: LOCAL.into(),
        exit: remote.clone(),
        profile: profile.into(),
        port: 0,
        modes: Vec::new(),
        sni: Some("front.example".into()),
        external_engines: !installed.is_empty(),
        wireguard: None,
        quick: false,
        full_matrix: false,
        hosts: HashMap::from([
            (LOCAL.to_owned(), "127.0.0.1".to_owned()),
            (remote.clone(), "127.0.0.1".to_owned()),
        ]),
        hosts6: if v6 {
            HashMap::from([
                (LOCAL.to_owned(), "::1".to_owned()),
                (remote.clone(), "::1".to_owned()),
            ])
        } else {
            HashMap::new()
        },
    };

    let why = |r: anyhow::Result<String>| format!("{:#}", r.unwrap_err());
    let mut same = ask("balanced");
    same.exit = LOCAL.into();
    assert_eq!(why(bench::start(&hub, same)), "same_server");
    assert_eq!(why(bench::start(&hub, ask("fastest"))), "bad_input");
    let mut bad_name = ask("balanced");
    bad_name.sni = Some("not a name".into());
    assert_eq!(why(bench::start(&hub, bad_name)), "bad_input");
    assert!(bench::last(&hub, LOCAL, &remote).unwrap().is_none());

    let started = std::time::Instant::now();
    let id = bench::start(&hub, ask("gaming")).unwrap();
    // The same two servers wait for the run that is going.
    assert_eq!(why(bench::start(&hub, ask("gaming"))), "busy");
    let done = ended(&hub, &id).await;
    let took = started.elapsed();
    assert_eq!(done.state, "done", "{done:#?}");
    assert!(!done.quick);
    assert!(took < Duration::from_secs(45), "it took {took:?}");

    // Every transport, both directions; on one machine all of them get through.
    assert!(done.candidates.len() >= 8, "{:#?}", done.candidates);
    let ok: Vec<_> = done.candidates.iter().filter(|c| c.state == "ok").collect();
    for transport in ["tcpmux", "ws", "wss"] {
        assert!(
            ok.iter().any(|c| c.transport == transport),
            "{transport} did not get through: {:#?}",
            done.candidates
        );
    }
    for c in &ok {
        assert!(c.latency.as_ref().unwrap().received > 0, "{c:#?}");
    }
    // wss once more with the server name asked for.
    assert!(
        ok.iter()
            .any(|c| c.transport == "wss" && c.sni.as_deref() == Some("front.example")),
        "{:#?}",
        done.candidates
    );
    if v6 {
        assert_eq!(done.ipv6.as_deref(), Some("tested"));
        for transport in ["tcpmux", "ws", "wss"] {
            assert!(
                ok.iter()
                    .any(|c| c.path == "ipv6" && c.transport == transport),
                "{transport} over IPv6 did not get through: {:#?}",
                done.candidates
            );
        }
    } else {
        assert!(done.ipv6.as_deref().unwrap().starts_with("missing:"));
    }
    // The best few were measured for speed (and the best over IPv4 and over IPv6, when
    // they are not among them), and only they are ranked; the best is one of them.
    let core_ok = ok
        .iter()
        .filter(|c| !engines.contains(&c.transport.as_str()));
    let measured: Vec<_> = core_ok
        .clone()
        .filter(|c| c.download_mbps.is_some())
        .collect();
    assert!((1..=4).contains(&measured.len()), "{measured:#?}");
    if v6 {
        for path in ["public", "ipv6"] {
            assert!(measured.iter().any(|c| c.path == path), "{measured:#?}");
        }
    }
    for c in core_ok {
        assert_eq!(c.score.is_some(), c.download_mbps.is_some(), "{c:#?}");
        assert!(c.score.unwrap_or(0) <= 100);
    }
    let best = done.best.clone().expect("a best one");
    assert!(measured.iter().any(|c| c.key == best));
    assert!(done.candidates.iter().any(|c| c.mode == "reverse"));
    assert!(done.candidates.iter().any(|c| c.mode == "direct"));

    // Kept as the last result of the pair, in that order.
    let kept = bench::last(&hub, LOCAL, &remote).unwrap().expect("kept");
    assert_eq!(kept.best, done.best);
    assert!(bench::last(&hub, &remote, LOCAL).unwrap().is_none());

    // The quick path still requires real, successful throughput measurements both ways.
    let mut quick = ask("gaming");
    quick.quick = true;
    let id = bench::start(&hub, quick).unwrap();
    let done = ended(&hub, &id).await;
    assert_eq!(done.state, "done");
    assert!(done.quick);
    assert!(done.candidates.iter().any(|c| c.state == "ok"
        && c.download_mbps.is_some_and(|n| n > 0.0)
        && c.upload_mbps.is_some_and(|n| n > 0.0)));
    assert!(bench::last(&hub, LOCAL, &remote).unwrap().unwrap().quick);

    // Exhaustive mode transfers actual payload in both directions for every successful
    // candidate. The normal and quick paths above must remain selective and fast.
    let mut full = ask("gaming");
    full.full_matrix = true;
    let id = bench::start(&hub, full).unwrap();
    let exhaustive = ended_within(&hub, &id, Duration::from_secs(180)).await;
    assert_eq!(exhaustive.state, "done", "{exhaustive:#?}");
    assert!(exhaustive.full_matrix);
    assert_eq!(exhaustive.speed_total, Some(exhaustive.speed_done));
    let exhaustive_ok: Vec<_> = exhaustive
        .candidates
        .iter()
        .filter(|c| c.state == "ok")
        .collect();
    assert!(exhaustive_ok.len() > measured.len(), "{exhaustive:#?}");
    for c in &exhaustive_ok {
        assert!(c.download_mbps.is_some_and(|x| x > 0.0), "{c:#?}");
        assert!(c.upload_mbps.is_some_and(|x| x > 0.0), "{c:#?}");
    }
    for engine in installed.split(',').filter(|e| !e.is_empty()) {
        assert!(engines.contains(&engine));
        for mode in ["direct", "reverse"] {
            // External engines are measured on the server's default address only.
            assert!(
                exhaustive_ok.iter().any(|c| c.transport == engine
                    && c.mode == mode
                    && c.path == "public"
                    && c.download_mbps.is_some_and(|x| x > 0.0)
                    && c.upload_mbps.is_some_and(|x| x > 0.0)),
                "{engine} {mode}: {exhaustive:#?}"
            );
        }
    }

    // A run that is stopped ends at its next step, with what it had.
    let id = bench::start(&hub, ask("balanced")).unwrap();
    assert!(hub.bench.stop(&id));
    let stopped = ended(&hub, &id).await;
    assert_eq!(stopped.state, "stopped");
    assert!(!hub.bench.stop(&id), "it is not running any more");
}
