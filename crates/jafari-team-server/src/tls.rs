//! Built-in TLS (optional; the documented default is plain HTTP behind the
//! customer's reverse proxy).
//!
//! `JAFARI_TEAM_TLS_CERT` / `JAFARI_TEAM_TLS_KEY` name PEM files: the
//! certificate chain (leaf first) and its private key. rustls with the
//! aws-lc-rs provider, TLS 1.2 and 1.3 only, AEAD suites with forward secrecy
//! only, HTTP/1.1 only (as the plain listener). The files are read again on
//! `SIGHUP` and whenever their modification time changes (checked once a
//! minute): a renewed certificate is picked up without a restart. A file
//! that does not load (half-written, wrong key) is logged and the previous
//! certificate stays in use.
//!
//! The handshake runs in its own task with a deadline, so a client that
//! opens a connection and says nothing cannot hold up anyone else.

use std::net::SocketAddr;
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime};

use rustls::ServerConfig;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::server::TlsStream;

use crate::config::TlsFiles;

/// A client has this long to finish the TLS handshake.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// How often the files are checked for a change.
pub const RELOAD_POLL: Duration = Duration::from_secs(60);
/// Handshakes in flight at once; past this, new connections wait in the
/// kernel's accept queue.
const MAX_HANDSHAKES: usize = 512;

/// aws-lc-rs with only the suites we accept: ECDHE key exchange (TLS 1.2)
/// and AEAD ciphers (AES-GCM, ChaCha20-Poly1305).
pub fn provider() -> CryptoProvider {
    let mut p = rustls::crypto::aws_lc_rs::default_provider();
    p.cipher_suites.retain(|s| {
        let name = format!("{:?}", s.suite());
        let aead = name.contains("_GCM_") || name.contains("CHACHA20_POLY1305");
        let ok_kx = name.starts_with("TLS13_") || name.starts_with("TLS_ECDHE_");
        aead && ok_kx
    });
    p
}

/// Reads and checks a certificate chain and its key.
pub fn load(files: &TlsFiles, provider: &CryptoProvider) -> Result<Arc<CertifiedKey>, String> {
    let chain: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(&files.cert)
        .map_err(|e| format!("TLS certificate {}: {e}", files.cert.display()))?
        .collect::<Result<_, _>>()
        .map_err(|e| format!("TLS certificate {}: {e}", files.cert.display()))?;
    if chain.is_empty() {
        return Err(format!(
            "TLS certificate {}: no CERTIFICATE block",
            files.cert.display()
        ));
    }
    // Never echo key material: only the path and the kind of failure.
    let key = PrivateKeyDer::from_pem_file(&files.key)
        .map_err(|e| format!("TLS private key {}: {e}", files.key.display()))?;
    let certified = CertifiedKey::from_der(chain, key, provider)
        .map_err(|e| format!("TLS certificate and key do not go together: {e}"))?;
    Ok(Arc::new(certified))
}

/// The certificate in use; swapped whole on reload.
#[derive(Debug)]
pub struct Resolver {
    files: TlsFiles,
    provider: CryptoProvider,
    current: RwLock<Arc<CertifiedKey>>,
    stamp: RwLock<Option<(SystemTime, SystemTime)>>,
}

impl ResolvesServerCert for Resolver {
    fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        self.current.read().ok().map(|c| c.clone())
    }
}

fn stamp(files: &TlsFiles) -> Option<(SystemTime, SystemTime)> {
    let m = |p: &std::path::Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    Some((m(&files.cert)?, m(&files.key)?))
}

impl Resolver {
    /// Loads the files once; an error here stops the server from starting.
    pub fn new(files: TlsFiles) -> Result<Arc<Self>, String> {
        let provider = provider();
        let key = load(&files, &provider)?;
        Ok(Arc::new(Self {
            stamp: RwLock::new(stamp(&files)),
            files,
            provider,
            current: RwLock::new(key),
        }))
    }

    /// Reads the files again. `Ok(false)`: nothing changed (`force` reads
    /// anyway). On an error the previous certificate stays.
    pub fn reload(&self, force: bool) -> Result<bool, String> {
        let now = stamp(&self.files);
        let changed = self.stamp.read().map(|s| *s != now).unwrap_or(true);
        if !force && !changed {
            return Ok(false);
        }
        let key = load(&self.files, &self.provider)?;
        if let Ok(mut current) = self.current.write() {
            *current = key;
        }
        if let Ok(mut s) = self.stamp.write() {
            *s = now;
        }
        Ok(true)
    }

    /// The leaf certificate in use (tests, diagnostics).
    pub fn leaf(&self) -> Option<CertificateDer<'static>> {
        self.current
            .read()
            .ok()
            .and_then(|c| c.cert.first().cloned())
    }

    pub fn server_config(self: &Arc<Self>) -> Result<Arc<ServerConfig>, String> {
        let mut config = ServerConfig::builder_with_provider(Arc::new(self.provider.clone()))
            .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
            .map_err(|e| format!("TLS configuration: {e}"))?
            .with_no_client_auth()
            .with_cert_resolver(self.clone());
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Arc::new(config))
    }

    /// Reloads on `SIGHUP` and when a file's modification time changes.
    pub fn spawn_reloader(self: &Arc<Self>) {
        let me = self.clone();
        tokio::spawn(async move {
            #[cfg(unix)]
            let mut hup =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup()).ok();
            let mut tick = tokio::time::interval(RELOAD_POLL);
            tick.tick().await;
            loop {
                #[cfg(unix)]
                let forced = match hup.as_mut() {
                    Some(h) => tokio::select! {
                        _ = h.recv() => true,
                        _ = tick.tick() => false,
                    },
                    None => {
                        tick.tick().await;
                        false
                    }
                };
                #[cfg(not(unix))]
                let forced = {
                    tick.tick().await;
                    false
                };
                match me.reload(forced) {
                    Ok(true) => tracing::info!("TLS certificate reloaded"),
                    Ok(false) => {}
                    Err(error) => tracing::error!(
                        %error,
                        "TLS certificate not reloaded: the previous one stays in use"
                    ),
                }
            }
        });
    }
}

/// A TLS listener for `axum::serve`: accepts TCP, finishes handshakes in
/// separate tasks and hands over only completed connections.
#[derive(Debug)]
pub struct TlsListener {
    rx: mpsc::Receiver<(TlsStream<TcpStream>, SocketAddr)>,
    local: SocketAddr,
}

impl TlsListener {
    pub fn new(listener: TcpListener, config: Arc<ServerConfig>) -> std::io::Result<Self> {
        let local = listener.local_addr()?;
        let (tx, rx) = mpsc::channel(64);
        let acceptor = TlsAcceptor::from(config);
        let permits = Arc::new(tokio::sync::Semaphore::new(MAX_HANDSHAKES));
        tokio::spawn(async move {
            loop {
                let Ok(permit) = permits.clone().acquire_owned().await else {
                    return;
                };
                let (tcp, peer) = match listener.accept().await {
                    Ok(c) => c,
                    Err(error) => {
                        tracing::warn!(%error, "accept failed");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        continue;
                    }
                };
                if tx.is_closed() {
                    return;
                }
                let acceptor = acceptor.clone();
                let tx = tx.clone();
                tokio::spawn(async move {
                    let shaken =
                        tokio::time::timeout(HANDSHAKE_TIMEOUT, acceptor.accept(tcp)).await;
                    drop(permit);
                    match shaken {
                        Ok(Ok(stream)) => {
                            let _ = tx.send((stream, peer)).await;
                        }
                        // Scanners and plain-HTTP clients: not worth a line each.
                        Ok(Err(error)) => tracing::debug!(%error, %peer, "TLS handshake failed"),
                        Err(_) => tracing::debug!(%peer, "TLS handshake timed out"),
                    }
                });
            }
        });
        Ok(Self { rx, local })
    }
}

impl axum::serve::Listener for TlsListener {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.rx.recv().await {
            Some(conn) => conn,
            // The accept task ended (it never does while the listener
            // lives): park this future; graceful shutdown ends the server.
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        Ok(self.local)
    }
}

/// Makes the per-connection service for `axum::serve` over [`TlsListener`]:
/// the router with the peer address as `ConnectInfo`, exactly as the plain
/// listener's `into_make_service_with_connect_info` provides it.
#[derive(Clone, Debug)]
pub struct WithPeer(pub axum::Router);

impl<'a> tower::Service<axum::serve::IncomingStream<'a, TlsListener>> for WithPeer {
    type Response =
        axum::middleware::AddExtension<axum::Router, axum::extract::ConnectInfo<SocketAddr>>;
    type Error = std::convert::Infallible;
    type Future = std::future::Ready<Result<Self::Response, Self::Error>>;

    fn poll_ready(
        &mut self,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        std::task::Poll::Ready(Ok(()))
    }

    fn call(&mut self, incoming: axum::serve::IncomingStream<'a, TlsListener>) -> Self::Future {
        use tower::Layer;
        let peer = *incoming.remote_addr();
        std::future::ready(Ok(
            axum::Extension(axum::extract::ConnectInfo(peer)).layer(self.0.clone())
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_pair(dir: &std::path::Path, name: &str, host: &str) -> TlsFiles {
        let key = rcgen::KeyPair::generate().unwrap();
        let params = rcgen::CertificateParams::new(vec![host.to_owned()]).unwrap();
        let cert = params.self_signed(&key).unwrap();
        let files = TlsFiles {
            cert: dir.join(format!("{name}.crt")),
            key: dir.join(format!("{name}.key")),
        };
        std::fs::write(&files.cert, cert.pem()).unwrap();
        std::fs::write(&files.key, key.serialize_pem()).unwrap();
        files
    }

    #[test]
    fn only_modern_suites_and_versions() {
        let p = provider();
        assert!(!p.cipher_suites.is_empty());
        for s in &p.cipher_suites {
            let name = format!("{:?}", s.suite());
            assert!(name.contains("GCM") || name.contains("CHACHA20"), "{name}");
            assert!(
                !name.contains("CBC") && !name.starts_with("TLS_RSA_"),
                "{name}"
            );
        }
    }

    #[test]
    fn loads_checks_and_reloads() {
        let dir = tempfile::tempdir().unwrap();
        let files = write_pair(dir.path(), "a", "team.acme.test");
        let resolver = Resolver::new(files.clone()).unwrap();
        let first = resolver.leaf().unwrap();
        resolver.server_config().unwrap();
        assert!(
            !resolver.reload(false).unwrap(),
            "unchanged files are not read"
        );

        // A renewed certificate replaces the old one.
        let renewed = write_pair(dir.path(), "b", "team.acme.test");
        std::fs::copy(&renewed.cert, &files.cert).unwrap();
        std::fs::copy(&renewed.key, &files.key).unwrap();
        assert!(resolver.reload(true).unwrap());
        let second = resolver.leaf().unwrap();
        assert_ne!(first, second);

        // A key of another certificate is refused; the previous pair stays.
        let other = write_pair(dir.path(), "c", "team.acme.test");
        std::fs::copy(&other.key, &files.key).unwrap();
        let e = resolver.reload(true).unwrap_err();
        assert!(e.contains("do not go together"), "{e}");
        assert_eq!(resolver.leaf().unwrap(), second);

        // Garbage and missing files are refused at start-up, without
        // echoing what the file held.
        std::fs::write(&files.key, "-----BEGIN PRIVATE KEY-----\nsecretstuff\n").unwrap();
        let e = Resolver::new(files.clone()).unwrap_err();
        assert!(!e.contains("secretstuff"), "{e}");
        let missing = TlsFiles {
            cert: dir.path().join("none.crt"),
            key: dir.path().join("none.key"),
        };
        assert!(Resolver::new(missing).is_err());
    }

    #[tokio::test]
    async fn serves_https_with_connect_info() {
        use axum::routing::get;
        let dir = tempfile::tempdir().unwrap();
        let files = write_pair(dir.path(), "s", "localhost");
        let resolver = Resolver::new(files.clone()).unwrap();
        let config = resolver.server_config().unwrap();
        let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let listener = TlsListener::new(tcp, config).unwrap();
        let addr = axum::serve::Listener::local_addr(&listener).unwrap();
        let app = axum::Router::new().route(
            "/ip",
            get(
                |axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<SocketAddr>| async move {
                    peer.ip().to_string()
                },
            ),
        );
        let server = tokio::spawn(async move {
            axum::serve(listener, WithPeer(app)).await.unwrap();
        });

        // A client that trusts exactly this certificate.
        let mut roots = rustls::RootCertStore::empty();
        roots.add(resolver.leaf().unwrap()).unwrap();
        let client = rustls::ClientConfig::builder_with_provider(Arc::new(provider()))
            .with_protocol_versions(&[&rustls::version::TLS13])
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let connector = tokio_rustls::TlsConnector::from(Arc::new(client));
        let tcp = TcpStream::connect(addr).await.unwrap();
        let name = rustls::pki_types::ServerName::try_from("localhost").unwrap();
        let mut tls = connector.connect(name, tcp).await.unwrap();
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        tls.write_all(b"GET /ip HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut out = Vec::new();
        tls.read_to_end(&mut out).await.unwrap();
        let text = String::from_utf8_lossy(&out);
        assert!(text.starts_with("HTTP/1.1 200"), "{text}");
        assert!(text.ends_with("127.0.0.1"), "{text}");

        // A plain-HTTP request on the TLS port gets no answer and does not
        // block the listener.
        let mut plain = TcpStream::connect(addr).await.unwrap();
        plain.write_all(b"GET /ip HTTP/1.1\r\n\r\n").await.unwrap();
        let mut buf = [0u8; 64];
        let n = tokio::time::timeout(Duration::from_secs(5), plain.read(&mut buf))
            .await
            .unwrap()
            .unwrap_or(0);
        assert!(!String::from_utf8_lossy(&buf[..n]).contains("200"));
        server.abort();
    }
}
