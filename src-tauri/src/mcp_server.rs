/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Local, read-only MCP endpoint at `http://127.0.0.1:17430/mcp` (desktop only).
//!
//! Rust owns the socket, the bearer token and the on/off flag. Each authorized POST is handed to the
//! webview as an `mcp-request` event and answered through the `mcp_respond` command.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{self, ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tauri::{AppHandle, Emitter, State};

/// Fixed on purpose: clients store the URL, so a fallback port would break them silently.
pub const MCP_PORT: u16 = 17430;

const CONFIG_FILE: &str = "thunderbolt-mcp.json";
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const REPLY_TIMEOUT: Duration = Duration::from_secs(30);
const ACCEPT_POLL: Duration = Duration::from_millis(100);
/// Total time spent draining unread request bytes after a reply. Short: the client only needs
/// the answer to land before the close.
const DRAIN_TIMEOUT: Duration = Duration::from_millis(200);
/// Enough to swallow the tail of a rejected request without reading a whole 1 MiB body.
const MAX_DRAIN_BYTES: usize = 64 * 1024;
/// One thread per connection, so the cap bounds threads. Local clients open a handful at most.
const MAX_CONNECTIONS: usize = 32;
const REPLY_HEADERS: [&str; 3] = ["content-type", "cache-control", "mcp-protocol-version"];
const STRIPPED_HEADERS: [&str; 2] = ["authorization", "cookie"];

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum McpServerError {
    PortInUse,
    BindFailed,
}

#[derive(Serialize, Debug)]
pub struct McpStatus {
    enabled: bool,
    running: bool,
    port: u16,
    error: Option<McpServerError>,
    token: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct McpRequestEvent {
    id: String,
    headers: Vec<(String, String)>,
    body: String,
}

#[derive(Deserialize, Debug)]
pub struct McpResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

#[derive(Clone, Copy)]
struct ListenerConfig {
    port: u16,
    io_timeout: Duration,
    reply_timeout: Duration,
    max_connections: usize,
}

impl ListenerConfig {
    const PRODUCTION: Self = Self {
        port: MCP_PORT,
        io_timeout: IO_TIMEOUT,
        reply_timeout: REPLY_TIMEOUT,
        max_connections: MAX_CONNECTIONS,
    };
}

type Dispatch = Arc<dyn Fn(McpRequestEvent) + Send + Sync>;
type Pending = Mutex<HashMap<String, mpsc::Sender<McpResponse>>>;

/// Persisted device-local settings. A missing or corrupt file means disabled.
#[derive(Serialize, Deserialize, Default, Clone, Debug)]
struct McpConfig {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    token: String,
}

/// Loads the config, treating a missing, unreadable or corrupt file as disabled.
fn load_config(path: &std::path::Path) -> McpConfig {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == ErrorKind::NotFound => return McpConfig::default(),
        Err(error) => {
            eprintln!("Could not read the MCP config: {error}");
            return McpConfig::default();
        }
    };
    serde_json::from_str(&raw).unwrap_or_else(|error| {
        eprintln!("Ignoring a corrupt MCP config: {error}");
        McpConfig::default()
    })
}

/// Writes the config through a temp file (0600 on unix) and renames it into place.
fn save_config(path: &std::path::Path, config: &McpConfig) -> io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    // Removing first drops a stale file or symlink; `create_new` then refuses to follow one.
    match std::fs::remove_file(&tmp) {
        Err(error) if error.kind() != ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    file.write_all(serde_json::to_string(config)?.as_bytes())?;
    file.sync_all()?;
    std::fs::rename(&tmp, path)
}

/// A fresh 32-byte token from the OS RNG, base64url without padding.
fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("OS RNG unavailable");
    URL_SAFE_NO_PAD.encode(bytes)
}

fn generate_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("OS RNG unavailable");
    hex::encode(bytes)
}

// ---------------------------------------------------------------------------------------------
// HTTP listener
// ---------------------------------------------------------------------------------------------

/// A running listener. Dropping it stops the accept loop.
struct Running {
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
    accept: Option<JoinHandle<()>>,
    /// Open connections; the accept loop enforces the cap, tests read it.
    #[cfg_attr(not(test), allow(dead_code))]
    active: Arc<AtomicUsize>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.accept.take() {
            let _ = handle.join();
        }
    }
}

#[derive(Clone)]
struct Context {
    port: u16,
    cfg: ListenerConfig,
    token: Arc<RwLock<String>>,
    pending: Arc<Pending>,
    dispatch: Dispatch,
}

/// Decrements the active-connection counter when a connection thread ends.
struct ActiveGuard(Arc<AtomicUsize>);

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn start(
    cfg: ListenerConfig,
    token: Arc<RwLock<String>>,
    pending: Arc<Pending>,
    dispatch: Dispatch,
) -> Result<Running, McpServerError> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, cfg.port)).map_err(|error| {
        eprintln!("Could not bind the MCP port {}: {error}", cfg.port);
        match error.kind() {
            ErrorKind::AddrInUse => McpServerError::PortInUse,
            _ => McpServerError::BindFailed,
        }
    })?;
    let bind_failed = |error: io::Error| {
        eprintln!("Could not set up the MCP listener: {error}");
        McpServerError::BindFailed
    };
    let addr = listener.local_addr().map_err(bind_failed)?;
    listener.set_nonblocking(true).map_err(bind_failed)?;

    let stop = Arc::new(AtomicBool::new(false));
    let active = Arc::new(AtomicUsize::new(0));
    let ctx = Context {
        port: addr.port(),
        cfg,
        token,
        pending,
        dispatch,
    };
    let accept = {
        let stop = stop.clone();
        let active = active.clone();
        thread::Builder::new()
            .name("mcp-accept".into())
            .spawn(move || accept_loop(listener, ctx, stop, active))
            .map_err(bind_failed)?
    };
    Ok(Running {
        addr,
        stop,
        accept: Some(accept),
        active,
    })
}

fn accept_loop(
    listener: TcpListener,
    ctx: Context,
    stop: Arc<AtomicBool>,
    active: Arc<AtomicUsize>,
) {
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => {
                // Over the cap (or out of threads) the stream is dropped, which closes it.
                if active.fetch_add(1, Ordering::SeqCst) >= ctx.cfg.max_connections {
                    active.fetch_sub(1, Ordering::SeqCst);
                    continue;
                }
                let guard = ActiveGuard(active.clone());
                let ctx = ctx.clone();
                let spawned =
                    thread::Builder::new()
                        .name("mcp-connection".into())
                        .spawn(move || {
                            let _guard = guard;
                            handle_connection(stream, &ctx);
                        });
                if let Err(error) = spawned {
                    eprintln!("Could not start an MCP connection thread: {error}");
                }
            }
            Err(error) if error.kind() == ErrorKind::WouldBlock => thread::sleep(ACCEPT_POLL),
            Err(error) => {
                eprintln!("MCP accept failed: {error}");
                thread::sleep(ACCEPT_POLL);
            }
        }
    }
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl Reply {
    fn text(status: u16, extra: &[(&str, &str)], body: &str) -> Self {
        let mut headers = vec![(
            "Content-Type".to_string(),
            "text/plain; charset=utf-8".to_string(),
        )];
        headers.extend(extra.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        Self {
            status,
            headers,
            body: body.to_string(),
        }
    }

    fn gateway_timeout() -> Self {
        Self {
            status: 504,
            headers: vec![("Content-Type".to_string(), "application/json".to_string())],
            body: r#"{"jsonrpc":"2.0","error":{"code":-32001,"message":"Thunderbolt did not answer in time"},"id":null}"#
                .to_string(),
        }
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        501 => "Not Implemented",
        504 => "Gateway Timeout",
        _ => "Response",
    }
}

fn write_reply(stream: &mut TcpStream, reply: &Reply) -> io::Result<()> {
    let mut out = format!("HTTP/1.1 {} {}\r\n", reply.status, reason(reply.status));
    for (name, value) in &reply.headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        reply.body.len()
    ));
    stream.write_all(out.as_bytes())?;
    stream.write_all(reply.body.as_bytes())?;
    stream.flush()
}

/// Sends the reply, then drains unread request bytes (bounded in bytes and total time) so closing
/// the socket does not reset the connection before the client has read the answer.
fn finish(mut stream: TcpStream, reply: &Reply) {
    if write_reply(&mut stream, reply).is_err() {
        return;
    }
    let _ = stream.shutdown(Shutdown::Write);
    let deadline = Instant::now() + DRAIN_TIMEOUT;
    let mut sink = [0u8; 8192];
    let mut drained = 0usize;
    while drained < MAX_DRAIN_BYTES {
        match read_some(&mut stream, &mut sink, deadline) {
            Ok(0) | Err(_) => break,
            Ok(n) => drained += n,
        }
    }
}

/// Reads with a deadline shared by the whole request, so a trickling client cannot hold a thread.
fn read_some(stream: &mut TcpStream, buf: &mut [u8], deadline: Instant) -> io::Result<usize> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(ErrorKind::TimedOut.into());
    }
    stream.set_read_timeout(Some(remaining))?;
    stream.read(buf)
}

enum HeadError {
    TooLarge,
    Closed,
}

/// Reads up to the blank line. Returns the header text and any body bytes read past it.
fn read_head(stream: &mut TcpStream, deadline: Instant) -> Result<(String, Vec<u8>), HeadError> {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            if end > MAX_HEADER_BYTES {
                return Err(HeadError::TooLarge);
            }
            let head = String::from_utf8_lossy(&buf[..end]).into_owned();
            return Ok((head, buf[end + 4..].to_vec()));
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err(HeadError::TooLarge);
        }
        match read_some(stream, &mut chunk, deadline) {
            Ok(0) | Err(_) => return Err(HeadError::Closed),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    }
}

struct Head {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
}

fn parse_head(raw: &str) -> Option<Head> {
    let mut lines = raw.split("\r\n");
    let mut parts = lines.next()?.split(' ');
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    if parts.next()? != "HTTP/1.1" || parts.next().is_some() || method.is_empty() {
        return None;
    }
    let headers = lines
        .map(|line| {
            let (name, value) = line.split_once(':')?;
            Some((name.trim().to_string(), value.trim().to_string()))
        })
        .collect::<Option<Vec<_>>>()?;
    Some(Head {
        method,
        path,
        headers,
    })
}

impl Head {
    fn values<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a str> + 'a {
        self.headers
            .iter()
            .filter(move |(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    fn first<'a>(&'a self, name: &'a str) -> Option<&'a str> {
        self.values(name).next()
    }
}

/// Rejects DNS-rebinding and browser-originated requests: exactly one loopback Host, no Origin.
fn host_and_origin_ok(head: &Head, port: u16) -> bool {
    if head.first("origin").is_some() {
        return false;
    }
    let mut hosts = head.values("host");
    match (hosts.next(), hosts.next()) {
        (Some(host), None) => {
            host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}")
        }
        _ => false,
    }
}

fn bearer_ok(head: &Head, token: &RwLock<String>) -> bool {
    let Some(value) = head.first("authorization") else {
        return false;
    };
    let Some((scheme, presented)) = value.split_once(' ') else {
        return false;
    };
    let expected = token.read().unwrap_or_else(|e| e.into_inner());
    scheme.eq_ignore_ascii_case("bearer")
        && !expected.is_empty()
        && bool::from(presented.trim().as_bytes().ct_eq(expected.as_bytes()))
}

fn handle_connection(mut stream: TcpStream, ctx: &Context) {
    // Accepted sockets can inherit the listener's non-blocking mode.
    if stream.set_nonblocking(false).is_err()
        || stream.set_write_timeout(Some(ctx.cfg.io_timeout)).is_err()
    {
        return;
    }
    let deadline = Instant::now() + ctx.cfg.io_timeout;
    let (raw_head, leftover) = match read_head(&mut stream, deadline) {
        Ok(read) => read,
        Err(HeadError::TooLarge) => {
            return finish(stream, &Reply::text(431, &[], "Headers too large"))
        }
        Err(HeadError::Closed) => return,
    };
    let reply = route(&mut stream, ctx, &raw_head, leftover, deadline);
    finish(stream, &reply);
}

/// Applies the checks in order and, once everything passes, forwards the POST to the webview.
fn route(
    stream: &mut TcpStream,
    ctx: &Context,
    raw_head: &str,
    leftover: Vec<u8>,
    deadline: Instant,
) -> Reply {
    let Some(head) = parse_head(raw_head) else {
        return Reply::text(400, &[], "Malformed request");
    };
    if !host_and_origin_ok(&head, ctx.port) {
        return Reply::text(403, &[], "Forbidden");
    }
    if head.path != "/mcp" {
        return Reply::text(404, &[], "Not found");
    }
    if !bearer_ok(&head, &ctx.token) {
        return unauthorized();
    }
    if head.method != "POST" {
        return Reply::text(405, &[("Allow", "POST")], "Method not allowed");
    }
    if head.first("transfer-encoding").is_some() {
        return Reply::text(501, &[], "Transfer-Encoding is not supported");
    }
    let mut lengths = head.values("content-length");
    let length = match (lengths.next(), lengths.next()) {
        (None, _) => return Reply::text(411, &[], "Content-Length required"),
        (Some(value), None) => match parse_content_length(value) {
            Some(length) => length,
            None => return Reply::text(400, &[], "Invalid Content-Length"),
        },
        _ => return Reply::text(400, &[], "Duplicate Content-Length"),
    };
    if length > MAX_BODY_BYTES {
        return Reply::text(413, &[], "Body too large");
    }
    let Some(body) = read_body(stream, leftover, length, deadline) else {
        return Reply::text(400, &[], "Incomplete body");
    };
    let Ok(body) = String::from_utf8(body) else {
        return Reply::text(400, &[], "Body is not UTF-8");
    };
    forward(ctx, &head, body)
}

/// ASCII digits only: `usize::from_str` would also accept a leading `+`.
fn parse_content_length(value: &str) -> Option<usize> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

fn unauthorized() -> Reply {
    Reply::text(401, &[("WWW-Authenticate", "Bearer")], "Unauthorized")
}

fn read_body(
    stream: &mut TcpStream,
    mut body: Vec<u8>,
    length: usize,
    deadline: Instant,
) -> Option<Vec<u8>> {
    body.truncate(length);
    let mut chunk = [0u8; 8192];
    while body.len() < length {
        let want = chunk.len().min(length - body.len());
        match read_some(stream, &mut chunk[..want], deadline) {
            Ok(0) | Err(_) => return None,
            Ok(n) => body.extend_from_slice(&chunk[..n]),
        }
    }
    Some(body)
}

fn forward(ctx: &Context, head: &Head, body: String) -> Reply {
    let id = generate_id();
    let (tx, rx) = mpsc::channel();
    ctx.pending
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.clone(), tx);
    let headers = head
        .headers
        .iter()
        .filter(|(name, _)| {
            !STRIPPED_HEADERS
                .iter()
                .any(|s| name.eq_ignore_ascii_case(s))
        })
        .cloned()
        .collect();
    (ctx.dispatch)(McpRequestEvent {
        id: id.clone(),
        headers,
        body,
    });
    let result = rx.recv_timeout(ctx.cfg.reply_timeout);
    ctx.pending
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    match result {
        // Regenerating the token or disabling the server (which empties it) while the webview worked
        // revokes this request.
        Ok(_) if !bearer_ok(head, &ctx.token) => unauthorized(),
        Ok(response) => into_reply(response),
        Err(_) => Reply::gateway_timeout(),
    }
}

/// Keeps only the allowed headers, and drops any value that could split the response.
fn into_reply(response: McpResponse) -> Reply {
    let status = if (200..600).contains(&response.status) {
        response.status
    } else {
        500
    };
    let headers = response
        .headers
        .into_iter()
        .filter(|(name, value)| {
            REPLY_HEADERS.iter().any(|h| name.eq_ignore_ascii_case(h))
                && !value.contains(['\r', '\n'])
        })
        .collect();
    Reply {
        status,
        headers,
        body: response.body,
    }
}

/// Hands the webview's answer to the waiting connection. An unknown or expired id is an error.
fn respond(pending: &Pending, id: &str, response: McpResponse) -> Result<(), String> {
    let sender = pending
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(id)
        .ok_or_else(|| "Unknown or expired MCP request".to_string())?;
    sender
        .send(response)
        .map_err(|_| "The MCP request is no longer waiting".to_string())
}

// ---------------------------------------------------------------------------------------------
// State and commands
// ---------------------------------------------------------------------------------------------

struct Inner {
    config: McpConfig,
    path: Option<PathBuf>,
    running: Option<Running>,
    error: Option<McpServerError>,
}

pub struct McpServerState {
    inner: Mutex<Inner>,
    token: Arc<RwLock<String>>,
    pending: Arc<Pending>,
    cfg: ListenerConfig,
}

impl Default for McpServerState {
    fn default() -> Self {
        Self::with_listener(ListenerConfig::PRODUCTION)
    }
}

impl McpServerState {
    fn with_listener(cfg: ListenerConfig) -> Self {
        Self {
            inner: Mutex::new(Inner {
                config: McpConfig::default(),
                path: None,
                running: None,
                error: None,
            }),
            token: Arc::new(RwLock::new(String::new())),
            pending: Arc::new(Mutex::new(HashMap::new())),
            cfg,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set_token(&self, token: &str) {
        *self.token.write().unwrap_or_else(|e| e.into_inner()) = token.to_string();
    }

    /// Loads the persisted config and starts the listener when enabled. Never fails: a bind
    /// error lands in the status and the flag stays persisted for the next launch.
    pub fn init(&self, dir: PathBuf, dispatch: Dispatch) {
        let path = dir.join(CONFIG_FILE);
        let mut config = load_config(&path);
        let missing_token = config.enabled && config.token.is_empty();
        if missing_token {
            config.token = generate_token();
        }
        self.set_token(&config.token);
        let mut inner = self.lock();
        inner.path = Some(path);
        inner.config = config;
        if missing_token {
            if let Err(error) = Self::persist(&inner) {
                eprintln!("{error}");
            }
        }
        if inner.config.enabled {
            self.start_listener(&mut inner, dispatch);
        }
    }

    fn start_listener(&self, inner: &mut Inner, dispatch: Dispatch) {
        inner.error = None;
        match start(self.cfg, self.token.clone(), self.pending.clone(), dispatch) {
            Ok(running) => inner.running = Some(running),
            Err(error) => inner.error = Some(error),
        }
    }

    fn persist(inner: &Inner) -> Result<(), String> {
        let path = inner
            .path
            .as_ref()
            .ok_or("The MCP server is not initialized")?;
        save_config(path, &inner.config).map_err(|e| format!("Could not save the MCP config: {e}"))
    }

    fn status_of(&self, inner: &Inner) -> McpStatus {
        McpStatus {
            enabled: inner.config.enabled,
            running: inner.running.is_some(),
            port: inner
                .running
                .as_ref()
                .map_or(self.cfg.port, |r| r.addr.port()),
            error: inner.error,
            token: (inner.config.enabled && !inner.config.token.is_empty())
                .then(|| inner.config.token.clone()),
        }
    }

    fn status(&self) -> McpStatus {
        self.status_of(&self.lock())
    }

    fn set_enabled(&self, enabled: bool, dispatch: Dispatch) -> Result<McpStatus, String> {
        let mut inner = self.lock();
        let previous = inner.config.clone();
        inner.config.enabled = enabled;
        if enabled && inner.config.token.is_empty() {
            inner.config.token = generate_token();
        }
        if let Err(error) = Self::persist(&inner) {
            inner.config = previous;
            return Err(error);
        }
        // An empty token fails every bearer check, so a request in flight gets 401 on disable.
        self.set_token(if enabled { &inner.config.token } else { "" });
        if !enabled {
            inner.running = None;
            inner.error = None;
        } else if inner.running.is_none() {
            self.start_listener(&mut inner, dispatch);
        }
        Ok(self.status_of(&inner))
    }

    /// Replaces the token. The listener reads it per request, so the old one stops working at once.
    fn regenerate_token(&self) -> Result<McpStatus, String> {
        let mut inner = self.lock();
        let previous = std::mem::replace(&mut inner.config.token, generate_token());
        if let Err(error) = Self::persist(&inner) {
            inner.config.token = previous;
            return Err(error);
        }
        self.set_token(&inner.config.token);
        Ok(self.status_of(&inner))
    }
}

/// Production dispatcher: the webview answers through `mcp_respond`.
pub fn app_dispatch(app: AppHandle) -> Dispatch {
    Arc::new(move |event| {
        if let Err(error) = app.emit_to("main", "mcp-request", event) {
            eprintln!("Could not deliver an MCP request to the webview: {error}");
        }
    })
}

#[tauri::command]
pub fn mcp_server_status(state: State<'_, McpServerState>) -> McpStatus {
    state.status()
}

#[tauri::command]
pub fn mcp_server_set_enabled(
    app: AppHandle,
    state: State<'_, McpServerState>,
    enabled: bool,
) -> Result<McpStatus, String> {
    state.set_enabled(enabled, app_dispatch(app))
}

#[tauri::command]
pub fn mcp_server_regenerate_token(state: State<'_, McpServerState>) -> Result<McpStatus, String> {
    state.regenerate_token()
}

#[tauri::command]
pub fn mcp_respond(
    state: State<'_, McpServerState>,
    id: String,
    response: McpResponse,
) -> Result<(), String> {
    respond(&state.pending, &id, response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;

    const TOKEN: &str = "test-token";
    const SHORT: Duration = Duration::from_millis(200);

    #[derive(Clone, Copy)]
    enum Mode {
        Echo,
        Silent,
        Large,
    }

    struct Harness {
        running: Running,
        token: Arc<RwLock<String>>,
        pending: Arc<Pending>,
        events: Arc<Mutex<Vec<McpRequestEvent>>>,
    }

    impl Harness {
        fn port(&self) -> u16 {
            self.running.addr.port()
        }
    }

    fn dispatcher(
        pending: Arc<Pending>,
        events: Arc<Mutex<Vec<McpRequestEvent>>>,
        mode: Mode,
    ) -> Dispatch {
        Arc::new(move |event| {
            let id = event.id.clone();
            events.lock().unwrap().push(event);
            let body = match mode {
                Mode::Silent => return,
                Mode::Echo => "{}".to_string(),
                Mode::Large => "x".repeat(32 * 1024 * 1024),
            };
            let response = McpResponse {
                status: 200,
                headers: vec![
                    ("Content-Type".into(), "application/json".into()),
                    ("X-Leak".into(), "no".into()),
                ],
                body,
            };
            respond(&pending, &id, response).unwrap();
        })
    }

    fn cfg() -> ListenerConfig {
        ListenerConfig {
            port: 0,
            io_timeout: Duration::from_secs(5),
            reply_timeout: Duration::from_secs(5),
            max_connections: MAX_CONNECTIONS,
        }
    }

    fn harness_with(cfg: ListenerConfig, mode: Mode) -> Harness {
        let token = Arc::new(RwLock::new(TOKEN.to_string()));
        let pending: Arc<Pending> = Arc::new(Mutex::new(HashMap::new()));
        let events = Arc::new(Mutex::new(Vec::new()));
        let dispatch = dispatcher(pending.clone(), events.clone(), mode);
        let running = start(cfg, token.clone(), pending.clone(), dispatch).unwrap();
        Harness {
            running,
            token,
            pending,
            events,
        }
    }

    fn harness() -> Harness {
        harness_with(cfg(), Mode::Echo)
    }

    struct Response {
        status: u16,
        head: String,
        body: Vec<u8>,
    }

    fn read_response(stream: &mut TcpStream) -> Response {
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let mut raw = Vec::new();
        let _ = stream.read_to_end(&mut raw);
        let split = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .unwrap_or(raw.len());
        let head = String::from_utf8_lossy(&raw[..split]).to_string();
        let status = head
            .split(' ')
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let body = raw.get(split + 4..).unwrap_or_default().to_vec();
        Response { status, head, body }
    }

    fn send_raw(port: u16, bytes: &[u8]) -> Response {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        stream.write_all(bytes).unwrap();
        read_response(&mut stream)
    }

    fn request(port: u16, method: &str, path: &str, extra: &str, body: &[u8]) -> Response {
        let mut raw = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{extra}\r\n")
            .into_bytes();
        raw.extend_from_slice(body);
        send_raw(port, &raw)
    }

    fn authed_post(port: u16, body: &[u8]) -> Response {
        let extra = format!(
            "Authorization: Bearer {TOKEN}\r\nContent-Length: {}\r\n",
            body.len()
        );
        request(port, "POST", "/mcp", &extra, body)
    }

    fn auth() -> String {
        format!("Authorization: Bearer {TOKEN}\r\n")
    }

    #[test]
    fn forwards_an_authorized_post_and_filters_headers() {
        let h = harness();
        let response = authed_post(h.port(), b"{\"a\":1}");
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"{}");
        assert!(response
            .head
            .to_lowercase()
            .contains("content-type: application/json"));
        assert!(!response.head.to_lowercase().contains("x-leak"));
        assert!(h.pending.lock().unwrap().is_empty());
        let events = h.events.lock().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].body, "{\"a\":1}");
    }

    #[test]
    fn rejects_an_origin_header() {
        let h = harness();
        let port = h.port();
        for origin in [
            "http://evil.example",
            &format!("http://127.0.0.1:{port}"),
            "",
        ] {
            let extra = format!("{}Origin: {origin}\r\nContent-Length: 0\r\n", auth());
            assert_eq!(
                request(port, "POST", "/mcp", &extra, b"").status,
                403,
                "origin {origin:?}"
            );
        }
        assert!(h.events.lock().unwrap().is_empty());
    }

    #[test]
    fn rejects_a_wrong_missing_or_duplicate_host() {
        let h = harness();
        let port = h.port();
        let tail = format!("{}Content-Length: 0\r\n\r\n", auth());
        let wrong = format!("POST /mcp HTTP/1.1\r\nHost: example.com:{port}\r\n{tail}");
        let wrong_port = format!("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:1\r\n{tail}");
        let missing = format!("POST /mcp HTTP/1.1\r\n{tail}");
        let duplicate = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nHost: 127.0.0.1:{port}\r\n{tail}"
        );
        for raw in [wrong, wrong_port, missing, duplicate] {
            assert_eq!(send_raw(port, raw.as_bytes()).status, 403, "{raw}");
        }
        let localhost = format!("POST /mcp HTTP/1.1\r\nHost: localhost:{port}\r\n{tail}");
        assert_eq!(send_raw(port, localhost.as_bytes()).status, 200);
    }

    #[test]
    fn rejects_an_oversized_header_block() {
        let h = harness();
        let extra = format!(
            "{}X-Pad: {}\r\n",
            auth(),
            "a".repeat(MAX_HEADER_BYTES + 1024)
        );
        assert_eq!(request(h.port(), "POST", "/mcp", &extra, b"").status, 431);
    }

    #[test]
    fn rejects_a_wrong_path() {
        let h = harness();
        let extra = format!("{}Content-Length: 0\r\n", auth());
        assert_eq!(request(h.port(), "POST", "/other", &extra, b"").status, 404);
    }

    #[test]
    fn rejects_a_missing_or_wrong_bearer() {
        let h = harness();
        let port = h.port();
        let none = request(port, "POST", "/mcp", "Content-Length: 0\r\n", b"");
        assert_eq!(none.status, 401);
        assert!(none.head.contains("WWW-Authenticate: Bearer"));
        let wrong = request(
            port,
            "POST",
            "/mcp",
            "Authorization: Bearer nope\r\nContent-Length: 0\r\n",
            b"",
        );
        assert_eq!(wrong.status, 401);
        let basic = request(
            port,
            "POST",
            "/mcp",
            "Authorization: Basic dGVzdC10b2tlbg==\r\nContent-Length: 0\r\n",
            b"",
        );
        assert_eq!(basic.status, 401);
        assert!(h.events.lock().unwrap().is_empty());
    }

    #[test]
    fn a_new_token_revokes_the_old_one_at_once() {
        let h = harness();
        assert_eq!(authed_post(h.port(), b"{}").status, 200);
        *h.token.write().unwrap() = "rotated".to_string();
        assert_eq!(authed_post(h.port(), b"{}").status, 401);
        let extra = "Authorization: Bearer rotated\r\nContent-Length: 0\r\n";
        assert_eq!(request(h.port(), "POST", "/mcp", extra, b"").status, 200);
    }

    #[test]
    fn answers_405_without_dispatching_for_non_post_methods() {
        let h = harness();
        for method in ["GET", "DELETE", "PUT"] {
            let response = request(h.port(), method, "/mcp", &auth(), b"");
            assert_eq!(response.status, 405, "{method}");
            assert!(response.head.contains("Allow: POST"));
        }
        assert!(h.events.lock().unwrap().is_empty());
    }

    #[test]
    fn rejects_bad_framing() {
        let h = harness();
        let port = h.port();
        assert_eq!(request(port, "POST", "/mcp", &auth(), b"").status, 411);
        let chunked = format!("{}Transfer-Encoding: chunked\r\n", auth());
        assert_eq!(request(port, "POST", "/mcp", &chunked, b"").status, 501);
        let huge = format!("{}Content-Length: {}\r\n", auth(), MAX_BODY_BYTES + 1);
        assert_eq!(request(port, "POST", "/mcp", &huge, b"").status, 413);
        let invalid = format!("{}Content-Length: abc\r\n", auth());
        assert_eq!(request(port, "POST", "/mcp", &invalid, b"").status, 400);
        assert_eq!(authed_post(port, &[0xff, 0xfe, 0xfd]).status, 400);
        assert!(h.events.lock().unwrap().is_empty());
    }

    #[test]
    fn accepts_a_body_of_exactly_the_cap() {
        let h = harness();
        let body = vec![b'a'; MAX_BODY_BYTES];
        assert_eq!(authed_post(h.port(), &body).status, 200);
    }

    #[test]
    fn dispatched_headers_drop_authorization_and_cookie() {
        let h = harness();
        let extra = format!(
            "{}Cookie: a=b\r\nX-Keep: yes\r\nContent-Length: 0\r\n",
            auth()
        );
        assert_eq!(request(h.port(), "POST", "/mcp", &extra, b"").status, 200);
        let events = h.events.lock().unwrap();
        let names: Vec<String> = events[0]
            .headers
            .iter()
            .map(|(n, _)| n.to_lowercase())
            .collect();
        assert!(!names.contains(&"authorization".to_string()));
        assert!(!names.contains(&"cookie".to_string()));
        assert!(names.contains(&"x-keep".to_string()));
    }

    #[test]
    fn a_silent_webview_gets_504_and_the_pending_map_empties() {
        let h = harness_with(
            ListenerConfig {
                reply_timeout: SHORT,
                ..cfg()
            },
            Mode::Silent,
        );
        let response = authed_post(h.port(), b"{}");
        assert_eq!(response.status, 504);
        assert!(String::from_utf8_lossy(&response.body).contains("jsonrpc"));
        assert!(h.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn a_stalled_header_read_is_closed() {
        let h = harness_with(
            ListenerConfig {
                io_timeout: SHORT,
                ..cfg()
            },
            Mode::Echo,
        );
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, h.port())).unwrap();
        stream.write_all(b"POST /mcp HTTP/1.1\r\n").unwrap();
        let started = Instant::now();
        let response = read_response(&mut stream);
        assert!(response.body.is_empty() && response.status == 0);
        assert!(started.elapsed() < Duration::from_secs(3));
        wait_for(|| h.running.active.load(Ordering::SeqCst) == 0);
    }

    #[test]
    fn a_client_that_never_reads_frees_its_thread() {
        let h = harness_with(
            ListenerConfig {
                io_timeout: SHORT,
                ..cfg()
            },
            Mode::Large,
        );
        let body = b"{}";
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n{}Content-Length: {}\r\n\r\n",
            h.port(),
            auth(),
            body.len()
        );
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, h.port())).unwrap();
        stream.write_all(raw.as_bytes()).unwrap();
        stream.write_all(body).unwrap();
        wait_for(|| h.running.active.load(Ordering::SeqCst) == 0);
        drop(stream);
    }

    #[test]
    fn a_trickling_client_is_dropped_after_the_drain_deadline() {
        let h = harness();
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, h.port())).unwrap();
        // A 404 is answered at once, so the thread goes straight to the drain.
        let raw = format!("GET /x HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n", h.port());
        stream.write_all(raw.as_bytes()).unwrap();
        // The accept loop polls, so wait until the connection thread exists.
        wait_for(|| h.running.active.load(Ordering::SeqCst) == 1);
        let started = Instant::now();
        while h.running.active.load(Ordering::SeqCst) != 0 {
            assert!(
                started.elapsed() < Duration::from_secs(3),
                "drain never ended"
            );
            let _ = stream.write_all(b"x");
            thread::sleep(Duration::from_millis(20));
        }
        let elapsed = started.elapsed();
        assert!(
            elapsed >= Duration::from_millis(150),
            "dropped before the drain deadline: {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_millis(1000),
            "dropped long after the drain deadline: {elapsed:?}"
        );
    }

    #[test]
    fn connections_over_the_cap_are_closed() {
        let h = harness_with(
            ListenerConfig {
                max_connections: 2,
                ..cfg()
            },
            Mode::Echo,
        );
        // Idle connections hold their threads until the 5 s read deadline.
        let held: Vec<TcpStream> = (0..2)
            .map(|_| TcpStream::connect((Ipv4Addr::LOCALHOST, h.port())).unwrap())
            .collect();
        wait_for(|| h.running.active.load(Ordering::SeqCst) == 2);
        let response = authed_post(h.port(), b"{}");
        assert_eq!(
            response.status, 0,
            "the third connection must be closed unanswered"
        );
        assert_eq!(h.running.active.load(Ordering::SeqCst), 2);
        drop(held);
        wait_for(|| h.running.active.load(Ordering::SeqCst) == 0);
        assert_eq!(authed_post(h.port(), b"{}").status, 200);
    }

    #[test]
    fn rejects_a_signed_or_non_digit_content_length() {
        let h = harness();
        for value in ["+2", "-1", "0x2", "2 2", ""] {
            let extra = format!("{}Content-Length: {value}\r\n", auth());
            let response = request(h.port(), "POST", "/mcp", &extra, b"{}");
            assert_eq!(response.status, 400, "Content-Length: {value:?}");
        }
    }

    #[test]
    fn a_request_in_flight_when_the_token_changes_gets_401() {
        let h = harness_with(cfg(), Mode::Silent);
        let port = h.port();
        let client = thread::spawn(move || authed_post(port, b"{}"));
        wait_for(|| !h.events.lock().unwrap().is_empty());
        *h.token.write().unwrap() = "rotated".to_string();
        let id = h.events.lock().unwrap()[0].id.clone();
        let response = McpResponse {
            status: 200,
            headers: vec![],
            body: "{}".into(),
        };
        respond(&h.pending, &id, response).unwrap();
        assert_eq!(client.join().unwrap().status, 401);
    }

    #[test]
    fn a_request_in_flight_when_the_server_is_disabled_gets_401() {
        let dir = temp_dir();
        let events: Arc<Mutex<Vec<McpRequestEvent>>> = Arc::default();
        let sink = events.clone();
        let dispatch: Dispatch = Arc::new(move |event| sink.lock().unwrap().push(event));
        let state = McpServerState::with_listener(cfg());
        state.init(dir, dispatch.clone());
        let status = state.set_enabled(true, dispatch.clone()).unwrap();
        let (port, token) = (status.port, status.token.unwrap());
        let sent = token.clone();
        let client = thread::spawn(move || {
            let extra = format!("Authorization: Bearer {sent}\r\nContent-Length: 0\r\n");
            request(port, "POST", "/mcp", &extra, b"")
        });
        wait_for(|| !events.lock().unwrap().is_empty());
        state.set_enabled(false, dispatch.clone()).unwrap();
        let id = events.lock().unwrap()[0].id.clone();
        let response = McpResponse {
            status: 200,
            headers: vec![],
            body: "{}".into(),
        };
        respond(&state.pending, &id, response).unwrap();
        assert_eq!(client.join().unwrap().status, 401);
        let again = state.set_enabled(true, dispatch).unwrap();
        assert_eq!(again.token.unwrap(), token);
    }

    #[test]
    fn init_generates_a_token_for_an_enabled_config_without_one() {
        let dir = std::env::temp_dir().join(format!("thunderbolt-mcp-init-{}", generate_id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(CONFIG_FILE), r#"{"enabled":true}"#).unwrap();
        let state = McpServerState::with_listener(cfg());
        state.init(dir.clone(), Arc::new(|_| {}));
        let status = state.status();
        assert!(status.running);
        assert!(status.token.is_some_and(|t| !t.is_empty()));
        assert!(!load_config(&dir.join(CONFIG_FILE)).token.is_empty());
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn save_config_replaces_a_symlinked_tmp_file() {
        let dir = std::env::temp_dir().join(format!("thunderbolt-mcp-save-{}", generate_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("victim");
        std::fs::write(&target, "keep").unwrap();
        let path = dir.join(CONFIG_FILE);
        std::os::unix::fs::symlink(&target, path.with_extension("json.tmp")).unwrap();
        save_config(&path, &McpConfig::default()).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "keep");
        assert!(path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn wait_for(condition: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !condition() {
            assert!(Instant::now() < deadline, "condition not met in time");
            thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn binds_loopback_only() {
        let h = harness();
        assert_eq!(
            h.running.addr.ip(),
            std::net::IpAddr::V4(Ipv4Addr::LOCALHOST)
        );
    }

    #[test]
    fn a_taken_port_reports_port_in_use() {
        let h = harness();
        let taken = ListenerConfig {
            port: h.port(),
            ..cfg()
        };
        let pending: Arc<Pending> = Arc::new(Mutex::new(HashMap::new()));
        let dispatch: Dispatch = Arc::new(|_| {});
        let result = start(taken, h.token.clone(), pending, dispatch);
        assert!(matches!(result, Err(McpServerError::PortInUse)));
    }

    #[test]
    fn dropping_the_listener_frees_the_port() {
        let h = harness();
        let port = h.port();
        drop(h);
        assert!(TcpStream::connect_timeout(
            &SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
            Duration::from_millis(500)
        )
        .is_err());
    }

    #[test]
    fn respond_with_an_unknown_id_is_an_error() {
        let pending: Pending = Mutex::new(HashMap::new());
        let response = McpResponse {
            status: 200,
            headers: vec![],
            body: String::new(),
        };
        assert!(respond(&pending, "missing", response).is_err());
    }

    static DIR_COUNTER: AtomicU32 = AtomicU32::new(0);

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "thunderbolt-mcp-test-{}-{}",
            std::process::id(),
            DIR_COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_config_round_trips_and_is_private() {
        let dir = temp_dir();
        let path = dir.join(CONFIG_FILE);
        let config = McpConfig {
            enabled: true,
            token: "abc".into(),
        };
        save_config(&path, &config).unwrap();
        let loaded = load_config(&path);
        assert!(loaded.enabled);
        assert_eq!(loaded.token, "abc");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn a_corrupt_or_missing_config_loads_as_disabled() {
        let dir = temp_dir();
        let path = dir.join(CONFIG_FILE);
        assert!(!load_config(&path).enabled);
        std::fs::write(&path, "{not json").unwrap();
        let loaded = load_config(&path);
        assert!(!loaded.enabled && loaded.token.is_empty());
    }

    #[test]
    fn tokens_are_unique_base64url() {
        let (a, b) = (generate_token(), generate_token());
        assert_ne!(a, b);
        assert_eq!(a.len(), 43);
        assert!(a
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    }

    #[test]
    fn the_state_enables_regenerates_and_disables() {
        let dir = temp_dir();
        let state = McpServerState::with_listener(cfg());
        let dispatch: Dispatch = {
            let pending = state.pending.clone();
            Arc::new(move |event| {
                let response = McpResponse {
                    status: 200,
                    headers: vec![],
                    body: "{}".into(),
                };
                respond(&pending, &event.id, response).unwrap();
            })
        };
        state.init(dir.clone(), dispatch.clone());
        let status = state.status();
        assert!(!status.enabled && !status.running && status.token.is_none());

        let status = state.set_enabled(true, dispatch.clone()).unwrap();
        assert!(status.enabled && status.running && status.error.is_none());
        let old = status.token.clone().unwrap();
        let post = |token: &str| {
            let extra = format!("Authorization: Bearer {token}\r\nContent-Length: 0\r\n");
            request(status.port, "POST", "/mcp", &extra, b"").status
        };
        assert_eq!(post(&old), 200);

        let new = state.regenerate_token().unwrap().token.unwrap();
        assert_ne!(old, new);
        assert_eq!(post(&old), 401);
        assert_eq!(post(&new), 200);

        let off = state.set_enabled(false, dispatch.clone()).unwrap();
        assert!(!off.enabled && !off.running && off.token.is_none());

        let persisted = load_config(&dir.join(CONFIG_FILE));
        assert!(!persisted.enabled);
        assert_eq!(persisted.token, new);

        let again = state.set_enabled(true, dispatch).unwrap();
        assert_eq!(again.token.unwrap(), new);
    }

    #[test]
    fn a_taken_port_is_kept_in_the_status_and_the_flag_stays_on() {
        let blocker = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = blocker.local_addr().unwrap().port();
        let state = McpServerState::with_listener(ListenerConfig { port, ..cfg() });
        let dispatch: Dispatch = Arc::new(|_| {});
        state.init(temp_dir(), dispatch.clone());
        let status = state.set_enabled(true, dispatch).unwrap();
        assert!(status.enabled && !status.running);
        assert_eq!(status.error, Some(McpServerError::PortInUse));
        assert_eq!(status.port, port);
    }
}
