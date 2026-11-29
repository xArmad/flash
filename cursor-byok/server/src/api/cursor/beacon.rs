//! A liveness answer the runtime cannot take away.
//!
//! Wrong turn, 2026-11-18: `cursor-byok-desktop` pid 69344 held `:54370` and
//! `:55613` LISTENING and completed zero HTTP exchanges from 20:12:04Z, at 0 %
//! CPU across 32 threads, with its log and 5.5 GB WAL frozen at the same
//! second. Windows finishes the TCP handshake for a listener that never calls
//! `accept()`, so a socket connect says "up" and every Cursor request hung
//! instead of failing. Nothing respawned it for 13 minutes.
//!
//! `/__byok-api__/healthz` (`api/cursor/handlers.rs`) is the right shape but it
//! runs on the same Tokio runtime as the request path. When that runtime stops
//! polling - every worker parked in a synchronous wait, a lock taken across an
//! `await`, a stalled blocking call - the route stops answering too, and there
//! is no way to tell "wedged runtime" from "one slow handler" afterwards.
//!
//! This beacon is a plain OS thread with its own listener. It answers from
//! `std::net` with no Tokio, no axum, no SQLite and no lock the request path
//! holds. What it reports is the runtime's own heartbeat: a 100 ms task stores
//! a timestamp, and the beacon says `200` only when that timestamp moved
//! recently. So:
//!
//! - healthy or busy engine  -> the heartbeat task is polled -> `200`;
//! - runtime wedged          -> the timestamp stops              -> `503`
//!   with the phase the runtime last reported, and the same line goes to the
//!   log from this thread (tracing's appender has its own thread, so the line
//!   survives the stall that the request path cannot describe).
//!
//! The supervisor's §180 watchdog already treats any answer under 500 on any
//! port that pid LISTENs on as serving, so it reads this beacon with no change
//! and stops needing to guess from a silent socket.
use std::{
    io::{Read, Write},
    net::{Shutdown, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use crate::{Error, Result};

/// How recent the last heartbeat must be for the runtime to count as polling.
/// The heartbeat runs every 100 ms; 2 s is 20 missed ticks, well past a GC-like
/// pause and well short of a wedged process.
pub(crate) const STALL_AFTER_MS: u64 = 2_000;

const HEARTBEAT_INTERVAL: Duration = Duration::from_millis(100);
const STALL_LOG_INTERVAL_MS: u64 = 10_000;
const REQUEST_READ_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_REQUEST_BYTES: usize = 8 * 1024;

/// Coarse, cheap markers for where the runtime was when its heartbeat stopped.
/// A `u64` of ASCII keeps `Phase` lock-free and readable straight from the
/// beacon thread without allocating.
const PHASE_STARTING: u64 = 0;
const PHASE_IDLE: u64 = 1;
const PHASE_INVOKE: u64 = 2;
const PHASE_PROVIDER: u64 = 3;
const PHASE_FINISH: u64 = 4;
const PHASE_TOOL_RESULT: u64 = 5;

fn phase_name(phase: u64) -> &'static str {
    match phase {
        PHASE_IDLE => "idle",
        PHASE_INVOKE => "invoke",
        PHASE_PROVIDER => "provider",
        PHASE_FINISH => "finish",
        PHASE_TOOL_RESULT => "tool_result",
        _ => "starting",
    }
}

#[derive(Clone)]
pub struct RuntimeBeacon {
    inner: Arc<Inner>,
}

struct Inner {
    heartbeat_ms: AtomicU64,
    phase: AtomicU64,
    port: u16,
    last_stall_log_ms: AtomicU64,
}

/// The beacon's own listener shutdown. Dropped when the server stops; the
/// accept thread is blocked in `accept()` with a short poll cadence, so it
/// notices within one interval and exits.
pub(crate) struct RuntimeBeaconGuard {
    stop: Arc<std::sync::atomic::AtomicBool>,
    port: u16,
}

impl Drop for RuntimeBeaconGuard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        // Unblock `accept()` immediately instead of waiting for the next tick.
        let _ = TcpStream::connect(("127.0.0.1", self.port));
    }
}

impl RuntimeBeacon {
    /// Bind the beacon and start its thread. `requested_port` of 0 asks the OS
    /// for a free one, which is what the desktop engine uses: the supervisor
    /// discovers the port from the pid's own netstat rows, so a persisted
    /// number would only add a way to fail.
    pub(crate) fn start(requested_port: u16) -> Result<(Self, RuntimeBeaconGuard)> {
        let listener = TcpListener::bind(("127.0.0.1", requested_port))
            .map_err(|error| Error::Config(format!("beacon listener: {error}")))?;
        listener
            .set_nonblocking(true)
            .map_err(|error| Error::Config(format!("beacon listener: {error}")))?;
        let port = listener
            .local_addr()
            .map_err(|error| Error::Config(format!("beacon address: {error}")))?
            .port();
        let beacon = Self {
            inner: Arc::new(Inner {
                heartbeat_ms: AtomicU64::new(0),
                phase: AtomicU64::new(PHASE_STARTING),
                port,
                last_stall_log_ms: AtomicU64::new(0),
            }),
        };
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let thread_beacon = beacon.clone();
        let thread_stop = stop.clone();
        std::thread::Builder::new()
            .name("byok-beacon".into())
            .spawn(move || serve(listener, thread_beacon, thread_stop))
            .map_err(|error| Error::Config(format!("beacon thread: {error}")))?;
        Ok((beacon, RuntimeBeaconGuard { stop, port }))
    }

    pub fn port(&self) -> u16 {
        self.inner.port
    }

    /// A beacon with no listener: the same phase and heartbeat state, for
    /// callers that do not run the server (unit tests, integration tests,
    /// proofs). It never answers anything, so it can never be mistaken for a
    /// live one.
    pub fn headless() -> Self {
        Self {
            inner: Arc::new(Inner {
                heartbeat_ms: AtomicU64::new(0),
                phase: AtomicU64::new(PHASE_STARTING),
                port: 0,
                last_stall_log_ms: AtomicU64::new(0),
            }),
        }
    }

    /// Start the heartbeat on the runtime whose liveness the beacon reports.
    /// Call once, from inside that runtime.
    pub(crate) fn attach(&self) {
        let beacon = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(HEARTBEAT_INTERVAL);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                beacon.inner.heartbeat_ms.store(now_ms(), Ordering::Release);
            }
        });
    }

    pub(crate) fn phase(&self, phase: u64) {
        self.inner.phase.store(phase, Ordering::Release);
    }

    pub(crate) fn set_idle(&self) {
        self.phase(PHASE_IDLE);
    }

    pub(crate) fn set_invoke(&self) {
        self.phase(PHASE_INVOKE);
    }

    pub(crate) fn set_provider(&self) {
        self.phase(PHASE_PROVIDER);
    }

    pub(crate) fn set_finish(&self) {
        self.phase(PHASE_FINISH);
    }

    #[allow(dead_code)]
    pub(crate) fn set_tool_result(&self) {
        self.phase(PHASE_TOOL_RESULT);
    }

    fn status(&self) -> (bool, u64, &'static str) {
        let now = now_ms();
        let beat = self.inner.heartbeat_ms.load(Ordering::Acquire);
        if beat == 0 {
            return (false, 0, "starting");
        }
        let age = now.saturating_sub(beat);
        (
            age <= STALL_AFTER_MS,
            age,
            phase_name(self.inner.phase.load(Ordering::Acquire)),
        )
    }

    /// The beacon's verdict as the same JSON both surfaces return.
    pub fn state(&self) -> serde_json::Value {
        let (serving, age_ms, phase) = self.status();
        serde_json::json!({
            "ok": serving,
            "pid": std::process::id(),
            "heartbeat_age_ms": age_ms,
            "phase": phase,
            "port": self.inner.port,
        })
    }
}

impl Inner {
    /// One line every 10 s while the runtime is stalled, written from the
    /// beacon thread. This is the fact the incident could not produce: the
    /// request path was the thing that froze, so only a thread outside it can
    /// say the runtime stopped and where it was.
    fn reminder_log(&self) {
        let now = now_ms();
        let beat = self.heartbeat_ms.load(Ordering::Acquire);
        if beat == 0 || now.saturating_sub(beat) <= STALL_AFTER_MS {
            return;
        }
        let last = self.last_stall_log_ms.load(Ordering::Acquire);
        if now.saturating_sub(last) < STALL_LOG_INTERVAL_MS {
            return;
        }
        self.last_stall_log_ms.store(now, Ordering::Release);
        tracing::error!(
            stalled_ms = now.saturating_sub(beat),
            phase = phase_name(self.phase.load(Ordering::Acquire)),
            "runtime stopped polling; the beacon still answers on its own thread"
        );
    }
}

fn serve(listener: TcpListener, beacon: RuntimeBeacon, stop: Arc<std::sync::atomic::AtomicBool>) {
    let mut pause = Duration::from_millis(2);
    let mut last_log_check = 0u64;
    loop {
        if stop.load(Ordering::Acquire) {
            return;
        }
        // The stall line is written from here, not from the heartbeat task:
        // the heartbeat is the thing that stopped. `tracing`'s file appender
        // has its own thread, so this line survives the stall the request path
        // cannot describe.
        let now = now_ms();
        if now.saturating_sub(last_log_check) >= 1_000 {
            last_log_check = now;
            beacon.inner.reminder_log();
        }
        match listener.accept() {
            Ok((stream, _)) => {
                pause = Duration::from_millis(2);
                let beacon = beacon.clone();
                // One short handler per connection: a client that stalls
                // mid-request must not delay the next probe.
                let _ = std::thread::Builder::new()
                    .name("byok-beacon-conn".into())
                    .spawn(move || answer(stream, &beacon));
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(pause);
                pause = (pause * 2).min(Duration::from_millis(50));
            }
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

fn answer(mut stream: TcpStream, beacon: &RuntimeBeacon) {
    let _ = stream.set_read_timeout(Some(REQUEST_READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(REQUEST_READ_TIMEOUT));
    let mut request = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                request.extend_from_slice(&chunk[..read]);
                if request.windows(4).any(|window| window == b"\r\n\r\n")
                    || request.len() >= MAX_REQUEST_BYTES
                {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let head = String::from_utf8_lossy(&request);
    let path = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("/");
    let (serving, age_ms, phase) = beacon.status();
    let body = if serving {
        format!(
            "{{\"ok\":true,\"pid\":{},\"heartbeat_age_ms\":{},\"phase\":\"{phase}\",\"port\":{}}}",
            std::process::id(),
            age_ms,
            beacon.port()
        )
    } else {
        format!(
            "{{\"ok\":false,\"reason\":\"runtime stalled\",\"pid\":{},\"heartbeat_age_ms\":{},\"phase\":\"{phase}\",\"port\":{}}}",
            std::process::id(),
            age_ms,
            beacon.port()
        )
    };
    // Any path answers: this listener exists only to prove the runtime polls,
    // and a probe must not depend on remembering a route name.
    let status = if serving { "200 OK" } else { "503 Service Unavailable" };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\nX-Beacon-Path: {path}\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Both);
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Read one HTTP answer from the beacon without axum, Tokio or a pool.
#[cfg(test)]
fn probe(port: u16, timeout: Duration) -> Option<(u16, String)> {
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, timeout).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    stream
        .write_all(b"GET /__byok-api__/healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
        .ok()?;
    let mut raw = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => raw.extend_from_slice(&chunk[..read]),
            Err(_) => break,
        }
        if raw.windows(4).any(|window| window == b"\r\n\r\n") && raw.len() > 64 {
            break;
        }
    }
    let text = String::from_utf8_lossy(&raw).into_owned();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())?;
    Some((status, text))
}

#[cfg(test)]
fn probe_until(port: u16, want: u16, total: Duration) -> Option<String> {
    let deadline = std::time::Instant::now() + total;
    while std::time::Instant::now() < deadline {
        if let Some((status, text)) = probe(port, Duration::from_millis(750)) {
            if status == want {
                return Some(text);
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// The incident, driven: every runtime worker parked in a synchronous
    /// wait, which is what 0 % CPU across 32 threads looks like from inside.
    /// The engine's own health route cannot answer - that is the outage - and
    /// the beacon must still answer, saying the runtime stalled.
    #[test]
    fn a_stalled_runtime_answers_the_beacon_but_not_its_own_health_route() {
        let (beacon, _guard) = RuntimeBeacon::start(0).unwrap();
        let port = beacon.port();

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        runtime.spawn({
            let beacon = beacon.clone();
            async move { beacon.attach() }
        });
        // The engine's own answer, in the shape the router serves it: a Tokio
        // listener that replies 204 without touching the store.
        let (main_port_tx, main_port_rx) = std::sync::mpsc::channel();
        runtime.spawn(async move {
            let Ok(listener) = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await else {
                return;
            };
            let _ = main_port_tx.send(listener.local_addr().map(|a| a.port()).unwrap_or(0));
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    use tokio::io::AsyncWriteExt;
                    let _ = socket
                        .write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n")
                        .await;
                });
            }
        });
        let main_port = main_port_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the runtime served its health route before the stall");

        // Green first: a polling runtime is 200 on the beacon.
        assert!(
            probe_until(port, 200, Duration::from_secs(3)).is_some(),
            "a polling runtime must read as serving"
        );
        assert!(
            probe_until(main_port, 204, Duration::from_secs(3)).is_some(),
            "the control: the runtime's own route answers while it polls"
        );

        // Now park both workers exactly the way the incident did: a blocking
        // `std::sync::Mutex` lock taken by async tasks, with the guard held
        // from outside the runtime. Each task owns a worker thread for as long
        // as the lock is held, so no worker is left to poll anything.
        let gate = Arc::new(Mutex::new(()));
        let held = gate.lock().unwrap();
        for _ in 0..2 {
            let gate = gate.clone();
            runtime.spawn(async move {
                let wait = gate.lock();
                drop(wait);
            });
        }
        // Give both tasks time to reach `lock()` and park their worker.
        std::thread::sleep(Duration::from_millis(300));

        // The outage: the runtime's own health route stops answering. This is
        // the red half, and it is what pid 69344 did for 13 minutes.
        let stale = probe(main_port, Duration::from_millis(700));
        assert!(
            stale.is_none(),
            "a parked runtime must not answer its own health route (got {stale:?})"
        );

        // The fix: the beacon still answers, from its own thread, and names
        // the stall instead of going silent.
        let answer = probe_until(port, 503, Duration::from_secs(5))
            .expect("the beacon answers while the runtime is parked");
        assert!(
            answer.contains("\"reason\":\"runtime stalled\""),
            "the beacon must name the stall, not just fail: {answer}"
        );
        assert!(
            answer.contains("\"phase\":\""),
            "the beacon must report where the runtime stopped: {answer}"
        );

        drop(held);
        runtime.shutdown_background();
    }

    /// A handler that takes 1.2 s must not read as a stall: the heartbeat is a
    /// task, so a slow request cannot make a healthy engine look dead.
    #[test]
    fn a_slow_request_is_not_a_stall() {
        let (beacon, _guard) = RuntimeBeacon::start(0).unwrap();
        let port = beacon.port();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        runtime.spawn({
            let beacon = beacon.clone();
            async move {
                beacon.attach();
                loop {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        });
        runtime.spawn(async {
            // A blocking call on the *blocking* pool is the supported way to
            // do slow work; it must not stop the heartbeat.
            let _ = tokio::task::spawn_blocking(|| std::thread::sleep(Duration::from_millis(1_200)))
                .await;
        });
        std::thread::sleep(Duration::from_millis(400));
        let answer = probe_until(port, 200, Duration::from_secs(2))
            .expect("a busy runtime is still serving");
        assert!(answer.contains("\"ok\":true"), "{answer}");
        runtime.shutdown_background();
    }

    /// Before the heartbeat starts, the beacon says `starting`, not `ok`:
    /// a caller must never read an unstarted beacon as healthy.
    #[test]
    fn a_beacon_without_a_runtime_is_not_healthy() {
        let (beacon, _guard) = RuntimeBeacon::start(0).unwrap();
        let answer = probe_until(beacon.port(), 503, Duration::from_secs(2))
            .expect("the beacon answers before the runtime attaches");
        assert!(answer.contains("\"phase\":\"starting\""), "{answer}");
    }
}
