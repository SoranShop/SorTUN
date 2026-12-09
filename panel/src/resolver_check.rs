//! A bounded, read-only name-resolution check on the server itself. This is
//! deliberately not an arbitrary DNS query, a tunnel probe, or a service check.
use serde::{Deserialize, Serialize};
use std::net::ToSocketAddrs;
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

const NAME: &str = "soranshop.github.io.";
static RUNNING: Semaphore = Semaphore::const_new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Resolved,
    Failed,
    TimedOut,
    Busy,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Report {
    pub name: String,
    pub outcome: Outcome,
    pub elapsed_ms: u64,
}

async fn bounded(
    task: impl std::future::Future<Output = Result<bool, tokio::task::JoinError>>,
    limit: Duration,
) -> Outcome {
    match tokio::time::timeout(limit, task).await {
        Ok(Ok(true)) => Outcome::Resolved,
        Ok(_) => Outcome::Failed,
        Err(_) => Outcome::TimedOut,
    }
}

pub async fn run() -> Report {
    let start = Instant::now();
    let outcome = match RUNNING.try_acquire() {
        Ok(permit) => {
            let task = tokio::task::spawn_blocking(move || {
                // A libc lookup cannot be cancelled. Keep the single slot until
                // it actually exits, even after the panel has its timeout.
                let _permit = permit;
                (NAME, 0)
                    .to_socket_addrs()
                    .is_ok_and(|mut a| a.next().is_some())
            });
            bounded(task, Duration::from_secs(3)).await
        }
        Err(_) => Outcome::Busy,
    };
    Report {
        name: NAME.to_owned(),
        outcome,
        elapsed_ms: start.elapsed().as_millis() as u64,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reports_lookup_outcomes_separately() {
        let limit = Duration::from_millis(25);
        assert_eq!(bounded(async { Ok(true) }, limit).await, Outcome::Resolved);
        assert_eq!(bounded(async { Ok(false) }, limit).await, Outcome::Failed);
        assert_eq!(
            bounded(std::future::pending(), limit).await,
            Outcome::TimedOut
        );
    }
}
