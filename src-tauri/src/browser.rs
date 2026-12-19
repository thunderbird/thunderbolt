/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

use crate::platform_utils;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::webview::{
    DownloadEvent, NewWindowResponse, PageLoadEvent, PermissionResponse, PlatformWebview,
    WebviewBuilder,
};
use tauri::{
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, State, Url, Webview,
    WebviewUrl,
};

/// A destination reserved for a download that has not finished.
struct Reservation {
    url: String,
    path: PathBuf,
    /// Another download of this URL overlapped it, so which finish belongs to which is a guess: macOS reports a
    /// finished download by its URL alone. Once true it stays true, even for the one left after the other finished.
    shared_url: bool,
}

/// The most reservations kept, so one that is never released cannot grow the list without end.
const MAX_RESERVATIONS: usize = 64;

/// The downloads in flight across every tab, oldest first: their destinations are reserved so two requests never pick
/// the same name, and kept with their URL because macOS reports no path when a download finishes. It does report the
/// URL the download began with, redirects or not, so the URL matches the reservation exactly.
#[derive(Default)]
struct ActiveDownloads {
    started: Mutex<Vec<Reservation>>,
}

impl ActiveDownloads {
    /// Picks and reserves a destination for `url` in one step, so a concurrent request cannot take the same one.
    fn reserve(&self, url: &Url, folder: &Path, suggested: &Path) -> Option<PathBuf> {
        let mut started = self.started.lock().ok()?;
        let path = download_destination(folder, suggested, |path| {
            started.iter().any(|reserved| reserved.path == path)
        })?;
        let shared_url = started.iter().any(|reserved| reserved.url == url.as_str());
        for reserved in started
            .iter_mut()
            .filter(|reserved| reserved.url == url.as_str())
        {
            reserved.shared_url = true;
        }
        if started.len() >= MAX_RESERVATIONS {
            started.remove(0);
        }
        started.push(Reservation {
            url: url.to_string(),
            path: path.clone(),
            shared_url,
        });
        Some(path)
    }

    /// Frees the destination reserved for a finished download, so a reservation never outlives it. The engine's own
    /// `path` is exact where it gives one. Otherwise the download is matched by URL, and is only surely that download's
    /// file when no other download of the URL overlapped it. A URL nothing matches is only guessed at when it is the
    /// one download running; otherwise nothing is freed, as another download's name must stay taken while the engine
    /// is still writing it.
    fn release(&self, url: &Url, path: Option<&Path>) -> Option<Released> {
        let mut started = self.started.lock().ok()?;
        let (index, certain) =
            match path.and_then(|path| started.iter().position(|reserved| reserved.path == path)) {
                Some(index) => (index, true),
                None => match started
                    .iter()
                    .position(|reserved| reserved.url == url.as_str())
                {
                    Some(index) => (index, !started[index].shared_url),
                    None if started.len() == 1 => (0, false),
                    None => return None,
                },
            };
        Some(Released {
            path: started.remove(index).path,
            certain,
        })
    }

    /// Every destination still reserved.
    fn outstanding(&self) -> Vec<PathBuf> {
        self.started
            .lock()
            .map(|started| {
                started
                    .iter()
                    .map(|reserved| reserved.path.clone())
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// A destination freed when its download finished, and whether it is surely that download's file.
struct Released {
    path: PathBuf,
    certain: bool,
}

#[derive(Default)]
pub struct BrowserRegistry {
    downloads: ActiveDownloads,
    entries: Mutex<HashMap<String, Arc<Mutex<BrowserMetadata>>>>,
    creation: tokio::sync::Mutex<()>,
    document_generation: AtomicU64,
}

/// How a download this tab started ended, as the panel reports it.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadOutcome {
    /// Counts up per tab, so the app reports each outcome once however often it reads the state.
    id: u64,
    /// The address that was downloaded.
    url: String,
    /// The saved file's name.
    name: String,
    saved: bool,
    /// It began before the page finished loading: the address itself was a file, which loading it again would fetch again.
    from_load: bool,
    /// Which of the tab's navigations it ended on, so the app can stop reporting it once the tab moves on.
    navigation: u64,
}

#[derive(Default)]
struct BrowserMetadata {
    document_generation: u64,
    url: String,
    title: String,
    is_loading: bool,
    /// The page tried to download a file, which browser tabs deny; cleared by the next navigation.
    download_blocked: bool,
    /// The most recent downloads this tab finished, oldest first, for the app to report.
    downloads: Vec<DownloadOutcome>,
    /// A secret only this tab's injected link script knows, so a page cannot ask the app to open tabs for it.
    link_nonce: String,
    /// A document has finished loading, so a later download came from something the user did on the page.
    loaded_once: bool,
    /// Counts the tab's navigations, so a result that belongs to an earlier page can be told from a current one.
    navigations: u64,
    /// The page is shown inline in the chat, where there are no navigation controls: a clicked link opens in the
    /// browser panel instead of replacing the page.
    inline_links: bool,
    /// An artifact is a fixed, offline document: it is never navigated and never shares the browser profile.
    artifact: bool,
    control_lock: Arc<tokio::sync::Mutex<()>>,
    operations: Arc<crate::browser_operation::BrowserOperations>,
}

/// How many finished downloads a tab keeps for the app to read.
const KEPT_DOWNLOADS: usize = 8;

impl BrowserMetadata {
    fn record_download(&mut self, url: String, name: String, saved: bool) {
        let id = self.downloads.last().map_or(1, |last| last.id + 1);
        let from_load = !self.loaded_once;
        self.downloads.push(DownloadOutcome {
            id,
            url,
            name,
            saved,
            from_load,
            navigation: self.navigations,
        });
        if self.downloads.len() > KEPT_DOWNLOADS {
            self.downloads.remove(0);
        }
    }

    fn artifact_loaded(&mut self, event: PageLoadEvent) {
        self.is_loading = matches!(event, PageLoadEvent::Started);
        if self.is_loading {
            self.operations.cancel_all();
        }
    }

    fn page_loaded(&mut self, url: &Url, event: PageLoadEvent) {
        self.url = url.to_string();
        self.is_loading = matches!(event, PageLoadEvent::Started);
        self.loaded_once |= event == PageLoadEvent::Finished;
        if self.is_loading {
            self.navigations += 1;
            self.download_blocked = false;
            // Prepared coordinates and element references belong to the previous document.
            self.operations.cancel_all();
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserState {
    url: String,
    title: String,
    favicon_urls: Vec<String>,
    is_loading: bool,
    download_blocked: bool,
    downloads: Vec<DownloadOutcome>,
    navigation: u64,
    can_go_back: bool,
    can_go_forward: bool,
}

#[derive(Clone, Serialize)]
struct BrowserNewTab {
    label: String,
    url: String,
}

#[derive(Clone, Copy, Deserialize)]
pub struct BrowserBounds {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

impl BrowserBounds {
    pub(crate) fn is_valid(&self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|value| value.is_finite())
            && self.width > 0.0
            && self.height > 0.0
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrowserAction {
    Back,
    Forward,
    Reload,
    Stop,
}

/// What a page's address reads as while it is a fixed document rather than a site.
const ARTIFACT_URL: &str = "about:srcdoc";
/// Not exactly `about:blank`: WebKit sends no navigation callbacks for the initial empty document, and wry holds every
/// `eval` until the first one, so the host could never read an artifact.
const ARTIFACT_DOCUMENT_URL: &str = "about:blank?artifact";

fn allowed_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
}

fn parse_url(url: &str) -> Result<Url, String> {
    let parsed = Url::parse(url).map_err(|error| error.to_string())?;
    if !allowed_url(&parsed) {
        return Err("Browser navigation requires an HTTP or HTTPS URL".into());
    }
    Ok(parsed)
}

/// A script that hands a user's click on a web link to the app instead of following it, by navigating to a sentinel
/// URL that carries `nonce`. Only a trusted click on a plain link counts: not a script's click, a modifier click, a
/// download link or a same-page anchor, and not one a page handler already used (it listens in the bubble phase, after
/// the page and the element picker). The nonce lives in this closure, so a page cannot forge the hand-off, and the
/// built-ins it calls are taken before `before` runs (an artifact's document, whose own scripts would otherwise get to
/// patch them first) and called through those copies, so a page cannot reach the handler by wrapping them. Only a
/// real click can run it.
/// `always` links always go out (an artifact); otherwise only while `__tbInlineLinks` is set (an inline website).
fn link_script(nonce: &str, always: bool, before: &str) -> String {
    format!(
        r#"(function () {{
  var NONCE = "{nonce}";
  var ALWAYS = {always};
  var apply = Reflect.apply;
  var add = EventTarget.prototype.addEventListener;
  var closest = Element.prototype.closest;
  var getAttribute = Element.prototype.getAttribute;
  var hasAttribute = Element.prototype.hasAttribute;
  var preventDefault = Event.prototype.preventDefault;
  var hrefOf = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'href').get;
  var protocolOf = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'protocol').get;
  var encode = encodeURIComponent;
  var doc = document;
  {before}
  if (window.top !== window) {{ return; }}
  apply(add, doc, ['click', function (e) {{
    if (!(ALWAYS || window.__tbInlineLinks) || !e.isTrusted || e.defaultPrevented || e.button !== 0) {{ return; }}
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {{ return; }}
    try {{
      var a = apply(closest, e.target, ['a[href]']);
      if (!a || apply(hasAttribute, a, ['download'])) {{ return; }}
      var protocol = apply(protocolOf, a, []);
      if (protocol !== 'http:' && protocol !== 'https:') {{ return; }}
      if ((apply(getAttribute, a, ['href']) || '')[0] === '#') {{ return; }}
      var href = apply(hrefOf, a, []);
      apply(preventDefault, e, []);
      window.location.href = 'about:blank?thunderbolt-open=' + encode(href) + '&k=' + NONCE;
    }} catch (_) {{}}
  }}, false]);
}})();"#
    )
}

/// The longest link a page may hand to the app.
const MAX_LINK_BYTES: usize = 2048;

/// A random secret for one tab. `RandomState` is keyed from the OS, so a page cannot predict it.
fn new_link_nonce() -> String {
    use std::hash::{BuildHasher, Hasher};
    let state = std::collections::hash_map::RandomState::new();
    let mut high = state.build_hasher();
    high.write_u8(1);
    let mut low = state.build_hasher();
    low.write_u8(2);
    format!("{:016x}{:016x}", high.finish(), low.finish())
}

/// Tells the page's script whether a clicked link should open in the browser panel.
fn set_inline_links(webview: &Webview, enabled: bool) {
    if let Err(error) = webview.eval(format!("window.__tbInlineLinks = {enabled};")) {
        eprintln!("Could not update inline links: {error}");
    }
}

/// Shows a tab's links in the browser panel (`true`, while the page is inline in the chat) or follows them in place.
#[tauri::command]
pub async fn browser_set_inline_links(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
    label: String,
    enabled: bool,
) -> Result<(), String> {
    let browser = browser(&webview, &label)?;
    reject_artifact(&registry, &label)?;
    metadata(&registry, &label)?
        .lock()
        .map_err(|error| error.to_string())?
        .inline_links = enabled;
    set_inline_links(&browser, enabled);
    Ok(())
}

/// The link a tab's script handed over, if `url` is its sentinel carrying this tab's `nonce`. Anything else shaped
/// like the sentinel is not a link the user chose, so it is swallowed rather than opened.
fn link_target(url: &Url, nonce: &str) -> Option<Url> {
    if url.scheme() != "about" || url.path() != "blank" {
        return None;
    }
    let pair = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    if pair("k")? != nonce {
        return None;
    }
    let target = pair("thunderbolt-open")?;
    if target.len() > MAX_LINK_BYTES {
        return None;
    }
    Url::parse(&target).ok().filter(allowed_url)
}

/// Where a browser tab's download goes: the Downloads folder, under the name the engine suggested, never over an
/// existing file or one `reserved` for a download in flight. `None` when the engine's name is not a plain file name
/// or every numbered name is taken.
fn download_destination(
    folder: &Path,
    suggested: &Path,
    reserved: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let name = suggested.file_name()?.to_str()?;
    if !platform_utils::is_plain_basename(name) {
        return None;
    }
    (0..20)
        .map(|attempt| folder.join(platform_utils::with_suffix(name, attempt)))
        .find(|path| !path.exists() && !reserved(path))
}

/// Browser tabs save into Downloads. An artifact is a fixed, offline document, so it never writes files.
fn start_download(webview: &Webview, artifact: bool, url: &Url, destination: &mut PathBuf) -> bool {
    if artifact {
        return false;
    }
    let registry = webview.state::<BrowserRegistry>();
    let Some(path) = platform_utils::downloads_folder(webview.app_handle())
        .ok()
        .and_then(|folder| registry.downloads.reserve(url, &folder, destination))
    else {
        return false;
    };
    *destination = path;
    true
}

/// What to call a download whose file cannot be told apart from a concurrent download of the same address: the last
/// segment of its address, or its host.
fn download_label(url: &Url) -> Option<String> {
    url.path_segments()
        .and_then(|mut segments| segments.next_back())
        .filter(|segment| !segment.is_empty())
        .map(str::to_owned)
        .or_else(|| url.host_str().map(str::to_owned))
}

/// Marks a finished download as coming from the internet, as browsers do. A failed download, or one that cannot be
/// marked, is removed so nothing unmarked is left in Downloads, but only when `certain` the path is this download's:
/// on macOS it is matched by URL, so an ambiguous match must not delete a file that finished. Returns whether it was
/// kept.
fn finish_download(path: &Path, success: bool, certain: bool) -> bool {
    if success && platform_utils::mark_from_internet(path).is_ok() {
        return true;
    }
    if !certain {
        // Mark rather than delete: whichever file this was, it must not stay unmarked.
        let _ = platform_utils::mark_from_internet(path);
        return false;
    }
    if let Err(error) = std::fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            eprintln!("Could not remove {}: {error}", path.display());
        }
    }
    false
}

/// Asks the app to open `url` in a managed tab beside the one labeled `label`.
fn open_in_tab(app: &AppHandle, label: &str, url: Url) {
    let tab = BrowserNewTab {
        label: label.to_owned(),
        url: url.into(),
    };
    if let Err(error) = app.emit_to(EventTarget::webview("main"), "browser-new-tab", tab) {
        eprintln!("Could not open browser tab: {error}");
    }
}

/// The minimum gap between two links an artifact opens, so a script cannot flood the tab strip.
const ARTIFACT_LINK_INTERVAL: Duration = Duration::from_secs(1);

/// Whether an artifact may open a link now, recording the time if so.
fn artifact_link_ready(last_opened: &Mutex<Option<Instant>>) -> bool {
    let Ok(mut last) = last_opened.lock() else {
        return false;
    };
    let ready = last.is_none_or(|opened| opened.elapsed() >= ARTIFACT_LINK_INTERVAL);
    if ready {
        *last = Some(Instant::now());
    }
    ready
}

fn allowed_navigation(url: &Url) -> bool {
    url.as_str() == "about:blank" || allowed_url(url)
}

fn parse_initial_url(url: &str) -> Result<Url, String> {
    if url == "about:blank" {
        return Url::parse(url).map_err(|error| error.to_string());
    }
    parse_url(url)
}

fn authorized_labels(caller: &str, window: &str, label: &str) -> bool {
    caller == "main"
        && window == "main"
        && label
            .strip_prefix("sidebar-webview-")
            .is_some_and(|suffix| !suffix.is_empty())
        && label
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

pub(crate) fn authorize(caller: &Webview, label: &str) -> Result<(), String> {
    if !authorized_labels(caller.label(), caller.window().label(), label) {
        return Err("Browser commands are restricted to the main app webview".into());
    }
    Ok(())
}

pub(crate) fn browser(caller: &Webview, label: &str) -> Result<Webview, String> {
    authorize(caller, label)?;
    caller
        .get_webview(label)
        .filter(|webview| webview.window().label() == "main")
        .ok_or_else(|| "Browser webview is closed".into())
}

/// A tab's action queue is owned by its registry entry and disappears when it closes.
pub(crate) fn control_lock(
    registry: &BrowserRegistry,
    label: &str,
) -> Result<Arc<tokio::sync::Mutex<()>>, String> {
    Ok(metadata(registry, label)?
        .lock()
        .map_err(|error| error.to_string())?
        .control_lock
        .clone())
}

pub(crate) fn operations(
    registry: &BrowserRegistry,
    label: &str,
) -> Result<Arc<crate::browser_operation::BrowserOperations>, String> {
    Ok(metadata(registry, label)?
        .lock()
        .map_err(|error| error.to_string())?
        .operations
        .clone())
}

fn metadata(
    registry: &BrowserRegistry,
    label: &str,
) -> Result<Arc<Mutex<BrowserMetadata>>, String> {
    registry
        .entries
        .lock()
        .map_err(|error| error.to_string())?
        .get(label)
        .cloned()
        .ok_or_else(|| "Browser webview is closed".into())
}

/// Native children outlive a renderer reload; destroy the old document's tabs and input tickets.
pub(crate) fn main_page_started(webview: &Webview) {
    let registry = webview.state::<BrowserRegistry>();
    let generation = registry.document_generation.fetch_add(1, Ordering::SeqCst) + 1;
    if let Ok(entries) = registry.entries.lock() {
        for entry in entries.values() {
            if let Ok(entry) = entry.lock() {
                entry.operations.cancel_all();
            }
        }
    }
    let caller = webview.clone();
    tauri::async_runtime::spawn(async move {
        let registry = caller.state::<BrowserRegistry>();
        let _creation = registry.creation.lock().await;
        let result = async {
            let labels = stale_labels(&registry, generation)?;
            for label in labels {
                if let Some(tab) = caller.get_webview(&label) {
                    #[cfg(target_os = "macos")]
                    crate::browser_presentation::before_close(&tab).await?;
                    tab.close().map_err(|error| error.to_string())?;
                }
                registry
                    .entries
                    .lock()
                    .map_err(|error| error.to_string())?
                    .remove(&label);
            }
            Ok::<(), String>(())
        }
        .await;
        if let Err(error) = result {
            eprintln!("Could not close browser tabs after renderer navigation: {error}");
        }
    });
}

fn stale_labels(registry: &BrowserRegistry, generation: u64) -> Result<Vec<String>, String> {
    registry
        .entries
        .lock()
        .map_err(|error| error.to_string())?
        .iter()
        .filter_map(|(label, entry)| match entry.lock() {
            Ok(entry) => (entry.document_generation < generation).then(|| Ok(label.clone())),
            Err(error) => Some(Err(error.to_string())),
        })
        .collect()
}

/// Creates the browser in native code so remote pages cannot opt out of navigation policy.
#[tauri::command]
pub async fn browser_create(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
    label: String,
    url: String,
    bounds: BrowserBounds,
    hidden: bool,
) -> Result<(), String> {
    authorize(&webview, &label)?;
    let url = parse_initial_url(&url)?;
    create_tab(webview, registry, label, url, bounds, hidden, None).await
}

/// Largest wrapped document the command accepts: the page schema's 2 MiB plus the harness and drivers.
pub const MAX_ARTIFACT_HTML_BYTES: usize = 3_145_728;

/// A `data:` URL needs Tauri's `webview-data-url` feature, which also rewrites the document under the app's CSP. App
/// URI protocols are omitted from webviews without the native API. So the webview opens a blank page and this script
/// writes the document into it once it commits, before any of the document's own scripts can run.
fn artifact_script(html: &str) -> Result<String, String> {
    if html.len() > MAX_ARTIFACT_HTML_BYTES {
        return Err("This artifact is too large for a native page".into());
    }
    let document = serde_json::to_string(html).map_err(|error| error.to_string())?;
    Ok(format!(
        "document.open();document.write({document});document.close();"
    ))
}

/// Opens model-authored HTML offline: no IPC, no navigation, no popups, no permissions, and its own private session.
#[tauri::command]
pub async fn browser_create_artifact(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
    label: String,
    html: String,
    bounds: BrowserBounds,
    hidden: bool,
) -> Result<(), String> {
    authorize(&webview, &label)?;
    let script = artifact_script(&html)?;
    create_tab(
        webview,
        registry,
        label,
        Url::parse(ARTIFACT_DOCUMENT_URL).map_err(|error| error.to_string())?,
        bounds,
        hidden,
        Some(script),
    )
    .await
}

async fn create_tab(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
    label: String,
    url: Url,
    bounds: BrowserBounds,
    hidden: bool,
    artifact_script: Option<String>,
) -> Result<(), String> {
    let artifact = artifact_script.is_some();
    if !bounds.is_valid() {
        return Err("Browser bounds must be finite with a positive size".into());
    }
    // Concurrent first tabs must share the first completed tab's private session.
    let generation = registry.document_generation.load(Ordering::SeqCst);
    let _creation = registry.creation.lock().await;
    if registry.document_generation.load(Ordering::SeqCst) != generation {
        return Err("The main page navigated before the tab could open".into());
    }
    let metadata = Arc::new(Mutex::new(BrowserMetadata {
        document_generation: generation,
        url: if artifact {
            ARTIFACT_URL.into()
        } else {
            url.to_string()
        },
        title: String::new(),
        is_loading: true,
        artifact,
        link_nonce: new_link_nonce(),
        ..Default::default()
    }));
    let nonce = metadata
        .lock()
        .map(|state| state.link_nonce.clone())
        .unwrap_or_default();
    // `document.open` drops the document's listeners, so an artifact's link handler goes in after it is written, from
    // built-ins taken before the document's own scripts ran.
    let artifact_script = artifact_script.map(|document| link_script(&nonce, true, &document));
    let navigation_metadata = metadata.clone();
    let navigation_nonce = nonce.clone();
    {
        let mut entries = registry.entries.lock().map_err(|error| error.to_string())?;
        if entries.contains_key(&label) || webview.get_webview(&label).is_some() {
            return Err("Browser webview already exists".into());
        }
        entries.insert(label.clone(), metadata.clone());
    }
    let load_metadata = metadata.clone();
    let download_metadata = metadata.clone();
    let link_app = webview.app_handle().clone();
    let link_label = label.clone();
    let last_link: Arc<Mutex<Option<Instant>>> = Arc::default();
    let popup_app = webview.app_handle().clone();
    let popup_label = label.clone();
    let mut builder = WebviewBuilder::new(&label, WebviewUrl::External(url))
        .disable_native_api()
        .incognito(true)
        .focused(false)
        // An artifact sits over the app's own surface like its iframe did, so a page with no background shows that
        // surface instead of the engine's opaque white.
        .transparent(artifact)
        .on_navigation(move |target| {
            // A link the user clicked reaches here as the sentinel, and only a tab that shows its links in the panel
            // (an artifact always, a website while inline) may use it.
            let opens_links = artifact
                || navigation_metadata
                    .lock()
                    .is_ok_and(|state| state.inline_links);
            if let Some(link) = link_target(target, &navigation_nonce) {
                if opens_links && artifact_link_ready(&last_link) {
                    open_in_tab(&link_app, &link_label, link);
                }
                return false;
            }
            if artifact {
                // The document itself never leaves; links, redirects and `location =` all stop here.
                return target.as_str() == ARTIFACT_DOCUMENT_URL;
            }
            allowed_navigation(target)
        })
        .on_permission_request(move |_, _| {
            if artifact {
                PermissionResponse::Deny
            } else {
                PermissionResponse::Default
            }
        })
        // Downloads from a browser tab are saved to Downloads; an artifact never writes files.
        .on_download(move |webview, event| match event {
            DownloadEvent::Requested { url, destination } => {
                let allowed = start_download(&webview, artifact, &url, destination);
                if !allowed {
                    if let Ok(mut state) = download_metadata.lock() {
                        state.download_blocked = true;
                    }
                }
                allowed
            }
            DownloadEvent::Finished { url, path, success } => {
                // Always release the reservation; macOS gives no path, so it is also the file to mark.
                let released = webview
                    .state::<BrowserRegistry>()
                    .downloads
                    .release(&url, path.as_deref());
                if released.is_none() && path.is_none() {
                    // Nothing says which download this was. An extra quarantine mark on a file still being written
                    // does no harm; an unmarked file left in Downloads does.
                    for reserved in webview.state::<BrowserRegistry>().downloads.outstanding() {
                        if reserved.exists() {
                            let _ = platform_utils::mark_from_internet(&reserved);
                        }
                    }
                }
                let certain =
                    path.is_some() || released.as_ref().is_some_and(|released| released.certain);
                if let Some(path) = path.or(released.map(|released| released.path)) {
                    let saved = finish_download(&path, success, certain);
                    // A path matched only by URL may be another download's file, so it is not named as this one's.
                    let name = if certain {
                        path.file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                    } else {
                        download_label(&url)
                    };
                    if let (Some(name), Ok(mut state)) = (name, download_metadata.lock()) {
                        state.record_download(url.to_string(), name, saved);
                    }
                }
                true
            }
            _ => true,
        })
        .on_page_load(move |webview, payload| {
            let Ok(mut state) = load_metadata.lock() else {
                return;
            };
            if artifact {
                state.artifact_loaded(payload.event());
                return;
            }
            state.page_loaded(payload.url(), payload.event());
            // A new document starts with the script's default, so say whether this tab shows links in the panel.
            if state.inline_links && payload.event() == PageLoadEvent::Started {
                set_inline_links(&webview, true);
            }
        })
        .on_document_title_changed(move |_, title| {
            if let Ok(mut state) = metadata.lock() {
                state.title = title;
            }
        })
        .on_new_window(move |url, _| {
            // The trusted app creates a managed tab; remote pages never receive new IPC access.
            // An artifact never opens windows: a click on its links arrives as a link hand-off instead.
            if !artifact && allowed_url(&url) && popup_app.get_webview(&popup_label).is_some() {
                let app = popup_app.clone();
                let label = popup_label.clone();
                // Allow WebKit to finish rejecting the unmanaged window before creating its tab.
                tauri::async_runtime::spawn(async move {
                    if app.get_webview(&label).is_none() {
                        return;
                    }
                    open_in_tab(&app, &label, url);
                });
            }
            NewWindowResponse::Deny
        });
    // A browser tab adopts the browser's shared private session; an artifact never joins it.
    let existing = if artifact {
        None
    } else {
        registry
            .entries
            .lock()
            .map_err(|error| error.to_string())?
            .iter()
            .filter(|(candidate, entry)| {
                *candidate != &label && entry.lock().is_ok_and(|entry| !entry.artifact)
            })
            .find_map(|(label, _)| webview.get_webview(label))
    };
    if !artifact {
        builder = builder.initialization_script(link_script(&nonce, false, ""));
    }
    let result = create_browser(&webview, builder, existing, bounds, artifact).await;
    match result {
        Ok(browser) => {
            let initialized: Result<(), String> = async {
                if let Some(script) = &artifact_script {
                    // Queued until the page commits: a document written any earlier is cleared when the load finishes.
                    browser
                        .eval(script.as_str())
                        .map_err(|error| error.to_string())?;
                }
                #[cfg(target_os = "macos")]
                crate::browser_focus_macos::protect_tab(&browser).await?;
                if hidden {
                    browser.hide().map_err(|error| error.to_string())?;
                }
                if let Err(error) = crate::browser_resize::raise(&webview).await {
                    eprintln!("Could not raise browser resize grip: {error}");
                }
                Ok(())
            }
            .await;
            if let Err(error) = initialized {
                let _ = browser.close();
                registry
                    .entries
                    .lock()
                    .map_err(|error| error.to_string())?
                    .remove(&label);
                return Err(error);
            }
            Ok(())
        }
        Err(error) => {
            registry
                .entries
                .lock()
                .map_err(|error| error.to_string())?
                .remove(&label);
            Err(error)
        }
    }
}

/// Shares one browser-only private session while keeping every tab's page and history independent.
#[cfg_attr(not(target_os = "windows"), allow(unused_variables))]
async fn create_browser(
    caller: &Webview,
    builder: WebviewBuilder<tauri::Wry>,
    existing: Option<Webview>,
    bounds: BrowserBounds,
    artifact: bool,
) -> Result<Webview, String> {
    // `transparent` alone leaves the engine's own opaque canvas under the page, which flashes before first paint.
    let builder = if artifact {
        builder.background_color(tauri::window::Color(0, 0, 0, 0))
    } else {
        builder
    };
    #[cfg(target_os = "windows")]
    // Without its own directory an artifact would fall back to the main app's WebView2 profile.
    let builder = builder.data_directory(
        caller
            .app_handle()
            .path()
            .app_local_data_dir()
            .map_err(|error| error.to_string())?
            .join(if artifact { "artifacts" } else { "browser" }),
    );
    let builder = match existing {
        Some(existing) => {
            with_native(&existing, move |native| shared_session(builder, native)).await?
        }
        None => builder,
    };
    caller
        .window()
        .add_child(
            builder,
            LogicalPosition::new(bounds.x, bounds.y),
            LogicalSize::new(bounds.width, bounds.height),
        )
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
fn shared_session(
    builder: WebviewBuilder<tauri::Wry>,
    native: PlatformWebview,
) -> Result<WebviewBuilder<tauri::Wry>, String> {
    let main_thread =
        objc2::MainThreadMarker::new().ok_or("Browser configuration requires the UI thread")?;
    // SAFETY: with_native supplies a live WKWebView and runs this on its UI thread.
    unsafe {
        let view = &*(native.inner() as *const objc2_web_kit::WKWebView);
        let config = objc2_web_kit::WKWebViewConfiguration::new(main_thread);
        config.setWebsiteDataStore(&view.configuration().websiteDataStore());
        Ok(builder.with_webview_configuration(config))
    }
}

#[cfg(target_os = "linux")]
fn shared_session(
    builder: WebviewBuilder<tauri::Wry>,
    native: PlatformWebview,
) -> Result<WebviewBuilder<tauri::Wry>, String> {
    Ok(builder.with_related_view(native.inner()))
}

#[cfg(target_os = "windows")]
fn shared_session(
    builder: WebviewBuilder<tauri::Wry>,
    native: PlatformWebview,
) -> Result<WebviewBuilder<tauri::Wry>, String> {
    Ok(builder.with_environment(native.environment()))
}

#[tauri::command]
pub async fn browser_navigate(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
    label: String,
    url: String,
) -> Result<(), String> {
    let url = parse_url(&url)?;
    let browser = browser(&webview, &label)?;
    reject_artifact(&registry, &label)?;
    #[cfg(target_os = "macos")]
    crate::browser_focus_macos::protect_tab(&browser).await?;
    with_native(&browser, move |native| native_navigate(native, url)).await
}

fn is_artifact(registry: &BrowserRegistry, label: &str) -> Result<bool, String> {
    Ok(metadata(registry, label)?
        .lock()
        .map_err(|error| error.to_string())?
        .artifact)
}

/// An artifact is one fixed document: there is nothing to navigate, reload or step back through.
fn reject_artifact(registry: &BrowserRegistry, label: &str) -> Result<(), String> {
    if is_artifact(registry, label)? {
        return Err("An artifact cannot be navigated".into());
    }
    Ok(())
}

fn reject_unless_artifact(registry: &BrowserRegistry, label: &str) -> Result<(), String> {
    if !is_artifact(registry, label)? {
        return Err("Only artifacts report document metrics".into());
    }
    Ok(())
}

/// Execute platform operations on the native UI thread without blocking the async command.
pub(crate) async fn with_native<T: Send + 'static>(
    webview: &Webview,
    operation: impl FnOnce(PlatformWebview) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    webview
        .with_webview(move |native| {
            let _ = send.send(operation(native));
        })
        .map_err(|error| error.to_string())?;
    receive.await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn browser_action(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
    label: String,
    action: BrowserAction,
) -> Result<(), String> {
    let browser = browser(&webview, &label)?;
    reject_artifact(&registry, &label)?;
    #[cfg(target_os = "macos")]
    crate::browser_focus_macos::protect_tab(&browser).await?;
    with_native(&browser, move |native| native_action(native, action)).await?;
    if matches!(action, BrowserAction::Stop) {
        metadata(&registry, &label)?
            .lock()
            .map_err(|error| error.to_string())?
            .is_loading = false;
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_get_state(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
    label: String,
) -> Result<BrowserState, String> {
    let browser = browser(&webview, &label)?;
    let metadata = metadata(&registry, &label)?;
    let (artifact, download_blocked) = {
        let state = metadata.lock().map_err(|error| error.to_string())?;
        (state.artifact, state.download_blocked)
    };
    let url = if artifact {
        None
    } else if download_blocked {
        // A cancelled download can leave the engine mid-navigation, where reading the page fails with its raw error.
        // Prefer the live address and fall back to the last known one only when that read fails.
        browser_url(&browser).await.unwrap_or(None)
    } else {
        browser_url(&browser).await?
    };
    let (can_go_back, can_go_forward, native_loading) = with_native(&browser, native_state).await?;
    let favicon_urls = match url.as_deref() {
        Some(url) if url.starts_with("https://") || url.starts_with("http://") => {
            read_favicons(&browser, url).await
        }
        _ => Vec::new(),
    };
    let metadata = metadata.lock().map_err(|error| error.to_string())?;
    Ok(BrowserState {
        url: url.unwrap_or_else(|| metadata.url.clone()),
        title: metadata.title.clone(),
        favicon_urls,
        is_loading: native_loading.unwrap_or(metadata.is_loading),
        download_blocked: metadata.download_blocked,
        downloads: metadata.downloads.clone(),
        navigation: metadata.navigations,
        can_go_back,
        can_go_forward,
    })
}

/// Reads what the iframe harness would have reported (laid-out height, first runtime error) from the document itself.
/// The probe answers with a string, so nothing the page defines reaches the engine's result serializer.
#[tauri::command]
pub async fn browser_artifact_metrics(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
    label: String,
) -> Result<String, String> {
    let browser = browser(&webview, &label)?;
    reject_unless_artifact(&registry, &label)?;
    let (send, receive) = tokio::sync::oneshot::channel();
    let send = Mutex::new(Some(send));
    browser
        .eval_with_callback(
            include_str!("../../src/artifacts/native-metrics.js"),
            move |result| {
                if let Some(send) = send.lock().ok().and_then(|mut send| send.take()) {
                    let _ = send.send(result);
                }
            },
        )
        .map_err(|error| error.to_string())?;
    let raw = tokio::time::timeout(std::time::Duration::from_millis(500), receive)
        .await
        .map_err(|_| "The artifact did not answer".to_string())?
        .map_err(|error| error.to_string())?;
    // The engine hands back the probe's string JSON-encoded.
    serde_json::from_str::<String>(&raw).map_err(|error| error.to_string())
}

/// Read declared icons across all three engines without installing remote IPC or fetching page HTML again.
async fn read_favicons(browser: &Webview, expected_url: &str) -> Vec<String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let send = Mutex::new(Some(send));
    if browser
        .eval_with_callback(
            include_str!("../../src/browser/favicon-reader.js"),
            move |result| {
                if let Ok(mut send) = send.lock() {
                    if let Some(send) = send.take() {
                        let _ = send.send(result);
                    }
                }
            },
        )
        .is_err()
    {
        return Vec::new();
    }
    // A document may be replacing itself during navigation. Icons must not block normal browser state.
    let Ok(Ok(raw)) = tokio::time::timeout(std::time::Duration::from_millis(500), receive).await
    else {
        return Vec::new();
    };
    favicon_urls_from_response(&raw, expected_url)
}

fn favicon_urls_from_response(raw: &str, expected_url: &str) -> Vec<String> {
    #[derive(Deserialize)]
    struct Icons {
        url: String,
        icons: Vec<String>,
    }
    if raw.len() > 80 * 1024 {
        return Vec::new();
    }
    let Ok(icons) = serde_json::from_str::<Icons>(raw) else {
        return Vec::new();
    };
    if icons.url != expected_url {
        return Vec::new();
    }
    icons
        .icons
        .into_iter()
        .take(8)
        .filter(|icon| {
            icon.len() <= 8192
                && Url::parse(icon).is_ok_and(|url| {
                    allowed_url(&url) && url.username().is_empty() && url.password().is_none()
                })
        })
        .collect()
}

#[cfg(target_os = "macos")]
async fn browser_url(browser: &Webview) -> Result<Option<String>, String> {
    with_native(browser, |native| {
        // SAFETY: Tauri supplies a live WKWebView and runs this on its UI thread.
        // WKWebView.URL is nil before its first navigation commits, including new blank tabs.
        // Wry's portable url() unwraps it, which would panic on the application's UI thread.
        let view = unsafe { &*(native.inner() as *const objc2_web_kit::WKWebView) };
        Ok(unsafe { view.URL() }
            .and_then(|url| url.absoluteString())
            .map(|url| url.to_string()))
    })
    .await
}

#[cfg(not(target_os = "macos"))]
async fn browser_url(browser: &Webview) -> Result<Option<String>, String> {
    browser
        .url()
        .map(|url| Some(url.to_string()))
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn browser_close(
    webview: Webview,
    registry: State<'_, BrowserRegistry>,
    label: String,
) -> Result<(), String> {
    authorize(&webview, &label)?;
    if let Ok(operations) = operations(&registry, &label) {
        operations.cancel_all();
    }
    // Do not close a session's last owner while another tab is adopting its native context.
    let _creation = registry.creation.lock().await;
    if let Some(browser) = webview.get_webview(&label) {
        #[cfg(target_os = "macos")]
        crate::browser_presentation::before_close(&browser).await?;
        browser.close().map_err(|error| error.to_string())?;
    }
    registry
        .entries
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&label);
    Ok(())
}

#[cfg(target_os = "macos")]
fn native_navigate(native: PlatformWebview, url: Url) -> Result<(), String> {
    use objc2_foundation::{NSString, NSURLRequest, NSURL};
    // SAFETY: Tauri supplies the live WKWebView on its UI thread.
    let view = unsafe { &*(native.inner() as *const objc2_web_kit::WKWebView) };
    let url =
        NSURL::URLWithString(&NSString::from_str(url.as_str())).ok_or("Invalid browser address")?;
    unsafe { view.loadRequest(&NSURLRequest::requestWithURL(&url)) };
    Ok(())
}

#[cfg(target_os = "linux")]
fn native_navigate(native: PlatformWebview, url: Url) -> Result<(), String> {
    use webkit2gtk::WebViewExt;
    native.inner().load_uri(url.as_str());
    Ok(())
}

#[cfg(target_os = "windows")]
fn native_navigate(native: PlatformWebview, url: Url) -> Result<(), String> {
    // SAFETY: the COM controller belongs to the UI thread supplied by with_webview.
    unsafe {
        native
            .controller()
            .CoreWebView2()
            .and_then(|view| view.Navigate(&windows::core::HSTRING::from(url.as_str())))
            .map_err(|error| error.to_string())
    }
}

#[cfg(target_os = "macos")]
fn native_state(native: PlatformWebview) -> Result<(bool, bool, Option<bool>), String> {
    // SAFETY: Tauri supplies a live WKWebView and executes with_webview on its UI thread.
    let view = unsafe { &*(native.inner() as *const objc2_web_kit::WKWebView) };
    Ok(unsafe {
        (
            view.canGoBack(),
            view.canGoForward(),
            Some(view.isLoading()),
        )
    })
}

#[cfg(target_os = "macos")]
fn native_action(native: PlatformWebview, action: BrowserAction) -> Result<(), String> {
    // SAFETY: Tauri supplies a live WKWebView and executes with_webview on its UI thread.
    let view = unsafe { &*(native.inner() as *const objc2_web_kit::WKWebView) };
    unsafe {
        match action {
            BrowserAction::Back => {
                view.goBack();
            }
            BrowserAction::Forward => {
                view.goForward();
            }
            BrowserAction::Stop => view.stopLoading(),
            BrowserAction::Reload => {
                view.reload();
            }
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn native_state(native: PlatformWebview) -> Result<(bool, bool, Option<bool>), String> {
    use webkit2gtk::WebViewExt;
    let view = native.inner();
    Ok((
        view.can_go_back(),
        view.can_go_forward(),
        Some(view.is_loading()),
    ))
}

#[cfg(target_os = "linux")]
fn native_action(native: PlatformWebview, action: BrowserAction) -> Result<(), String> {
    use webkit2gtk::WebViewExt;
    let view = native.inner();
    match action {
        BrowserAction::Back => view.go_back(),
        BrowserAction::Forward => view.go_forward(),
        BrowserAction::Stop => view.stop_loading(),
        BrowserAction::Reload => view.reload(),
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn native_state(native: PlatformWebview) -> Result<(bool, bool, Option<bool>), String> {
    // SAFETY: the COM controller belongs to the UI thread supplied by with_webview.
    unsafe {
        let view = native
            .controller()
            .CoreWebView2()
            .map_err(|error| error.to_string())?;
        let mut back = Default::default();
        let mut forward = Default::default();
        view.CanGoBack(&mut back)
            .map_err(|error| error.to_string())?;
        view.CanGoForward(&mut forward)
            .map_err(|error| error.to_string())?;
        Ok((back.as_bool(), forward.as_bool(), None))
    }
}

#[cfg(target_os = "windows")]
fn native_action(native: PlatformWebview, action: BrowserAction) -> Result<(), String> {
    // SAFETY: the COM controller belongs to the UI thread supplied by with_webview.
    unsafe {
        let view = native
            .controller()
            .CoreWebView2()
            .map_err(|error| error.to_string())?;
        match action {
            BrowserAction::Back => view.GoBack(),
            BrowserAction::Forward => view.GoForward(),
            BrowserAction::Stop => view.Stop(),
            BrowserAction::Reload => view.Reload(),
        }
        .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downloads_keep_the_suggested_name_in_the_downloads_folder() {
        let folder =
            std::env::temp_dir().join(format!("thunderbolt-download-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let suggested = Path::new("/elsewhere/report.pdf");
        assert_eq!(
            download_destination(&folder, suggested, |_| false),
            Some(folder.join("report.pdf"))
        );
        std::fs::write(folder.join("report.pdf"), b"taken").unwrap();
        assert_eq!(
            download_destination(&folder, suggested, |_| false),
            Some(folder.join("report (1).pdf"))
        );
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn concurrent_downloads_reserve_separate_names_and_release_in_order() {
        let folder = std::env::temp_dir().join("thunderbolt-reserved-downloads");
        let downloads = ActiveDownloads::default();
        let url = Url::parse("https://example.com/report.pdf").unwrap();
        let suggested = Path::new("report.pdf");
        let first = downloads.reserve(&url, &folder, suggested).unwrap();
        let second = downloads.reserve(&url, &folder, suggested).unwrap();
        assert_eq!(first, folder.join("report.pdf"));
        assert_eq!(second, folder.join("report (1).pdf"));
        assert_eq!(
            downloads.release(&url, None).map(|released| released.path),
            Some(first)
        );
        assert_eq!(
            downloads.release(&url, None).map(|released| released.path),
            Some(second)
        );
        assert!(downloads.release(&url, None).is_none());
    }

    #[test]
    fn the_link_script_takes_its_built_ins_before_the_document_runs() {
        let script = link_script(&new_link_nonce(), true, "document.write(\"DOC\");");
        let taken = script
            .find("var add = EventTarget.prototype.addEventListener")
            .unwrap();
        let document = script.find("document.write(\"DOC\");").unwrap();
        let installed = script.find("apply(add, doc, ['click'").unwrap();
        assert!(taken < document && document < installed);
        assert!(!script.contains("document.addEventListener"));
    }

    #[test]
    fn a_link_hand_off_needs_the_tabs_secret_and_a_web_url() {
        let secret = new_link_nonce();
        // The URLs below spell the tab's secret `k=secret`; it is swapped for this test's generated one.
        let link = |url: &str| {
            let url = url.replace("k=secret", &format!("k={secret}"));
            link_target(&Url::parse(&url).unwrap(), &secret)
        };
        assert_eq!(
            link("about:blank?thunderbolt-open=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1&k=secret"),
            Some(Url::parse("https://example.com/a?b=1").unwrap())
        );
        // Without the secret a page's own navigation is not a click.
        assert_eq!(
            link("about:blank?thunderbolt-open=https%3A%2F%2Fexample.com"),
            None
        );
        assert_eq!(
            link("about:blank?thunderbolt-open=https%3A%2F%2Fexample.com&k=guess"),
            None
        );
        assert_eq!(
            link("about:blank?thunderbolt-open=javascript%3Aalert(1)&k=secret"),
            None
        );
        assert_eq!(
            link("about:blank?thunderbolt-open=tauri%3A%2F%2Flocalhost&k=secret"),
            None
        );
        assert_eq!(link("about:blank"), None);
        assert_eq!(
            link("https://example.com/?thunderbolt-open=https%3A%2F%2Fa.com&k=secret"),
            None
        );
        let long = format!("https://example.com/?d={}", "a".repeat(MAX_LINK_BYTES));
        let sentinel = format!(
            "about:blank?thunderbolt-open={}&k=secret",
            urlencoding_free(&long)
        );
        assert_eq!(link(&sentinel), None);
    }

    /// Enough percent-encoding for the test URLs above.
    fn urlencoding_free(url: &str) -> String {
        url.replace(':', "%3A")
            .replace('/', "%2F")
            .replace('?', "%3F")
            .replace('=', "%3D")
    }

    #[test]
    fn each_tab_gets_its_own_secret() {
        assert_ne!(new_link_nonce(), new_link_nonce());
        assert_eq!(new_link_nonce().len(), 32);
    }

    #[test]
    fn the_only_download_running_is_taken_for_one_whose_url_matches_nothing() {
        let downloads = ActiveDownloads::default();
        let folder = std::env::temp_dir().join("thunderbolt-redirect-downloads");
        let started = Url::parse("https://example.com/start").unwrap();
        let finished = Url::parse("https://cdn.example.com/final").unwrap();
        let path = downloads
            .reserve(&started, &folder, Path::new("a.bin"))
            .unwrap();
        let released = downloads.release(&finished, None).unwrap();
        assert_eq!(released.path, path);
        // A guess, so a failed download there is never deleted.
        assert!(!released.certain);
        assert!(downloads.release(&finished, None).is_none());
    }

    #[test]
    fn a_url_nothing_matches_never_releases_another_downloads_reservation() {
        let downloads = ActiveDownloads::default();
        let folder = std::env::temp_dir().join("thunderbolt-other-downloads");
        let other = Url::parse("https://example.com/other").unwrap();
        let started = Url::parse("https://example.com/start").unwrap();
        let finished = Url::parse("https://cdn.example.com/final").unwrap();
        let other_path = downloads
            .reserve(&other, &folder, Path::new("other.bin"))
            .unwrap();
        downloads
            .reserve(&started, &folder, Path::new("a.bin"))
            .unwrap();
        // Two are running and the URL matches neither, so nothing is freed.
        assert!(downloads.release(&finished, None).is_none());
        assert_eq!(downloads.outstanding().len(), 2);
        // The engine's path is exact where it gives one.
        let released = downloads.release(&finished, Some(&other_path)).unwrap();
        assert_eq!(released.path, other_path);
        assert!(released.certain);
    }

    #[test]
    fn two_downloads_of_one_url_stay_uncertain_after_the_first_finishes() {
        let downloads = ActiveDownloads::default();
        let folder = std::env::temp_dir().join("thunderbolt-same-url-downloads");
        let url = Url::parse("https://example.com/report.pdf").unwrap();
        downloads
            .reserve(&url, &folder, Path::new("report.pdf"))
            .unwrap();
        downloads
            .reserve(&url, &folder, Path::new("report.pdf"))
            .unwrap();
        assert!(!downloads.release(&url, None).unwrap().certain);
        // The one left is not surely the second download's file, so a failure must not delete it.
        assert!(!downloads.release(&url, None).unwrap().certain);
    }

    #[test]
    fn a_download_that_ran_alone_is_matched_with_certainty() {
        let downloads = ActiveDownloads::default();
        let folder = std::env::temp_dir().join("thunderbolt-alone-downloads");
        let url = Url::parse("https://example.com/report.pdf").unwrap();
        downloads
            .reserve(&url, &folder, Path::new("report.pdf"))
            .unwrap();
        assert!(downloads.release(&url, None).unwrap().certain);
        // A later download of the same URL starts fresh.
        downloads
            .reserve(&url, &folder, Path::new("report.pdf"))
            .unwrap();
        assert!(downloads.release(&url, None).unwrap().certain);
    }

    #[test]
    fn reservations_are_capped_so_one_never_released_cannot_pile_up() {
        let downloads = ActiveDownloads::default();
        let folder = std::env::temp_dir().join("thunderbolt-capped-downloads");
        for index in 0..(MAX_RESERVATIONS + 10) {
            let url = Url::parse(&format!("https://example.com/{index}")).unwrap();
            downloads
                .reserve(&url, &folder, Path::new(&format!("{index}.bin")))
                .unwrap();
        }
        assert_eq!(downloads.outstanding().len(), MAX_RESERVATIONS);
    }

    #[test]
    fn an_uncertain_path_is_never_deleted_on_failure() {
        let folder =
            std::env::temp_dir().join(format!("thunderbolt-guessed-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let finished = folder.join("finished.bin");
        std::fs::write(&finished, b"done").unwrap();
        assert!(!finish_download(&finished, false, false));
        assert!(finished.exists());
        // A path known to be this download's is exact, so a failed download there is cleaned up.
        assert!(!finish_download(&finished, false, true));
        assert!(!finished.exists());
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn a_tab_keeps_its_latest_download_outcomes_in_order() {
        let mut state = BrowserMetadata::default();
        for number in 0..(KEPT_DOWNLOADS + 2) {
            state.record_download("https://example.com/f".into(), format!("f{number}"), true);
        }
        assert_eq!(state.downloads.len(), KEPT_DOWNLOADS);
        assert_eq!(state.downloads.first().unwrap().id, 3);
        assert_eq!(
            state.downloads.last().unwrap().id,
            (KEPT_DOWNLOADS + 2) as u64
        );
        assert!(state.downloads.iter().all(|download| download.from_load));
    }

    #[test]
    fn a_nameless_download_has_no_destination() {
        assert_eq!(
            download_destination(Path::new("/tmp"), Path::new("/"), |_| false),
            None
        );
    }

    #[test]
    fn artifact_links_are_rate_limited() {
        let last = Mutex::new(None);
        assert!(artifact_link_ready(&last));
        assert!(!artifact_link_ready(&last));
        *last.lock().unwrap() = Some(Instant::now() - ARTIFACT_LINK_INTERVAL);
        assert!(artifact_link_ready(&last));
    }

    #[test]
    fn artifacts_are_written_as_one_escaped_document_within_the_size_cap() {
        let script = artifact_script("<p>\"</script></p>").unwrap();
        assert!(script.starts_with("document.open();document.write(\"<p>"));
        assert!(script.ends_with("document.close();"));
        assert!(artifact_script(&"x".repeat(MAX_ARTIFACT_HTML_BYTES + 1)).is_err());
    }

    #[test]
    fn document_navigation_revokes_prepared_input_but_load_completion_does_not() {
        let mut metadata = BrowserMetadata::default();
        let prior = metadata
            .operations
            .enter(metadata.operations.begin())
            .unwrap();
        let url = Url::parse("https://example.com/next").unwrap();
        metadata.page_loaded(&url, PageLoadEvent::Started);
        assert!(prior.permit().check().is_err());
        assert!(metadata.is_loading);
        assert_eq!(metadata.url, url.as_str());
        let current = metadata
            .operations
            .enter(metadata.operations.begin())
            .unwrap();
        metadata.page_loaded(&url, PageLoadEvent::Finished);
        assert!(current.permit().check().is_ok());
        assert!(!metadata.is_loading);
    }

    #[test]
    fn delayed_reload_cleanup_preserves_tabs_from_the_new_document() {
        let registry = BrowserRegistry::default();
        for (label, document_generation) in [("old", 1), ("new", 2), ("newer", 3)] {
            registry.entries.lock().unwrap().insert(
                label.into(),
                Arc::new(Mutex::new(BrowserMetadata {
                    document_generation,
                    ..Default::default()
                })),
            );
        }
        assert_eq!(stale_labels(&registry, 2).unwrap(), vec!["old"]);
        assert!(stale_labels(&registry, 1).unwrap().is_empty());
    }

    #[test]
    fn validates_favicons_and_rejects_previous_document_metadata() {
        let raw = r#"{"url":"https://example.com/","icons":["https://example.com/icon.svg","http://localhost:4174/icon.png","file:///private/icon","javascript:alert(1)","https://user:secret@example.com/icon"]}"#;
        assert_eq!(
            favicon_urls_from_response(raw, "https://example.com/"),
            vec![
                "https://example.com/icon.svg",
                "http://localhost:4174/icon.png"
            ]
        );
        assert!(favicon_urls_from_response(raw, "https://other.example/").is_empty());
        assert!(favicon_urls_from_response("null", "https://example.com/").is_empty());
        assert!(
            favicon_urls_from_response(&"x".repeat(80 * 1024 + 1), "https://example.com/")
                .is_empty()
        );
    }

    #[test]
    fn permits_web_navigation_and_local_development_servers() {
        for url in [
            "https://example.com/path?q=1#anchor",
            "http://localhost:3000",
            "http://[::1]:8080",
        ] {
            assert!(parse_url(url).is_ok(), "{url}");
        }
    }

    #[test]
    fn rejects_privileged_and_executable_urls() {
        for url in [
            "javascript:alert(1)",
            "data:text/html,hello",
            "file:///etc/passwd",
            "tauri://localhost",
            "about:blank",
            "not a url",
        ] {
            assert!(parse_url(url).is_err(), "{url}");
        }
    }

    #[test]
    fn permits_only_the_internal_blank_page_at_creation() {
        assert!(parse_initial_url("about:blank").is_ok());
        assert!(allowed_navigation(&Url::parse("about:blank").unwrap()));
        assert!(parse_url("about:blank").is_err());
        for url in [
            "about:config",
            "about:blank#fragment",
            "about:blank?query",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            assert!(parse_initial_url(url).is_err(), "{url}");
            assert!(!allowed_navigation(&Url::parse(url).unwrap()), "{url}");
        }
    }

    #[test]
    fn a_download_outcome_serializes_with_camel_case_keys() {
        let outcome = DownloadOutcome {
            id: 1,
            url: "https://example.com/a.zip".into(),
            name: "a.zip".into(),
            saved: true,
            from_load: true,
            navigation: 2,
        };
        let json = serde_json::to_value(outcome).unwrap();
        assert_eq!(json["fromLoad"], true);
        assert_eq!(json["navigation"], 2);
        assert!(json.get("from_load").is_none());
    }

    #[test]
    fn only_main_can_control_sidebar_views() {
        assert!(authorized_labels("main", "main", "sidebar-webview-123"));
        assert!(!authorized_labels(
            "sidebar-webview-123",
            "main",
            "sidebar-webview-456"
        ));
        assert!(!authorized_labels("main", "other", "sidebar-webview-123"));
        assert!(!authorized_labels("main", "main", "main"));
        assert!(!authorized_labels("main", "main", "sidebar-webview-"));
        assert!(!authorized_labels(
            "main",
            "main",
            "sidebar-webview-../main"
        ));
    }
}
