/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

//! Device-local, session-only file access. The selected directory is an open
//! descriptor, not a mutable string prefix. All agent paths are relative and
//! every path component is opened with NOFOLLOW. Existing text files may be
//! overwritten only at an explicitly reviewed revision; there is no shell.

use rustix::fd::OwnedFd;
use rustix::fs::{self, Dir, FileType, Mode, OFlags};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
use tauri::Manager;

const BYTE_LIMIT: usize = 128 * 1024;
const ENTRY_LIMIT: usize = 200;
const DIR_FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

#[derive(Default)]
pub struct LocalFilesState(Mutex<Session>);

#[derive(Default)]
struct Session {
    generation: u64,
    root: Option<OwnedFd>,
    chat_thread_id: Option<String>,
    picker_open: bool,
}

#[derive(Serialize)]
pub struct Grant {
    generation: u64,
    root: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    List {
        path: String,
    },
    Read {
        path: String,
    },
    CreateFile {
        path: String,
        content: String,
    },
    OverwriteFile {
        path: String,
        content: String,
        expected_sha256: String,
    },
    CreateDirectory {
        path: String,
    },
}

fn error(e: impl std::fmt::Display) -> String {
    format!("Local file operation failed: {e}")
}

fn visible_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && !name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

/// Reject traversal, hidden files, absolute paths, and ambiguous separators before any I/O.
fn components(path: &str, allow_root: bool) -> Result<Vec<&str>, String> {
    if allow_root && path.is_empty() {
        return Ok(Vec::new());
    }
    if path.len() > 4096 || path.contains('\\') || path.split('/').any(|part| !visible_name(part)) {
        return Err("Use a non-hidden relative path inside the selected folder.".into());
    }
    Ok(path.split('/').collect())
}

fn descend(root: &OwnedFd, parts: &[&str]) -> Result<OwnedFd, String> {
    let mut dir = fs::openat(root, ".", DIR_FLAGS, Mode::empty()).map_err(error)?;
    let device = fs::fstat(root).map_err(error)?.st_dev;
    for part in parts {
        dir = fs::openat(&dir, *part, DIR_FLAGS, Mode::empty()).map_err(error)?;
        if fs::fstat(&dir).map_err(error)?.st_dev != device {
            return Err("Mounted filesystems are outside the selected folder.".into());
        }
    }
    Ok(dir)
}

fn open_grant(path: &Path, home: &Path) -> Result<(OwnedFd, PathBuf), String> {
    let root = std::fs::canonicalize(path).map_err(error)?;
    let home = std::fs::canonicalize(home).map_err(error)?;
    if root == home || !root.starts_with(&home) {
        return Err(
            "Select a specific folder inside your home folder, not your entire home folder.".into(),
        );
    }
    // Start from the filesystem root and open each canonical component without
    // following symlinks, including ancestors of the chosen directory.
    let mut dir = fs::open("/", DIR_FLAGS, Mode::empty()).map_err(error)?;
    for part in root.components() {
        if let Component::Normal(name) = part {
            dir = fs::openat(&dir, name, DIR_FLAGS, Mode::empty()).map_err(error)?;
        }
    }
    Ok((dir, root))
}

fn valid_content(content: &str) -> bool {
    content.len() <= BYTE_LIMIT && !content.contains('\0')
}

fn digest(content: &str) -> String {
    hex::encode(Sha256::digest(content.as_bytes()))
}

/// Open an existing regular file without following links, with identity checked after opening.
fn open_text_file(root: &OwnedFd, path: &str, write: bool) -> Result<std::fs::File, String> {
    let parts = components(path, false)?;
    let (name, parent) = parts.split_last().ok_or("A file is required.")?;
    let dir = descend(root, parent)?;
    let stat = fs::statat(&dir, *name, fs::AtFlags::SYMLINK_NOFOLLOW).map_err(error)?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile
        || stat.st_nlink != 1
        || stat.st_dev != fs::fstat(root).map_err(error)?.st_dev
    {
        return Err("Only regular text files without hard links may be accessed.".into());
    }
    let access = if write { OFlags::RDWR } else { OFlags::RDONLY };
    let fd = fs::openat(
        &dir,
        *name,
        access | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(error)?;
    let opened = fs::fstat(&fd).map_err(error)?;
    if FileType::from_raw_mode(opened.st_mode) != FileType::RegularFile
        || opened.st_nlink != 1
        || opened.st_dev != stat.st_dev
        || opened.st_ino != stat.st_ino
    {
        return Err("File changed before opening.".into());
    }
    Ok(std::fs::File::from(fd))
}

fn read_text(file: &mut std::fs::File) -> Result<String, String> {
    let mut bytes = Vec::new();
    file.take((BYTE_LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(error)?;
    if bytes.len() > BYTE_LIMIT {
        return Err("File exceeds 128 KiB.".into());
    }
    let content = String::from_utf8(bytes).map_err(|_| "File is not UTF-8 text.")?;
    if !valid_content(&content) {
        return Err("Binary files are not supported.".into());
    }
    Ok(content)
}

fn run(root: &OwnedFd, operation: Operation) -> Result<Value, String> {
    match operation {
        Operation::List { path } => {
            let dir = descend(root, &components(&path, true)?)?;
            let mut entries = Vec::new();
            let mut truncated = false;
            for (index, entry) in Dir::read_from(&dir).map_err(error)?.enumerate() {
                if index == 2_000 {
                    truncated = true;
                    break;
                }
                let entry = entry.map_err(error)?;
                let Ok(name) = entry.file_name().to_str() else {
                    continue;
                };
                if !visible_name(name) {
                    continue;
                }
                let stat = fs::statat(&dir, name, fs::AtFlags::SYMLINK_NOFOLLOW).map_err(error)?;
                let kind = match FileType::from_raw_mode(stat.st_mode) {
                    FileType::Directory => "directory",
                    FileType::RegularFile if stat.st_nlink == 1 => "file",
                    _ => continue,
                };
                if entries.len() == ENTRY_LIMIT {
                    truncated = true;
                    break;
                }
                entries.push(json!({"name":name,"kind":kind}));
            }
            Ok(json!({"status":"listed","path":path,"entries":entries,"truncated":truncated}))
        }
        Operation::Read { path } => {
            let mut file = open_text_file(root, &path, false)?;
            let content = read_text(&mut file)?;
            let sha256 = digest(&content);
            Ok(json!({"status":"read","path":path,"content":content,"sha256":sha256}))
        }
        Operation::OverwriteFile {
            path,
            content,
            expected_sha256,
        } => {
            if !valid_content(&content) {
                return Err("Only UTF-8 text up to 128 KiB may be written.".into());
            }
            // Never truncate until the exact existing revision has been checked.
            let mut file = open_text_file(root, &path, true)?;
            let previous = read_text(&mut file)?;
            if digest(&previous) != expected_sha256 {
                return Err(
                    "File changed since it was read. Read it again before proposing an overwrite."
                        .into(),
                );
            }
            let stat = fs::fstat(&file).map_err(error)?;
            if stat.st_nlink != 1 {
                return Err("File acquired a hard link before writing.".into());
            }
            // Write through the verified descriptor; never reopen by path or follow a replacement link.
            // Preserve the original inode and permissions; shrink only after the write succeeds.
            file.seek(SeekFrom::Start(0)).map_err(error)?;
            file.write_all(content.as_bytes())
                .map_err(|e| format!("File may be partially changed: {e}"))?;
            file.set_len(content.len() as u64)
                .map_err(|e| format!("File may be partially changed: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("File may be partially changed: {e}"))?;
            Ok(
                json!({"status":"overwritten","path":path,"bytes":content.len(),"sha256":digest(&content)}),
            )
        }
        Operation::CreateFile { path, content } => {
            if !valid_content(&content) {
                return Err("Only UTF-8 text up to 128 KiB may be created.".into());
            }
            let parts = components(&path, false)?;
            let (name, parent) = parts.split_last().ok_or("A file is required.")?;
            let dir = descend(root, parent)?;
            let fd = fs::openat(
                &dir,
                *name,
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )
            .map_err(error)?;
            let mut file = std::fs::File::from(fd);
            file.write_all(content.as_bytes())
                .map_err(|e| format!("New file may be incomplete: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("New file may be incomplete: {e}"))?;
            Ok(
                json!({"status":"created","path":path,"bytes":content.len(),"sha256":digest(&content)}),
            )
        }
        Operation::CreateDirectory { path } => {
            let parts = components(&path, false)?;
            let (name, parent) = parts.split_last().ok_or("A directory is required.")?;
            let dir = descend(root, parent)?;
            fs::mkdirat(&dir, *name, Mode::RUSR | Mode::WUSR | Mode::XUSR).map_err(error)?;
            Ok(json!({"status":"created","path":path}))
        }
    }
}

/// Open the operating system's directory picker. No path received from IPC can
/// authorize a folder; an actual native selection is required.
async fn pick_directory(
    app: &tauri::AppHandle,
    message: String,
    prompt: String,
) -> Result<Option<PathBuf>, String> {
    use objc2_app_kit::{NSModalResponseOK, NSOpenPanel};
    use objc2_foundation::{MainThreadMarker, NSString};
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = (|| {
            let mtm = MainThreadMarker::new().ok_or("Folder picker requires the main thread.")?;
            let panel = NSOpenPanel::openPanel(mtm);
            panel.setCanChooseDirectories(true);
            panel.setCanChooseFiles(false);
            panel.setAllowsMultipleSelection(false);
            panel.setCanCreateDirectories(true);
            panel.setResolvesAliases(false);
            panel.setMessage(Some(&NSString::from_str(&message)));
            panel.setPrompt(Some(&NSString::from_str(&prompt)));
            if panel.runModal() != NSModalResponseOK {
                return Ok(None);
            }
            let path = panel
                .URL()
                .and_then(|url| url.path())
                .ok_or("No folder selected.")?;
            Ok::<_, String>(Some(PathBuf::from(path.to_string())))
        })();
        let _ = sender.send(result);
    })
    .map_err(error)?;
    receiver.await.map_err(error)?
}

#[tauri::command]
pub async fn local_files_grant(
    app: tauri::AppHandle,
    state: tauri::State<'_, LocalFilesState>,
    chat_thread_id: String,
    message: String,
    prompt: String,
) -> Result<Option<Grant>, String> {
    if chat_thread_id.is_empty() || chat_thread_id.len() > 256 {
        return Err("A chat is required.".into());
    }
    let home = app.path().home_dir().map_err(error)?;
    let generation = {
        let mut session = state.0.lock().map_err(error)?;
        if session.picker_open {
            return Err("A folder picker is already open.".into());
        }
        session.picker_open = true;
        session.generation
    };
    let picked = pick_directory(&app, message, prompt).await;
    let mut session = state.0.lock().map_err(error)?;
    session.picker_open = false;
    if session.generation != generation {
        return Err("Folder access was cancelled.".into());
    }
    let Some(path) = picked? else {
        return Ok(None);
    };
    let (root, display) = open_grant(&path, &home)?;
    session.generation += 1;
    session.root = Some(root);
    session.chat_thread_id = Some(chat_thread_id);
    Ok(Some(Grant {
        generation: session.generation,
        root: display.to_string_lossy().into_owned(),
    }))
}

#[tauri::command]
pub fn local_files_revoke(state: tauri::State<'_, LocalFilesState>) -> Result<(), String> {
    let mut session = state.0.lock().map_err(error)?;
    session.generation += 1;
    session.root = None;
    session.chat_thread_id = None;
    Ok(())
}

#[tauri::command]
pub fn local_files_request(
    state: tauri::State<'_, LocalFilesState>,
    chat_thread_id: String,
    generation: u64,
    operation: Operation,
) -> Result<Value, String> {
    let session = state.0.lock().map_err(error)?;
    session.request(&chat_thread_id, generation, operation)
}

impl Session {
    fn request(
        &self,
        chat_thread_id: &str,
        generation: u64,
        operation: Operation,
    ) -> Result<Value, String> {
        if self.generation != generation || self.chat_thread_id.as_deref() != Some(chat_thread_id) {
            return Err("Folder access changed. Start a new turn.".into());
        }
        run(
            self.root.as_ref().ok_or("Folder access is disabled.")?,
            operation,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn rejects_unsafe_paths() {
        for path in [
            "",
            "/",
            "/tmp/x",
            "../x",
            "a/../b",
            ".env",
            "a/.git/config",
            "a//b",
            "a\\b",
            "a/.",
            "a/",
        ] {
            assert!(components(path, false).is_err(), "{path}");
        }
        assert!(components("", true).is_ok());
        assert!(components("extension/manifest.json", false).is_ok());
    }

    #[test]
    fn scoped_files_and_revision_checked_overwrite() {
        let home =
            std::env::temp_dir().join(format!("thunderbolt-local-files-{}", std::process::id()));
        std::fs::create_dir(&home).unwrap();
        let selected = home.join("selected");
        std::fs::create_dir(&selected).unwrap();
        std::fs::write(home.join("outside.txt"), "private").unwrap();
        symlink(&home, selected.join("link")).unwrap();
        symlink(home.join("outside.txt"), selected.join("linked.txt")).unwrap();
        std::fs::hard_link(home.join("outside.txt"), selected.join("hard.txt")).unwrap();
        let (root, _) = open_grant(&selected, &home).unwrap();
        assert!(Session::default()
            .request("chat", 0, Operation::List { path: "".into() })
            .is_err());
        let session = Session {
            generation: 7,
            root: Some(root),
            chat_thread_id: Some("chat".into()),
            picker_open: false,
        };
        assert!(session
            .request("chat", 6, Operation::List { path: "".into() })
            .is_err());
        assert!(session
            .request("another-chat", 7, Operation::List { path: "".into() })
            .is_err());
        let root = session.root.as_ref().unwrap();
        assert!(open_grant(&home, &home).is_err());
        run(
            root,
            Operation::CreateDirectory {
                path: "extension".into(),
            },
        )
        .unwrap();
        run(
            root,
            Operation::CreateFile {
                path: "extension/manifest.json".into(),
                content: "{}".into(),
            },
        )
        .unwrap();
        assert_eq!(
            run(
                &root,
                Operation::Read {
                    path: "extension/manifest.json".into()
                }
            )
            .unwrap()["content"],
            "{}"
        );
        for path in [
            "../outside.txt",
            "link/outside.txt",
            "linked.txt",
            "hard.txt",
        ] {
            assert!(run(root, Operation::Read { path: path.into() }).is_err());
        }
        assert!(run(
            root,
            Operation::CreateFile {
                path: "extension/manifest.json".into(),
                content: "bad".into()
            }
        )
        .is_err());
        assert!(run(
            root,
            Operation::CreateFile {
                path: "link/escaped.txt".into(),
                content: "bad".into()
            }
        )
        .is_err());
        assert!(!home.join("escaped.txt").exists());
        assert_eq!(
            std::fs::read_to_string(selected.join("extension/manifest.json")).unwrap(),
            "{}"
        );
        let listed = run(root, Operation::List { path: "".into() }).unwrap();
        assert_eq!(
            listed["entries"],
            json!([{"name":"extension","kind":"directory"}])
        );
        std::fs::write(selected.join("large.txt"), vec![b'x'; BYTE_LIMIT + 1]).unwrap();
        std::fs::write(selected.join("binary.txt"), [0, 1, 2]).unwrap();
        for path in ["large.txt", "binary.txt"] {
            assert!(run(root, Operation::Read { path: path.into() }).is_err());
        }
        assert!(run(
            root,
            Operation::CreateFile {
                path: "too-large.txt".into(),
                content: "x".repeat(BYTE_LIMIT + 1)
            }
        )
        .is_err());
        assert!(!selected.join("too-large.txt").exists());
        let path = "extension/manifest.json";
        let old = run(root, Operation::Read { path: path.into() }).unwrap();
        let revision = old["sha256"].as_str().unwrap().to_string();
        assert!(run(
            root,
            Operation::OverwriteFile {
                path: path.into(),
                content: "bad".into(),
                expected_sha256: "0".repeat(64)
            }
        )
        .is_err());
        assert_eq!(std::fs::read_to_string(selected.join(path)).unwrap(), "{}");
        let before = std::fs::metadata(selected.join(path)).unwrap();
        let updated = run(
            root,
            Operation::OverwriteFile {
                path: path.into(),
                content: "{\"version\":2}".into(),
                expected_sha256: revision.clone(),
            },
        )
        .unwrap();
        assert_eq!(updated["status"], "overwritten");
        assert_eq!(
            std::fs::read_to_string(selected.join(path)).unwrap(),
            "{\"version\":2}"
        );
        use std::os::unix::fs::MetadataExt;
        let after = std::fs::metadata(selected.join(path)).unwrap();
        assert_eq!(before.ino(), after.ino());
        assert_eq!(before.mode(), after.mode());
        assert!(run(
            root,
            Operation::OverwriteFile {
                path: path.into(),
                content: "stale".into(),
                expected_sha256: revision
            }
        )
        .is_err());
        let current = run(root, Operation::Read { path: path.into() }).unwrap()["sha256"]
            .as_str()
            .unwrap()
            .to_string();
        run(
            root,
            Operation::OverwriteFile {
                path: path.into(),
                content: "x".into(),
                expected_sha256: current,
            },
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(selected.join(path)).unwrap(), "x");
        for path in [
            "link/outside.txt",
            "linked.txt",
            "hard.txt",
            "missing.txt",
            "../outside.txt",
            ".env",
        ] {
            assert!(run(
                root,
                Operation::OverwriteFile {
                    path: path.into(),
                    content: "bad".into(),
                    expected_sha256: digest("private")
                }
            )
            .is_err());
        }
        assert_eq!(
            std::fs::read_to_string(home.join("outside.txt")).unwrap(),
            "private"
        );
        std::fs::remove_dir_all(home).unwrap();
    }
}
