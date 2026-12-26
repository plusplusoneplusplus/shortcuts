//! Where a sandbox's files are: on this computer, or in a WSL distribution of
//! it, whose own programs then read and write them, as Windows sees neither
//! the links nor the modes of files there. Paths are the ones of that place.

use std::fs;
use std::io::{self, ErrorKind, Read};

use super::{chmod, make_dirs, mode_of, names, symlink, write_new, MAX_FILE};
use crate::forge_skills::node_fs::node_error;
use crate::forge_skills::node_path as host;
use crate::sandbox_manager::real_path_strict;
use crate::sandboxes::wsl::Distro;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Disk {
    Here,
    Wsl(Distro),
}

#[derive(Debug, PartialEq)]
pub(super) enum Kind {
    Directory,
    File { mode: u32, size: u64 },
    Symlink(String),
    Other,
}

const REAL_PATH: &str = r#"if value=$(LC_ALL=C realpath -e -- "$1" 2>&1); then printf "P%s" "$value"
else case "$value" in
*": No such file or directory") if [ -L "$1" ]; then echo "$value" >&2; exit 1; fi; printf M;;
*) echo "$value" >&2; exit 1;;
esac; fi"#;
const STAT: &str = r#"if [ -L "$1" ]; then printf L; readlink -n -- "$1"
elif [ -d "$1" ]; then printf D
elif [ -f "$1" ]; then stat --printf "F%a %s" -- "$1"
else printf O; fi"#;
/// The start of a file between two looks at it.
const READ: &str = r#"[ ! -L "$1" ] || { echo "a link" >&2; exit 1; }
stat --printf "%a %s %y\n" -- "$1" && head -c "$2" -- "$1" && stat --printf "\n%a %s %y" -- "$1""#;
const WRITE_NEW: &str = r#"tmp="$1.coc-restore-$$"; trap 'rm -f -- "$tmp"' EXIT; umask 077
cat > "$tmp" && chmod "$2" "$tmp" && ln -- "$tmp" "$1""#;

impl Disk {
    /// The place `path` is in, and its real path there; `None` when missing.
    pub fn open(path: &str) -> Result<(Self, Option<String>), String> {
        let Some((distro, path)) = Distro::of(path) else {
            return Ok((Disk::Here, real_path_strict(path)?));
        };
        let said = text(distro.script(REAL_PATH, &[&path], &[])?);
        let real = said.strip_prefix('P').map(str::to_owned);
        if real.is_none() && said != "M" {
            return Err("Invalid WSL realpath result".to_owned());
        }
        Ok((Disk::Wsl(distro), real))
    }

    pub fn separator(&self) -> char {
        match self {
            Disk::Here => std::path::MAIN_SEPARATOR,
            Disk::Wsl(_) => '/',
        }
    }

    pub fn join(&self, parts: &[&str]) -> String {
        match self {
            Disk::Here => host::join(parts),
            Disk::Wsl(_) => host::posix_normalize(&parts.join("/")),
        }
    }

    pub fn resolve(&self, dir: &str, path: &str) -> String {
        match self {
            Disk::Here => host::resolve(dir, &[path]),
            Disk::Wsl(_) if path.starts_with('/') => trimmed(&host::posix_normalize(path)),
            Disk::Wsl(_) => trimmed(&self.join(&[dir, path])),
        }
    }

    /// `to` as seen from `from`, both absolute.
    pub fn relative(&self, from: &str, to: &str) -> String {
        if *self == Disk::Here {
            return host::relative("", from, to);
        }
        let parts = |path: &str| -> Vec<String> {
            let path = host::posix_normalize(path);
            path.split('/').filter(|part| !part.is_empty()).map(str::to_owned).collect()
        };
        let (from, to) = (parts(from), parts(to));
        let same = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
        let up = std::iter::repeat_n("..", from.len() - same);
        up.chain(to[same..].iter().map(String::as_str)).collect::<Vec<_>>().join("/")
    }

    /// Whether a [`Self::relative`] answer names something strictly below its base.
    pub fn is_below(&self, relative: &str) -> bool {
        !relative.is_empty()
            && relative != ".."
            && !relative.starts_with(&format!("..{}", self.separator()))
            && !(*self == Disk::Here && host::is_absolute(relative))
    }

    /// `lstat`; a missing path is `Other`.
    pub fn stat(&self, file: &str) -> Result<Kind, String> {
        let Disk::Wsl(distro) = self else { return stat(file) };
        let said = text(distro.script(STAT, &[file], &[])?);
        let rest = said.get(1..).unwrap_or_default();
        Ok(match said.chars().next() {
            Some('L') => Kind::Symlink(rest.to_owned()),
            Some('D') => Kind::Directory,
            Some('F') => {
                let (mode, size) = rest.split_once(' ').unwrap_or_default();
                let (mode, size) = (u32::from_str_radix(mode, 8), size.parse());
                let (Ok(mode), Ok(size)) = (mode, size) else {
                    return Err("Invalid WSL file metadata".to_owned());
                };
                Kind::File { mode, size }
            }
            _ => Kind::Other,
        })
    }

    pub fn exists(&self, file: &str) -> Result<bool, String> {
        let Disk::Wsl(distro) = self else { return Ok(fs::symlink_metadata(file).is_ok()) };
        let script = r#"if [ -e "$1" ] || [ -L "$1" ]; then printf y; fi"#;
        Ok(!distro.script(script, &[file], &[])?.is_empty())
    }

    pub fn names(&self, dir: &str) -> Result<Vec<String>, String> {
        let Disk::Wsl(distro) = self else { return names(dir) };
        let find = r#"find "$1" -mindepth 1 -maxdepth 1 -printf "%f\\0""#;
        let listed = text(distro.script(find, &[dir], &[])?);
        Ok(listed.split('\0').filter(|name| !name.is_empty()).map(str::to_owned).collect())
    }

    /// The content of a file that [`Self::stat`] said has `mode` and `size`;
    /// only its start unless `whole`, or when it is too big to keep. `None`
    /// when it is no longer that file, or changed while it was read. A link in
    /// its place is not followed.
    pub fn read(
        &self,
        file: &str,
        (mode, size): (u32, u64),
        whole: bool,
    ) -> Result<Option<Vec<u8>>, String> {
        // One byte more than expected shows a file that grew.
        let limit = if whole && size <= MAX_FILE { size + 1 } else { 4 };
        let content = match self {
            Disk::Here => read(file, size, limit)?,
            Disk::Wsl(distro) => {
                let said = distro.script(READ, &[file, &limit.to_string()], &[])?;
                let first = said.iter().position(|byte| *byte == b'\n').unwrap_or_default();
                let last = said.iter().rposition(|byte| *byte == b'\n').unwrap_or_default();
                let same = first < last
                    && said[..first] == said[last + 1..]
                    && said.starts_with(format!("{mode:o} {size} ").as_bytes());
                same.then(|| said[first + 1..last].to_vec())
            }
        };
        Ok(content.filter(|content| content.len() as u64 == size.min(limit)))
    }

    pub fn read_whole(&self, file: &str) -> Result<Vec<u8>, String> {
        match self {
            Disk::Here => super::read(file),
            Disk::Wsl(distro) => distro.script(r#"cat -- "$1""#, &[file], &[]),
        }
    }

    pub fn make_dir(&self, dir: &str) -> Result<(), String> {
        match self {
            Disk::Here => make_dirs(dir),
            Disk::Wsl(distro) => distro.script(r#"mkdir -p -m 700 -- "$1""#, &[dir], &[]).map(drop),
        }
    }

    pub fn symlink(&self, link: &str, target: &str) -> Result<(), String> {
        match self {
            Disk::Here => symlink(link, target),
            Disk::Wsl(distro) => {
                distro.script(r#"ln -s -T -- "$1" "$2""#, &[link, target], &[]).map(drop)
            }
        }
    }

    /// Write a new file with `mode`; an existing one fails.
    pub fn write_new(&self, file: &str, content: &[u8], mode: u32) -> Result<(), String> {
        match self {
            Disk::Here => write_new(file, content).and_then(|()| chmod(file, mode)),
            Disk::Wsl(distro) => {
                distro.script(WRITE_NEW, &[file, &format!("{mode:o}")], content).map(drop)
            }
        }
    }

    pub fn remove_file(&self, file: &str) -> Result<(), String> {
        match self {
            Disk::Here => {
                fs::remove_file(file).map_err(|e| node_error(&e, "unlink", Some(file), None))
            }
            Disk::Wsl(distro) => distro.script(r#"rm -- "$1""#, &[file], &[]).map(drop),
        }
    }

    /// Whether files here have more modes than being writable or not.
    pub fn has_modes(&self) -> bool {
        *self != Disk::Here || cfg!(unix)
    }
}

fn text(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).into_owned()
}

fn trimmed(path: &str) -> String {
    match path.trim_end_matches('/') {
        "" => "/".to_owned(),
        path => path.to_owned(),
    }
}

fn stat(file: &str) -> Result<Kind, String> {
    let meta = match fs::symlink_metadata(file) {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Kind::Other),
        Err(e) => return Err(node_error(&e, "lstat", Some(file), None)),
    };
    Ok(if meta.file_type().is_symlink() {
        let link = fs::read_link(file).map_err(|e| node_error(&e, "readlink", Some(file), None))?;
        Kind::Symlink(link.to_string_lossy().into_owned())
    } else if meta.is_dir() {
        Kind::Directory
    } else if meta.is_file() {
        Kind::File { mode: mode_of(&meta), size: meta.len() }
    } else {
        Kind::Other
    })
}

fn read(file: &str, size: u64, limit: u64) -> Result<Option<Vec<u8>>, String> {
    let failed = |e: io::Error| node_error(&e, "open", Some(file), None);
    let before = fs::symlink_metadata(file).map_err(failed)?;
    let mut handle = open_no_follow(file).map_err(failed)?;
    let initial = handle.metadata().map_err(failed)?;
    if !initial.is_file() || !same_inode(&before, &initial) || initial.len() != size {
        return Ok(None);
    }
    let mut content = Vec::new();
    (&mut handle).take(limit).read_to_end(&mut content).map_err(failed)?;
    let last = handle.metadata().map_err(failed)?;
    let same = last.len() == size && last.modified().ok() == initial.modified().ok();
    Ok(same.then_some(content))
}

/// Open for reading without following a link in the last place.
fn open_no_follow(file: &str) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options.open(file)
}

#[cfg(unix)]
fn same_inode(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.ino() == b.ino() && a.dev() == b.dev()
}

#[cfg(not(unix))]
fn same_inode(_a: &fs::Metadata, _b: &fs::Metadata) -> bool {
    true
}
