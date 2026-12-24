//! Persistent host environment lease client for `runtimed`.
//!
//! Opens a `Handshake::EnvironmentHost` stream to the local `runtimed` socket.
//! While the stream remains open, the daemon applies the host's `conda_mode`
//! (`standalone` | `host_managed`) and `project_file_order` (`default` |
//! `conda_first`). Closing or dropping the registration ends the lease so
//! standalone `runtimed` falls back to `"standalone"` / `"default"`.

use std::path::Path;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};

use crate::client::ClientError;
use notebook_protocol::connection::{
    self, EnvironmentHostAck, EnvironmentHostCondaMode, EnvironmentHostProjectFileOrder, Handshake,
};

const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct EnvironmentHostOptions {
    pub conda_mode: EnvironmentHostCondaMode,
    pub project_file_order: EnvironmentHostProjectFileOrder,
}

pub struct EnvironmentHostRegistration {
    close_tx: mpsc::Sender<oneshot::Sender<Result<(), ClientError>>>,
    task: tokio::task::JoinHandle<()>,
}

impl EnvironmentHostRegistration {
    pub async fn open(
        socket_path: impl AsRef<Path>,
        options: EnvironmentHostOptions,
    ) -> Result<Option<Self>, ClientError> {
        #[cfg(unix)]
        let stream = tokio::net::UnixStream::connect(socket_path.as_ref())
            .await
            .map_err(ClientError::ConnectionFailed)?;
        #[cfg(windows)]
        let stream = connection::connect_named_pipe_client(socket_path.as_ref(), TIMEOUT)
            .await
            .map_err(ClientError::ConnectionFailed)?;
        Self::on_stream(stream, options).await
    }

    pub async fn on_stream<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
        mut stream: S,
        options: EnvironmentHostOptions,
    ) -> Result<Option<Self>, ClientError> {
        let handshake = Handshake::EnvironmentHost {
            conda_mode: options.conda_mode,
            project_file_order: options.project_file_order,
        };
        let ack = tokio::time::timeout(TIMEOUT, async {
            connection::send_preamble(&mut stream)
                .await
                .map_err(protocol_error)?;
            connection::send_json_frame(&mut stream, &handshake)
                .await
                .map_err(protocol_error)?;
            match connection::recv_json_frame::<_, EnvironmentHostAck>(&mut stream).await {
                Ok(Some(ack)) => Ok(Some(ack)),
                // Older daemons close the stream when `Handshake::EnvironmentHost`
                // fails to deserialize; treat EOF or connection reset as unsupported.
                Ok(None) => Ok(None),
                Err(err)
                    if err.downcast_ref::<std::io::Error>().is_some_and(|io| {
                        matches!(
                            io.kind(),
                            std::io::ErrorKind::UnexpectedEof
                                | std::io::ErrorKind::ConnectionReset
                                | std::io::ErrorKind::BrokenPipe
                        )
                    }) =>
                {
                    Ok(None)
                }
                Err(err) => Err(protocol_error(err)),
            }
        })
        .await
        .map_err(|_| ClientError::Timeout)??;

        let Some(ack) = ack else {
            return Ok(None);
        };
        if !ack.ok {
            return Ok(None);
        }

        let (close_tx, mut close_rx) = mpsc::channel::<oneshot::Sender<Result<(), ClientError>>>(1);
        let task = tokio::spawn(async move {
            let mut buf = [0u8; 64];
            let reply = tokio::select! {
                biased;
                reply = close_rx.recv() => reply,
                // Wait for daemon EOF if the daemon closes first.
                _ = async {
                    loop {
                        match stream.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {}
                        }
                    }
                } => None,
            };

            // Any byte asks the daemon to end the lease. `shutdown` alone is not
            // enough: Windows named pipes have no half-close to signal EOF with.
            let _ = stream.write_all(&[0]).await;
            let _ = stream.shutdown().await;
            // The daemon hangs up after it removes the lease.
            let released = tokio::time::timeout(TIMEOUT, async {
                loop {
                    match stream.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
            })
            .await;
            drop(stream);

            if let Some(reply) = reply {
                let _ = reply.send(released.map_err(|_| ClientError::Timeout));
            }
        });

        Ok(Some(Self { close_tx, task }))
    }

    /// End the lease and wait for the daemon to release it.
    ///
    /// Returns [`ClientError::Timeout`] when the daemon doesn't confirm. The
    /// stream is gone by then, so the daemon still drops the lease once it
    /// notices. Later and concurrent calls wait for the same close.
    pub async fn close(&self) -> Result<(), ClientError> {
        let (tx, rx) = oneshot::channel();
        if self.close_tx.send(tx).await.is_err() {
            return Ok(());
        }
        // The task drops queued replies when it ends, which is after the close.
        rx.await.unwrap_or(Ok(()))
    }
}

impl Drop for EnvironmentHostRegistration {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn protocol_error(error: impl std::fmt::Display) -> ClientError {
    ClientError::ProtocolError(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn open(client: tokio::io::DuplexStream) -> EnvironmentHostRegistration {
        EnvironmentHostRegistration::on_stream(client, EnvironmentHostOptions::default())
            .await
            .unwrap()
            .expect("lease accepted")
    }

    async fn accept(server: &mut tokio::io::DuplexStream) {
        connection::recv_preamble(server).await.unwrap();
        let _: Handshake = connection::recv_json_frame(server).await.unwrap().unwrap();
        connection::send_json_frame(server, &EnvironmentHostAck { ok: true })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn close_asks_with_a_byte_and_every_caller_waits_for_release() {
        let (client, mut server) = tokio::io::duplex(4096);
        let (asked_tx, asked) = oneshot::channel();
        let (release, released) = oneshot::channel::<()>();
        tokio::spawn(async move {
            accept(&mut server).await;
            let mut buf = [0u8; 1];
            asked_tx.send(server.read(&mut buf).await.unwrap()).unwrap();
            released.await.unwrap();
        });
        let registration = std::sync::Arc::new(open(client).await);
        let closes = [(); 2].map(|_| {
            let registration = registration.clone();
            tokio::spawn(async move { registration.close().await })
        });

        assert_eq!(asked.await.unwrap(), 1, "a byte, not EOF");
        tokio::task::yield_now().await;
        assert!(closes.iter().all(|close| !close.is_finished()));

        release.send(()).unwrap();
        for close in closes {
            close.await.unwrap().unwrap();
        }
        registration.close().await.unwrap();
    }
}
