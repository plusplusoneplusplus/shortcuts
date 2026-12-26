//! Connections to the Node server. macOS keeps at most 128 of them waiting for
//! a program that is busy, however many the program asks for, and resets the
//! others. So only [`WAITING`] new ones at a time may wait for Node's first
//! word; the next ones are opened after it.

use std::future::Future;
use std::io::{Error, ErrorKind, IoSlice, Result};
use std::net::SocketAddr;
use std::pin::Pin;
use std::task::{ready, Context, Poll};
use std::time::Duration;

use hyper::rt::{Read, ReadBufCursor, Write};
use hyper::Uri;
use hyper_util::client::legacy::connect::{Connected, Connection};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio::sync::{oneshot, Semaphore};

const WAITING: usize = 64;
/// How long a connection counts as waiting. An answer can take longer: its call
/// may need others that Node answers first.
const PATIENCE: Duration = Duration::from_millis(250);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

static TURNS: Semaphore = Semaphore::const_new(WAITING);

/// A connection to the Node server.
pub struct NodeStream {
    stream: TokioIo<TcpStream>,
    /// Until Node has said something.
    waiting: Option<oneshot::Sender<()>>,
}

/// Connect to the Node server at `addr`, once it is this one's turn.
pub async fn connect(addr: SocketAddr) -> Result<NodeStream> {
    let turn = TURNS.acquire().await.map_err(Error::other)?;
    let stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| Error::new(ErrorKind::TimedOut, "connecting to Node took too long"))??;
    let _ = stream.set_nodelay(true);
    let (waiting, heard) = oneshot::channel();
    tokio::spawn(async move {
        let _turn = turn;
        let _ = tokio::time::timeout(PATIENCE, heard).await;
    });
    Ok(NodeStream { stream: TokioIo::new(stream), waiting: Some(waiting) })
}

/// [`connect`] for a `Client`, whose addresses are IPs with a port.
#[derive(Clone)]
pub struct NodeConnector;

impl tower_service::Service<Uri> for NodeConnector {
    type Response = NodeStream;
    type Error = Error;
    type Future = Pin<Box<dyn Future<Output = Result<NodeStream>> + Send>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, uri: Uri) -> Self::Future {
        let addr = uri.authority().and_then(|authority| authority.as_str().parse().ok());
        Box::pin(async move {
            let addr = addr.ok_or_else(|| Error::new(ErrorKind::InvalidInput, "no address"))?;
            connect(addr).await
        })
    }
}

impl Connection for NodeStream {
    fn connected(&self) -> Connected {
        self.stream.connected()
    }
}

impl Read for NodeStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: ReadBufCursor<'_>,
    ) -> Poll<Result<()>> {
        let read = ready!(Pin::new(&mut self.stream).poll_read(cx, buf));
        self.waiting = None;
        Poll::Ready(read)
    }
}

impl Write for NodeStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }

    fn is_write_vectored(&self) -> bool {
        self.stream.is_write_vectored()
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[IoSlice<'_>],
    ) -> Poll<Result<usize>> {
        Pin::new(&mut self.stream).poll_write_vectored(cx, bufs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// Calls that all come at once while Node is slow to answer the first word.
    #[tokio::test]
    async fn only_some_new_connections_wait_at_once() {
        static OPEN: AtomicUsize = AtomicUsize::new(0);
        static MOST: AtomicUsize = AtomicUsize::new(0);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                MOST.fetch_max(OPEN.fetch_add(1, SeqCst) + 1, SeqCst);
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    OPEN.fetch_sub(1, SeqCst);
                    let answer = b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok";
                    stream.write_all(answer).await.unwrap();
                    // The caller ends the connection.
                    let _ = stream.read_to_end(&mut Vec::new()).await;
                });
            }
        });
        let calls = (0..300).map(|_| {
            tokio::spawn(async move {
                let stream = connect(addr).await.unwrap();
                let (mut sender, conn) =
                    hyper::client::conn::http1::handshake(stream).await.unwrap();
                tokio::spawn(conn);
                let request = hyper::Request::new(http_body_util::Empty::<bytes::Bytes>::new());
                (sender.send_request(request).await.unwrap().status(), sender)
            })
        });
        for call in calls.collect::<Vec<_>>() {
            assert_eq!(call.await.unwrap().0, 200);
        }
        assert!((2..=WAITING).contains(&MOST.load(SeqCst)), "{MOST:?}");
    }

    /// A call that Node answers only after others does not hold them up.
    #[tokio::test]
    async fn a_long_wait_is_over_for_the_others() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mut silent = Vec::new();
        for _ in 0..WAITING + 1 {
            let opened = tokio::time::timeout(Duration::from_secs(5), connect(addr)).await;
            silent.push(opened.unwrap().unwrap());
        }
    }
}
