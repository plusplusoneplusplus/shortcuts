//! `coc-server`: the Rust front of the CoC server (strangler step 1).
//!
//! It owns the public HTTP port, starts the Node server (`coc serve`) on a
//! free loopback port and reverse-proxies every request and WebSocket upgrade
//! to it. Connect methods move here one service at a time: a service whose
//! `COC_SERVICE_OWNER_<SERVICE>` is `server` has the methods with a Rust
//! handler answered here (`services`); every service is Node's by default.
//! The Node child calls back into it over the internal channel (`internal`),
//! a separate loopback port for store calls.

pub mod child;
pub mod cli;
pub mod comments_store;
pub mod internal;
pub mod json;
pub mod proxy;
pub mod rpc;
pub mod services;

use std::net::SocketAddr;

use coc_base::service_owner::{env_var, ServiceOwners};
use coc_base::store_owner::{process_store_owners, StoreId, StoreOwner};
use tokio::net::TcpListener;
use tokio::sync::watch;

use crate::child::{FrontEnv, NodeCommand};
use crate::proxy::{Readiness, Upstream};

/// Whether this front owns the comments store. Its RPC handlers write the
/// store, so they need it to.
fn comments_owner(services: &ServiceOwners) -> Result<bool, String> {
    let stores = process_store_owners().map_err(|error| error.to_string())?;
    let here = stores.owner(StoreId::Comments) == StoreOwner::Server;
    let service = services::comment_service::SERVICE;
    if !here && services.owner(service) == StoreOwner::Server {
        return Err(format!(
            "{}=server needs {}=server: a service moves after the stores it writes",
            env_var(service),
            StoreId::Comments.env_var()
        ));
    }
    Ok(here)
}

/// Run the front until the Node child exits; answers this process's exit code.
pub async fn run(options: cli::Options, entry: std::path::PathBuf) -> i32 {
    // Read once, before anything listens: a bad switch stops the start.
    let owners = match ServiceOwners::from_env(services::SERVED) {
        Ok(owners) => owners,
        Err(error) => {
            eprintln!("[coc-server] {error}");
            return 2;
        }
    };
    let comments_here = match comments_owner(&owners) {
        Ok(here) => here,
        Err(error) => {
            eprintln!("[coc-server] {error}");
            return 2;
        }
    };
    let listener = match TcpListener::bind((options.host.as_str(), options.port)).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("[coc-server] cannot listen on {}:{}: {error}", options.host, options.port);
            return 1;
        }
    };
    let public = match listener.local_addr() {
        Ok(public) => public,
        Err(error) => {
            eprintln!("[coc-server] cannot read the listening address: {error}");
            return 1;
        }
    };
    // Tests and wrappers read this line to learn a `--port 0` address.
    eprintln!("[coc-server] listening on http://{public}");
    let secret = match proxy::new_secret() {
        Ok(secret) => secret,
        Err(error) => {
            eprintln!("[coc-server] no randomness for the front secret: {error}");
            return 1;
        }
    };
    let child_port = match child::free_loopback_port() {
        Ok(port) => port,
        Err(error) => {
            eprintln!("[coc-server] no free loopback port for the Node server: {error}");
            return 1;
        }
    };
    let upstream = SocketAddr::from(([127, 0, 0, 1], child_port));
    let node_server = Upstream {
        addr: upstream,
        secret: hyper::header::HeaderValue::from_str(&secret).expect("hex is a valid header value"),
    };
    let comments = comments_store::CommentsStore::default();
    let local = services::Registry::for_owners(&owners, &node_server, &comments);
    let mut stores = internal::Registry::default();
    if comments_here {
        comments.register(&mut stores);
    }
    // The internal channel. While Node owns every store, a channel that cannot
    // listen only leaves the child without one (its calls fail with
    // `Unavailable`).
    let needed = !stores.is_empty();
    let internal = match internal::bind_loopback().await {
        Ok(listener) => match listener.local_addr() {
            Ok(addr) => {
                let channel = internal::serve(listener, internal::Secret::new(&secret), stores);
                Some((addr.port(), tokio::spawn(channel)))
            }
            Err(error) => {
                eprintln!("[coc-server] internal channel has no address: {error}");
                None
            }
        },
        Err(error) => {
            eprintln!("[coc-server] cannot listen for the internal channel: {error}");
            None
        }
    };
    if needed && internal.is_none() {
        return 1;
    }
    let command = NodeCommand {
        node: options.node,
        entry,
        extra: options.extra,
        piped_stdin: options.forward_stdin,
    };
    let front = FrontEnv {
        secret: secret.clone(),
        host: options.host.clone(),
        port: public.port(),
        internal_port: internal.as_ref().map(|(port, _)| *port),
    };
    let mut node = match child::spawn(&command, child_port, &front) {
        Ok(node) => node,
        Err(error) => {
            eprintln!(
                "[coc-server] cannot start {} {}: {error}",
                command.node.to_string_lossy(),
                command.entry.display()
            );
            return 1;
        }
    };

    if let Some(mut child_stdin) = node.stdin.take() {
        // A parent's control channel (the desktop app's shutdown requests):
        // copied as is; when this process's stdin ends, or this process dies,
        // the child's ends too, so it never outlives its parent.
        tokio::spawn(async move {
            let _ = tokio::io::copy(&mut tokio::io::stdin(), &mut child_stdin).await;
        });
    }

    let (ready_tx, ready_rx) = watch::channel(Readiness::Starting);
    if !local.is_empty() {
        eprintln!("[coc-server] answering here: {}", local.methods().join(", "));
    }
    let proxy = tokio::spawn(proxy::serve_with(listener, node_server, ready_rx, local));
    let health = tokio::spawn(child::wait_healthy(upstream, options.ready_timeout));
    tokio::pin!(health);
    let mut health_done = false;
    let mut signals = Signals::new();

    let code = loop {
        tokio::select! {
            status = node.wait() => {
                break match status {
                    Ok(status) => child::exit_code(status),
                    Err(error) => {
                        eprintln!("[coc-server] lost the Node server: {error}");
                        1
                    }
                };
            }
            healthy = &mut health, if !health_done => {
                health_done = true;
                if matches!(healthy, Ok(true)) {
                    let _ = ready_tx.send(Readiness::Ready);
                    eprintln!("[coc-server] ready: proxying to the Node server on {upstream}");
                    // The first RPC the front makes itself, typed by coc-api.
                    match rpc::get_server(upstream).await {
                        Ok(server) => eprintln!(
                            "[coc-server] Node server {} {} (identity {}, API {})",
                            server.name, server.version, server.identity, server.api_version
                        ),
                        Err(error) => eprintln!("[coc-server] ServerService/GetServer failed: {error}"),
                    }
                } else {
                    let _ = ready_tx.send(Readiness::Failed);
                    eprintln!(
                        "[coc-server] the Node server did not answer /api/health within {}s; stopping it",
                        options.ready_timeout.as_secs()
                    );
                    child::forward_signal(&mut node, child::SIGTERM);
                }
            }
            signal = signals.recv() => {
                child::forward_signal(&mut node, signal);
            }
        }
    };
    proxy.abort();
    if let Some((_, channel)) = internal {
        channel.abort();
    }
    code
}

/// Termination requests to forward to the child: SIGINT, SIGTERM and SIGHUP
/// on Unix, Ctrl+C on Windows.
struct Signals {
    #[cfg(unix)]
    streams: Vec<(i32, tokio::signal::unix::Signal)>,
}

impl Signals {
    fn new() -> Self {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            let streams = [libc::SIGINT, libc::SIGTERM, libc::SIGHUP]
                .into_iter()
                .filter_map(|n| signal(SignalKind::from_raw(n)).ok().map(|s| (n, s)))
                .collect();
            Self { streams }
        }
        #[cfg(not(unix))]
        Self {}
    }

    async fn recv(&mut self) -> i32 {
        #[cfg(unix)]
        {
            let futures = self.streams.iter_mut().map(|(n, s)| {
                let n = *n;
                Box::pin(async move {
                    s.recv().await;
                    n
                })
            });
            futures_select_all(futures).await
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
            child::SIGTERM
        }
    }
}

/// First of several futures to finish (pending forever when there are none).
#[cfg(unix)]
async fn futures_select_all<F: std::future::Future<Output = i32> + Unpin>(
    futures: impl Iterator<Item = F>,
) -> i32 {
    let mut futures: Vec<F> = futures.collect();
    std::future::poll_fn(move |cx| {
        for future in futures.iter_mut() {
            if let std::task::Poll::Ready(n) = std::pin::Pin::new(future).poll(cx) {
                return std::task::Poll::Ready(n);
            }
        }
        std::task::Poll::Pending
    })
    .await
}
