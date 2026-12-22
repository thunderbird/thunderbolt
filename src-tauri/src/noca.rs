/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Desktop-only bridge to NOCA's standalone computer controller. Do not route
//! its credentials or requests through the model, MCP proxy, or cloud backend.
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, Method, Url};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Mutex,
    time::Duration,
};

const MAX_RESPONSE: usize = 16 * 1024 * 1024;

#[derive(Clone)]
struct Connection {
    client: Client,
    origin: Url,
    token: String,
}

#[derive(Clone)]
struct Observation {
    id: String,
    lane: String,
    root: String,
    width: f64,
    height: f64,
    nodes: Vec<Value>,
    identity: Vec<Value>,
    complete: bool,
}

#[derive(Default)]
struct Session {
    generation: u64,
    connection: Option<Connection>,
    observation: Option<Observation>,
    roots: Vec<Value>,
}

#[derive(Default)]
pub struct NocaState {
    session: Mutex<Session>,
    // One controller operation at a time; concurrent model calls are refused,
    // not silently reordered. Disconnect revokes new calls immediately.
    operation: tokio::sync::Mutex<()>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Windows,
    Snapshot {
        root_id: String,
    },
    Screenshot {
        root_id: String,
    },
    RevalidateSnapshot {
        state_id: String,
        node_ref: String,
    },
    Press {
        state_id: String,
        node_ref: String,
    },
    SetText {
        state_id: String,
        node_ref: String,
        text: String,
    },
    Click {
        state_id: String,
        x: f64,
        y: f64,
    },
    Scroll {
        state_id: String,
        x: f64,
        y: f64,
        direction: Direction,
        amount: u32,
    },
    TypeText {
        state_id: String,
        text: String,
    },
    Key {
        state_id: String,
        key: String,
    },
}

#[derive(Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Up,
    Down,
    Left,
    Right,
}

fn local_origin(input: &str) -> Result<Url, String> {
    let url = Url::parse(input).map_err(|_| "Enter a valid local HTTPS controller URL.")?;
    let local = url.host_str().is_some_and(|host| {
        host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    });
    if url.scheme() != "https"
        || !local
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "NOCA must be an HTTPS loopback origin, such as https://localhost:8000.".into(),
        );
    }
    Ok(url)
}

fn valid_id(value: &str, prefix: &str) -> bool {
    value.starts_with(prefix)
        && value.len() >= prefix.len() + 4
        && value.len() <= 128
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

impl Connection {
    fn new(origin: &str, token: String, ca_pem: &str) -> Result<Self, String> {
        let origin = local_origin(origin)?;
        if token.is_empty() || token.len() > 8192 || token.chars().any(char::is_whitespace) {
            return Err("Enter the NOCA service bearer token without the Bearer prefix.".into());
        }
        if ca_pem.len() > 128 * 1024 {
            return Err("CA certificate is too large.".into());
        }
        let ca = reqwest::Certificate::from_pem(ca_pem.as_bytes())
            .map_err(|_| "Enter the controller's PEM CA certificate, not its private key.")?;
        let mut builder = Client::builder()
            .tls_built_in_root_certs(false)
            .add_root_certificate(ca)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(35));
        // Prevent a hosts-file or DNS override of the trusted localhost name.
        if origin.host_str() == Some("localhost") {
            builder = builder.resolve(
                "localhost",
                SocketAddr::from((
                    Ipv4Addr::LOCALHOST,
                    origin.port_or_known_default().unwrap_or(443),
                )),
            );
        }
        let client = builder
            .build()
            .map_err(|_| "Could not configure NOCA TLS trust.")?;
        Ok(Self {
            client,
            origin,
            token,
        })
    }

    async fn bytes(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
    ) -> Result<(String, Vec<u8>), String> {
        let url = self
            .origin
            .join(path)
            .map_err(|_| "Invalid controller route.")?;
        let mut request = self
            .client
            .request(method, url)
            .bearer_auth(&self.token)
            .query(query);
        if let Some(body) = body {
            request = request
                .header("Content-Type", "application/json")
                .body(serde_json::to_vec(&body).map_err(|_| "Invalid controller request.")?);
        }
        // Never include response bodies, tokens or arbitrary URLs in error logs.
        let mut response = request.send().await.map_err(|_| "NOCA request failed or timed out. An action may have run; observe the target before retrying.")?;
        if !response.status().is_success() {
            return Err(format!("NOCA returned HTTP {}. Check controller readiness or refresh the observation before retrying.", response.status().as_u16()));
        }
        let media_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .to_string();
        if response
            .content_length()
            .is_some_and(|n| n > MAX_RESPONSE as u64)
        {
            return Err("NOCA response exceeds the size limit.".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| "Incomplete NOCA response; observe again before taking another action.")?
        {
            if bytes.len() + chunk.len() > MAX_RESPONSE {
                return Err("NOCA response exceeds the size limit.".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok((media_type, bytes))
    }

    async fn json(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
    ) -> Result<Value, String> {
        let (_, bytes) = self.bytes(method, path, query, body).await?;
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| "NOCA returned an invalid JSON response.")?;
        if value.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(
                "NOCA refused the operation. Refresh state before taking another action.".into(),
            );
        }
        value
            .get("data")
            .cloned()
            .ok_or_else(|| "NOCA returned no data.".into())
    }
}

fn window_has_capability(roots: &[Value], id: &str, capability: &str) -> bool {
    valid_id(id, "root_")
        && roots.iter().any(|root| {
            root["root_id"].as_str() == Some(id)
                && root["kind"].as_str() == Some("window")
                && root["capabilities"]
                    .as_array()
                    .is_some_and(|caps| caps.iter().any(|cap| cap.as_str() == Some(capability)))
        })
}

fn observe(data: &Value, lane: &str, root: &str) -> Result<Observation, String> {
    let state = data
        .get("state")
        .ok_or("NOCA returned no retained observation.")?;
    let header = &state["header"];
    let id = header["state_id"]
        .as_str()
        .filter(|v| valid_id(v, "state_"))
        .ok_or("NOCA did not return a valid retained state ID.")?;
    if header["lane"].as_str() != Some(lane) || header["root_id"].as_str() != Some(root) {
        return Err("NOCA returned state for a different root or lane.".into());
    }
    let nodes = state["outline"].as_array().cloned().unwrap_or_default();
    let (width, height) = if lane == "visual" {
        let w = state["geometry"]["image_width_px"]
            .as_f64()
            .filter(|v| *v > 0.0)
            .ok_or("Missing screenshot width.")?;
        let h = state["geometry"]["image_height_px"]
            .as_f64()
            .filter(|v| *v > 0.0)
            .ok_or("Missing screenshot height.")?;
        (w, h)
    } else {
        (0.0, 0.0)
    };
    Ok(Observation {
        id: id.into(),
        lane: lane.into(),
        root: root.into(),
        width,
        height,
        nodes,
        identity: [
            "service_instance_id",
            "resource_key",
            "root_generation",
            "resource_epoch",
        ]
        .iter()
        .map(|field| header[*field].clone())
        .collect(),
        complete: state["truncation"]["truncated"].as_bool() == Some(false),
    })
}

/// Rebind only an explicitly named, unique control in an unchanged, complete outline
/// of the same resource generation. Never remap a stale numeric reference heuristically.
fn can_revalidate(old: &Observation, fresh: &Observation, node_ref: &str) -> bool {
    if old.lane != "semantic"
        || fresh.lane != "semantic"
        || old.root != fresh.root
        || !old.complete
        || !fresh.complete
        || old.id == fresh.id
        || old.identity.len() != 4
        || old.identity.iter().any(Value::is_null)
        || old.identity != fresh.identity
        || old.nodes != fresh.nodes
    {
        return false;
    }
    let Some(node) = old
        .nodes
        .iter()
        .find(|n| n["ref"].as_str() == Some(node_ref))
    else {
        return false;
    };
    let label = |n: &Value| {
        ["name", "description"].iter().find_map(|field| {
            let value = &n[*field];
            if value["status"].as_str() == Some("present")
                && value["truncated"].as_bool() == Some(false)
            {
                value["value"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
            } else {
                None
            }
        })
    };
    let Some(name) = label(node) else {
        return false;
    };
    node["enabled"].as_bool() == Some(true)
        && node["protected"].as_bool() == Some(false)
        && node["role"].as_str().is_some()
        && old
            .nodes
            .iter()
            .filter(|n| n["role"] == node["role"] && label(n).as_deref() == Some(name.as_str()))
            .count()
            == 1
}

async fn semantic_snapshot(connection: &Connection, root_id: &str) -> Result<Value, String> {
    connection.json(Method::POST,"/accessibility/snapshot",&[],Some(json!({"scope":{"type":"root","root_id":root_id},"view":"actionable","retain":true,"max_nodes":250,"max_depth":20,"name_limit":256,"description_limit":256,"value_limit":512}))).await
}

/// Confirm that controller metadata describes the exact image we present to the model.
fn verify_png(image: &Value, bytes: &[u8], observation: &Observation) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    if bytes.len() < 24
        || bytes.len() > MAX_RESPONSE
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || &bytes[12..16] != b"IHDR"
    {
        return Err("NOCA did not return a bounded PNG image.".into());
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    if f64::from(width) != observation.width
        || f64::from(height) != observation.height
        || image["media_type"].as_str() != Some("image/png")
        || image["decoded_bytes"].as_u64() != Some(bytes.len() as u64)
        || image["sha256"].as_str() != Some(hex::encode(Sha256::digest(bytes)).as_str())
    {
        return Err(
            "NOCA screenshot bytes did not match the retained observation metadata.".into(),
        );
    }
    Ok(())
}

fn action_request(
    operation: Operation,
    observation: Observation,
) -> Result<(&'static str, Value), String> {
    let semantic = |state_id: &str, node_ref: &str, act: &str| -> Result<(), String> {
        if observation.id != state_id || observation.lane != "semantic" {
            return Err("Take a new accessibility snapshot before acting.".into());
        }
        let allowed = observation.nodes.iter().any(|node| {
            node["ref"].as_str() == Some(node_ref)
                && node["protected"].as_bool() == Some(false)
                && node["enabled"].as_bool() == Some(true)
                && node["actions"]
                    .as_array()
                    .is_some_and(|actions| actions.iter().any(|a| a.as_str() == Some(act)))
        });
        if !allowed {
            return Err(
                "The retained node did not advertise this action or is protected/disabled.".into(),
            );
        }
        Ok(())
    };
    let visual = |state_id: &str| -> Result<(), String> {
        if observation.id != state_id || observation.lane != "visual" {
            return Err("Take a new screenshot before acting.".into());
        }
        Ok(())
    };
    let point = |x: f64, y: f64| -> Result<Value, String> {
        if !x.is_finite()
            || !y.is_finite()
            || x < 0.0
            || y < 0.0
            || x >= observation.width
            || y >= observation.height
        {
            return Err("Coordinates are outside the observed screenshot.".into());
        }
        Ok(json!({"point":{"space":"capture_px","x":x,"y":y}}))
    };
    let text_ok = |text: &str| -> Result<(), String> {
        if text.len() > 8192 || text.contains('\0') {
            Err("Text exceeds the supported input limit.".into())
        } else {
            Ok(())
        }
    };
    match operation {
        Operation::Press { state_id, node_ref } => {
            semantic(&state_id, &node_ref, "press")?;
            Ok((
                "/accessibility/action",
                json!({"state_id": state_id,"action":{"action":"press","target":{"ref":node_ref}}}),
            ))
        }
        Operation::SetText {
            state_id,
            node_ref,
            text,
        } => {
            semantic(&state_id, &node_ref, "set_text")?;
            text_ok(&text)?;
            Ok((
                "/accessibility/action",
                json!({"state_id":state_id,"action":{"action":"set_text","target":{"ref":node_ref},"text":text}}),
            ))
        }
        Operation::Click { state_id, x, y } => {
            visual(&state_id)?;
            Ok((
                "/mouse/click",
                json!({"state_id":state_id,"target":point(x,y)?}),
            ))
        }
        Operation::Scroll {
            state_id,
            x,
            y,
            direction,
            amount,
        } => {
            visual(&state_id)?;
            if !(1..=10000).contains(&amount) {
                return Err("Invalid scroll amount.".into());
            }
            Ok((
                "/mouse/scroll",
                json!({"state_id":state_id,"target":point(x,y)?,"direction":direction,"amount":amount}),
            ))
        }
        Operation::TypeText { state_id, text } => {
            visual(&state_id)?;
            text_ok(&text)?;
            Ok((
                "/keyboard/type",
                json!({"state_id":state_id,"target":{"focused":true},"text":text}),
            ))
        }
        Operation::Key { state_id, key } => {
            visual(&state_id)?;
            if key.is_empty()
                || key.len() > 32
                || !key
                    .bytes()
                    .all(|v| v.is_ascii_alphanumeric() || v == b'_' || v == b'-')
            {
                return Err("Invalid NOCA key name.".into());
            }
            Ok((
                "/keyboard/keyPress",
                json!({"state_id":state_id,"target":{"focused":true},"key":key}),
            ))
        }
        _ => Err("Expected a computer action.".into()),
    }
}

fn action_report(data: Value, root: &str) -> Value {
    // The controller's outer ok=true acknowledges a report, not the application outcome.
    let results = data["results"].as_array().map(|items| items.iter().map(|item| json!({
        "action":item["action"], "execution":item["execution"]["status"], "cleanup":item["cleanup"]["status"], "dispatched":item["dispatched"], "error_code":item["error"]["code"]
    })).collect::<Vec<_>>()).unwrap_or_default();
    json!({"root_id":root,"results":results,"stop_reason":data["stop_reason"],"message":"Dispatch is not proof of the intended effect. Take a new observation and check the result before claiming success or repeating an action."})
}

#[tauri::command]
pub async fn noca_connect(
    state: tauri::State<'_, NocaState>,
    origin: String,
    token: String,
    ca_pem: String,
) -> Result<u64, String> {
    let _operation = state
        .operation
        .try_lock()
        .map_err(|_| "A NOCA request is already running.")?;
    let connection = Connection::new(&origin, token, &ca_pem)?;
    let generation = {
        let mut s = state
            .session
            .lock()
            .map_err(|_| "NOCA connection unavailable.")?;
        s.generation += 1;
        s.connection = None;
        s.observation = None;
        s.roots.clear();
        s.generation
    };
    let health = connection
        .json(Method::GET, "/health/ready", &[], None)
        .await?;
    if health["ready"].as_bool() != Some(true) || health["cleanup_unknown"].as_bool() != Some(false)
    {
        return Err("NOCA is not ready. Check desktop permissions and controller health.".into());
    }
    let mut s = state
        .session
        .lock()
        .map_err(|_| "NOCA connection unavailable.")?;
    if s.generation != generation {
        return Err("NOCA connection was cancelled.".into());
    }
    s.connection = Some(connection);
    Ok(generation)
}

/// Reuse the files created by setup-local-noca.sh. No secret crosses IPC,
/// no arbitrary path/URL can be supplied, and no service is started automatically.
#[cfg(target_os = "macos")]
fn read_installed_credentials(home: &std::path::Path) -> Result<(String, String), String> {
    use std::{fs, io::Read, os::unix::fs::MetadataExt, path::Path};
    let error =
        "Could not read the installed NOCA credentials. Run the setup helper or connect manually.";
    let owner = fs::metadata(home).map_err(|_| error)?.uid();
    let root = home.join(".local/share/thunderbolt-noca/v0.0.1");
    let tls = root.join("tls");
    for path in [&root, &tls] {
        let meta = fs::symlink_metadata(path).map_err(|_| error)?;
        if !meta.is_dir() || meta.uid() != owner || meta.mode() & 0o022 != 0 {
            return Err(error.into());
        }
    }
    let read = |path: &Path, max: u64, secret: bool| -> Result<String, String> {
        let before = fs::symlink_metadata(path).map_err(|_| error)?;
        if !before.is_file()
            || before.uid() != owner
            || before.len() > max
            || before.mode() & (if secret { 0o077 } else { 0o022 }) != 0
        {
            return Err(error.into());
        }
        let file = fs::File::open(path).map_err(|_| error)?;
        let after = file.metadata().map_err(|_| error)?;
        if !after.is_file()
            || after.dev() != before.dev()
            || after.ino() != before.ino()
            || after.uid() != owner
            || after.mode() & (if secret { 0o077 } else { 0o022 }) != 0
        {
            return Err(error.into());
        }
        let mut content = String::new();
        file.take(max + 1)
            .read_to_string(&mut content)
            .map_err(|_| error)?;
        if content.len() as u64 > max {
            return Err(error.into());
        }
        Ok(content)
    };
    let entry = read(&root.join("service-auth-token"), 16 * 1024, true)?;
    let (token, scopes) = entry.trim_end().split_once('\t').ok_or(error)?;
    // The setup helper generates a 32-byte hex secret and the limited computer scopes.
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) || scopes.contains('\n')
       || scopes.trim() != "computer.observe.semantic,computer.observe.visual,computer.act.semantic,computer.act.visual" {
        return Err(error.into());
    }
    let ca = read(&tls.join("ca.pem"), 128 * 1024, false)?;
    Ok((token.to_owned(), ca))
}

#[tauri::command]
pub async fn noca_connect_installed(
    app: tauri::AppHandle,
    state: tauri::State<'_, NocaState>,
) -> Result<u64, String> {
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        let home = app
            .path()
            .home_dir()
            .map_err(|_| "Could not find the local NOCA installation.")?;
        let (token, ca_pem) = read_installed_credentials(&home)?;
        noca_connect(state, "https://localhost:8000".into(), token, ca_pem).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, state);
        Err("The setup helper's saved credentials are available on macOS. Connect manually on other platforms.".into())
    }
}

#[tauri::command]
pub fn noca_disconnect(state: tauri::State<'_, NocaState>) -> Result<(), String> {
    let mut s = state
        .session
        .lock()
        .map_err(|_| "NOCA connection unavailable.")?;
    s.generation += 1;
    s.connection = None;
    s.observation = None;
    s.roots.clear();
    Ok(())
}

#[tauri::command]
pub async fn noca_request(
    state: tauri::State<'_, NocaState>,
    generation: u64,
    operation: Operation,
) -> Result<Value, String> {
    let _operation = state
        .operation
        .try_lock()
        .map_err(|_| "A NOCA request is already running. Wait for its result.")?;
    let (connection, observation, roots) = {
        let mut s = state
            .session
            .lock()
            .map_err(|_| "NOCA connection unavailable.")?;
        if s.generation != generation {
            return Err("NOCA was disconnected or reconnected. Start a new turn.".into());
        }
        let connection = s
            .connection
            .clone()
            .ok_or("Connect NOCA in Preferences first.")?;
        // Even an unsuccessful mutation consumes the observation; never repeat against stale state.
        (connection, s.observation.take(), s.roots.clone())
    };
    let mut discovered = None;
    let (output, next) = match operation {
        Operation::Windows => {
            let data = connection
                .json(Method::GET, "/accessibility/windows", &[], None)
                .await?;
            let roots = data["roots"]
                .as_array()
                .ok_or("NOCA did not return window roots.")?;
            discovered = Some(
                roots
                    .iter()
                    .filter(|root| root["kind"].as_str() == Some("window"))
                    .cloned()
                    .collect::<Vec<_>>(),
            );
            (data, None)
        }
        Operation::Snapshot { root_id } => {
            if !window_has_capability(&roots, &root_id, "semantic_observe") {
                return Err(
                    "Discover a local window with semantic observation capability first.".into(),
                );
            }
            let data = semantic_snapshot(&connection, &root_id).await?;
            let snapshot = observe(&data, "semantic", &root_id)?;
            let nodes = snapshot
                .nodes
                .iter()
                .filter(|node| node["protected"].as_bool() == Some(false))
                .cloned()
                .collect::<Vec<_>>();
            (
                json!({"state_id":snapshot.id,"root_id":root_id,"nodes":nodes,"truncation":data["state"]["truncation"]}),
                Some(snapshot),
            )
        }
        Operation::RevalidateSnapshot { state_id, node_ref } => {
            let old = observation.ok_or("Take a fresh accessibility snapshot.")?;
            if old.id != state_id
                || old.lane != "semantic"
                || !window_has_capability(&roots, &old.root, "semantic_observe")
            {
                return Err("The original semantic observation is no longer available.".into());
            }
            let data = semantic_snapshot(&connection, &old.root).await?;
            let fresh = observe(&data, "semantic", &old.root)?;
            if !can_revalidate(&old, &fresh, &node_ref) {
                return Err("The approved accessibility target could not be revalidated. Inspect again and obtain a new approval.".into());
            }
            (
                json!({"state_id":fresh.id,"root_id":fresh.root}),
                Some(fresh),
            )
        }
        Operation::Screenshot { root_id } => {
            if !window_has_capability(&roots, &root_id, "visual_observe") {
                return Err(
                    "Discover a local window with visual observation capability first.".into(),
                );
            }
            let data = connection
                .json(
                    Method::GET,
                    "/screenshot/",
                    &[("root_id", &root_id), ("media_type", "image/png")],
                    None,
                )
                .await?;
            let snapshot = observe(&data, "visual", &root_id)?;
            let image = &data["state"]["image"];
            let bytes = if image["disposition"].as_str() == Some("inline") {
                let content = image["base64"]
                    .as_str()
                    .ok_or("NOCA screenshot is missing image bytes.")?;
                STANDARD
                    .decode(content)
                    .map_err(|_| "Invalid screenshot image encoding.")?
            } else {
                let artifact = image["artifact_id"]
                    .as_str()
                    .filter(|v| valid_id(v, "artifact_"))
                    .ok_or("NOCA screenshot is missing an artifact ID.")?;
                let (_, bytes) = connection
                    .bytes(Method::GET, &format!("/artifacts/{artifact}"), &[], None)
                    .await?;
                bytes
            };
            verify_png(image, &bytes, &snapshot)?;
            (
                json!({"state_id":snapshot.id,"root_id":root_id,"width":snapshot.width,"height":snapshot.height,"image":STANDARD.encode(bytes)}),
                Some(snapshot),
            )
        }
        action => {
            let observation = observation
                .ok_or("Take a fresh observation in this controller session before acting.")?;
            let root = observation.root.clone();
            let capability = if observation.lane == "semantic" {
                "semantic_action"
            } else {
                "visual_action"
            };
            if !window_has_capability(&roots, &root, capability) {
                return Err(
                    "The discovered window did not advertise this action capability.".into(),
                );
            }
            let (path, body) = action_request(action, observation)?;
            let data = connection.json(Method::POST, path, &[], Some(body)).await?;
            (action_report(data, &root), None)
        }
    };
    let mut s = state
        .session
        .lock()
        .map_err(|_| "NOCA connection unavailable.")?;
    if s.generation != generation || s.connection.is_none() {
        return Err("NOCA was disconnected while the request was running. Observe the target before retrying any action.".into());
    }
    s.observation = next;
    if let Some(roots) = discovered {
        s.roots = roots;
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    #[test]
    fn helper_credentials_are_read_only_from_private_regular_files() {
        use std::{
            fs,
            os::unix::fs::PermissionsExt,
            time::{SystemTime, UNIX_EPOCH},
        };
        let home = std::env::temp_dir().join(format!(
            "noca-credential-fixture-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(home.clone());
        let root = home.join(".local/share/thunderbolt-noca/v0.0.1");
        let tls = root.join("tls");
        fs::create_dir_all(&tls).unwrap();
        for path in [&root, &tls] {
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let token = root.join("service-auth-token");
        let certificate = tls.join("ca.pem");
        let secret = "a".repeat(64);
        fs::write(&token, format!("{secret}\tcomputer.observe.semantic,computer.observe.visual,computer.act.semantic,computer.act.visual\n")).unwrap();
        fs::set_permissions(&token, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(&certificate, "fixture CA").unwrap();
        fs::set_permissions(&certificate, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            read_installed_credentials(&home).unwrap(),
            (secret, "fixture CA".into())
        );
        fs::set_permissions(&token, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_installed_credentials(&home).is_err());
        fs::remove_file(&token).unwrap();
        std::os::unix::fs::symlink(&certificate, &token).unwrap();
        assert!(read_installed_credentials(&home).is_err());
    }

    #[test]
    fn loopback_https_only() {
        for input in [
            "https://localhost:8000",
            "https://127.0.0.1:8000",
            "https://[::1]:8000",
        ] {
            assert!(local_origin(input).is_ok());
        }
        for input in [
            "http://localhost:8000",
            "https://example.com",
            "https://localhost.example.com",
            "https://u:p@localhost",
            "https://localhost/a",
            "https://localhost/?next=foo",
            "https://localhost/#a",
        ] {
            assert!(local_origin(input).is_err(), "{input}");
        }
    }
    fn visual() -> Observation {
        Observation {
            id: "state_test".into(),
            lane: "visual".into(),
            root: "root_test".into(),
            width: 100.0,
            height: 50.0,
            nodes: vec![],
            identity: vec![],
            complete: false,
        }
    }
    #[test]
    fn click_requires_current_visual_state_and_in_bounds_coordinates() {
        let action = |id: &str, x| Operation::Click {
            state_id: id.into(),
            x,
            y: 20.0,
        };
        assert!(action_request(action("state_old", 5.0), visual()).is_err());
        assert!(action_request(action("state_test", 100.0), visual()).is_err());
        let (path, body) = action_request(action("state_test", 5.0), visual()).unwrap();
        assert_eq!(path, "/mouse/click");
        assert_eq!(body["target"]["point"]["space"], "capture_px");
    }
    #[test]
    fn semantic_actions_require_advertised_nonprotected_node() {
        let mut state = visual();
        state.lane = "semantic".into();
        state.nodes = vec![
            json!({"ref":"@e1","protected":false,"enabled":true,"actions":["press"]}),
            json!({"ref":"@e2","protected":true,"enabled":true,"actions":["press"]}),
        ];
        let press = |r: &str| Operation::Press {
            state_id: "state_test".into(),
            node_ref: r.into(),
        };
        assert!(action_request(press("@e1"), state.clone()).is_ok());
        assert!(action_request(press("@e2"), state.clone()).is_err());
        assert!(action_request(
            Operation::SetText {
                state_id: "state_test".into(),
                node_ref: "@e1".into(),
                text: "hello".into()
            },
            state
        )
        .is_err());
    }
    #[test]
    fn revalidation_requires_unchanged_unique_control_and_resource_identity() {
        let mut old = visual();
        old.lane = "semantic".into();
        old.complete = true;
        old.identity = vec![json!("service"), json!("resource"), json!(1), json!(2)];
        old.nodes = vec![
            json!({"ref":"@e1","role":"button","name":{"status":"present","truncated":false,"value":"New tab"},"protected":false,"enabled":true,"actions":["press"]}),
        ];
        let mut fresh = old.clone();
        fresh.id = "state_fresh".into();
        assert!(can_revalidate(&old, &fresh, "@e1"));
        fresh.identity[3] = json!(3);
        assert!(!can_revalidate(&old, &fresh, "@e1"));
        fresh.identity = old.identity.clone();
        fresh.nodes[0]["name"]["value"] = json!("Close tab");
        assert!(!can_revalidate(&old, &fresh, "@e1"));
        fresh.nodes = old.nodes.clone();
        fresh.complete = false;
        assert!(!can_revalidate(&old, &fresh, "@e1"));
        fresh.complete = true;
        let mut duplicate = old.nodes[0].clone();
        duplicate["ref"] = json!("@e2");
        old.nodes.push(duplicate.clone());
        fresh.nodes.push(duplicate);
        assert!(!can_revalidate(&old, &fresh, "@e1"));
    }

    #[test]
    fn only_discovered_windows_with_advertised_capabilities_are_allowed() {
        let roots = vec![
            json!({"kind":"window","root_id":"root_test","capabilities":["semantic_observe"]}),
            json!({"kind":"desktop","root_id":"root_desk","capabilities":["semantic_observe"]}),
        ];
        assert!(window_has_capability(
            &roots,
            "root_test",
            "semantic_observe"
        ));
        assert!(!window_has_capability(&roots, "root_test", "visual_action"));
        assert!(!window_has_capability(
            &roots,
            "root_desk",
            "semantic_observe"
        ));
        assert!(!window_has_capability(
            &roots,
            "root_fake",
            "semantic_observe"
        ));
    }

    #[test]
    fn screenshot_geometry_and_digest_must_match() {
        use sha2::{Digest, Sha256};
        let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        bytes.extend_from_slice(&100u32.to_be_bytes());
        bytes.extend_from_slice(&50u32.to_be_bytes());
        let metadata = json!({"media_type":"image/png","decoded_bytes":bytes.len(),"sha256":hex::encode(Sha256::digest(&bytes))});
        assert!(verify_png(&metadata, &bytes, &visual()).is_ok());
        bytes[23] = 51;
        assert!(verify_png(&metadata, &bytes, &visual()).is_err());
    }

    #[test]
    fn report_does_not_infer_success_from_http_report() {
        let report = action_report(
            json!({"results":[{"execution":{"status":"unknown"},"cleanup":{"status":"partial"}}]}),
            "root_test",
        );
        assert_eq!(report["results"][0]["execution"], "unknown");
        assert!(report["message"].as_str().unwrap().contains("not proof"));
    }
}
