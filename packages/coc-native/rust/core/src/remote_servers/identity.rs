//! This installation's identity, shared by all its workspaces and independent
//! of how it is reached: a UUID in `<dataDir>/server-identity.json`.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::sync::LazyLock;

use regex::Regex;

use crate::forge_skills::node_fs::node_error;
use crate::forge_skills::node_path::join;
use crate::ralph::json::Js;

static UUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        .expect("a valid pattern")
});

/// The saved identity; `None` when there is no file yet.
fn read(path: &str) -> Result<Option<String>, String> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(node_error(&e, "open", Some(path), None)),
    };
    let saved = Js::parse(&String::from_utf8_lossy(&bytes)).map(|js| js.prop("serverIdentity"));
    match saved {
        Some(Js::Str(identity)) if UUID.is_match(&identity) => Ok(Some(identity)),
        _ => Err(format!("Invalid server identity in {path}")),
    }
}

/// Reads the identity, making one the first time. A file that holds anything
/// else is an error: replacing it would make this server a stranger to every
/// other server that knows it.
pub fn get_or_create(data_dir: &str) -> Result<String, String> {
    let path = join(&[data_dir, "server-identity.json"]);
    if let Some(identity) = read(&path)? {
        return Ok(identity);
    }
    fs::create_dir_all(data_dir).map_err(|e| node_error(&e, "mkdir", Some(data_dir), None))?;
    let identity = uuid::Uuid::new_v4().to_string();
    let temporary = join(&[data_dir, &format!(".server-identity-{identity}.tmp")]);
    let published = publish(&temporary, &path, &identity);
    let removed =
        fs::remove_file(&temporary).map_err(|e| node_error(&e, "unlink", Some(&temporary), None));
    let identity = published?;
    removed?;
    Ok(identity)
}

/// Publishes complete bytes without replacing the identity a server starting
/// at the same time made.
fn publish(temporary: &str, path: &str, identity: &str) -> Result<String, String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
        .open(temporary)
        .and_then(|mut file| writeln!(file, "{{\"serverIdentity\":\"{identity}\"}}"))
        .map_err(|e| node_error(&e, "open", Some(temporary), None))?;
    match fs::hard_link(temporary, path) {
        Err(e) if e.kind() != ErrorKind::AlreadyExists => {
            return Err(node_error(&e, "link", Some(temporary), Some(path)));
        }
        _ => {}
    }
    read(path)?.ok_or_else(|| format!("Invalid server identity in {path}"))
}

/// Suffixes the OS or router adds to a host name, longest first.
const LAN_SUFFIXES: [&str; 5] = [".localdomain", ".local", ".lan", ".home", ".internal"];

/// A host name as shown to people, without its LAN suffix.
pub fn short_host_name(host: &str) -> &str {
    let without = |suffix: &&str| {
        let (name, end) = host.split_at_checked(host.len().checked_sub(suffix.len())?)?;
        end.eq_ignore_ascii_case(suffix).then_some(name)
    };
    LAN_SUFFIXES.iter().find_map(without).unwrap_or(host)
}
