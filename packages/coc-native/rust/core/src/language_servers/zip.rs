//! Minimal reader for release archives published as `.zip`: regular files,
//! stored or deflated, keeping the executable bit. Callers check the archive's
//! SHA-256 first, so entries' own checksums are not read again.

use std::fs;
use std::path::Path;

use crate::plugins::tar::inflate;

const BROKEN: &str = "The archive is damaged.";
const END_RECORD: &[u8] = b"PK\x05\x06";
const CENTRAL_ENTRY: &[u8] = b"PK\x01\x02";
const LOCAL_ENTRY: &[u8] = b"PK\x03\x04";
const END_RECORD_BYTES: usize = 22;
const CENTRAL_ENTRY_BYTES: usize = 46;
const LOCAL_ENTRY_BYTES: usize = 30;

pub fn is_zip(archive: &[u8]) -> bool {
    archive.starts_with(LOCAL_ENTRY)
}

fn number(bytes: &[u8], at: usize, length: usize) -> Result<usize, String> {
    let field = bytes.get(at..at + length).ok_or(BROKEN)?;
    Ok(field.iter().rev().fold(0, |value, byte| value << 8 | usize::from(*byte)))
}

fn record<'a>(bytes: &'a [u8], at: usize, signature: &[u8]) -> Result<&'a [u8], String> {
    let record = bytes.get(at..).filter(|record| record.starts_with(signature));
    Ok(record.ok_or(BROKEN)?)
}

/// A path that stays inside the target folder on every platform.
fn is_inside(name: &str) -> bool {
    !name.contains(['\\', ':'])
        && name.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
}

/// Unpacks `archive` into the new folder `dir`.
pub fn extract_zip(archive: &[u8], dir: &Path) -> Result<(), String> {
    let end = archive.windows(END_RECORD.len()).rposition(|bytes| bytes == END_RECORD);
    let end = end.filter(|at| at + END_RECORD_BYTES <= archive.len()).ok_or(BROKEN)?;
    let count = number(archive, end + 10, 2)?;
    let mut at = number(archive, end + 16, 4)?;
    fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    for _ in 0..count {
        let entry = record(archive, at, CENTRAL_ENTRY)?;
        let name_length = number(entry, 28, 2)?;
        let name = entry.get(CENTRAL_ENTRY_BYTES..CENTRAL_ENTRY_BYTES + name_length);
        let name = std::str::from_utf8(name.ok_or(BROKEN)?).map_err(|_| BROKEN)?;
        at += CENTRAL_ENTRY_BYTES + name_length + number(entry, 30, 2)? + number(entry, 32, 2)?;
        if name.ends_with('/') {
            continue;
        }
        if !is_inside(name) {
            return Err(format!("The archive holds an unexpected path: {name}"));
        }

        let local = record(archive, number(entry, 42, 4)?, LOCAL_ENTRY)?;
        let start = LOCAL_ENTRY_BYTES + number(local, 26, 2)? + number(local, 28, 2)?;
        let packed = local.get(start..start + number(entry, 20, 4)?).ok_or(BROKEN)?;
        let content = match number(entry, 10, 2)? {
            0 => packed.to_vec(),
            8 => inflate(packed)?,
            _ => return Err("The archive uses an unsupported compression.".to_owned()),
        };
        if content.len() != number(entry, 24, 4)? {
            return Err(BROKEN.to_owned());
        }
        write_file(&dir.join(name), &content, number(entry, 38, 4)? >> 16 & 0o111 != 0)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn write_file(path: &Path, content: &[u8], executable: bool) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, content)?;
    #[cfg(unix)]
    if executable {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(not(unix))]
    let _ = executable;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `bin/tool` (deflated, executable) and `README` (stored).
    const ARCHIVE: &str =
        "504b03041400000008000000215c343766680a000000640000000800000062696e2f746f6f6c2bc9\
        cfcf5128a12d0100504b03041400000000000000215ce178727b0700000007000000060000005245\
        41444d4572656164206d65504b010214031400000008000000215c343766680a0000006400000008\
        0000000000000000000000ed810000000062696e2f746f6f6c504b01021403140000000000000021\
        5ce178727b0700000007000000060000000000000000000000a48130000000524541444d45504b05\
        0600000000020002006a0000005b0000000000";
    /// One entry, `../out`.
    const ESCAPING: &str =
        "504b03041400000000000000215c8316dc8c0100000001000000060000002e2e2f6f757478504b01\
        0214031400000000000000215c8316dc8c0100000001000000060000000000000000000000a48100\
        0000002e2e2f6f7574504b0506000000000100010034000000250000000000";

    fn bytes(hex: &str) -> Vec<u8> {
        let digits = (0..hex.len()).step_by(2);
        digits.map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap()).collect()
    }

    #[test]
    fn unpacks_files_and_keeps_the_executable_bit() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("server");
        extract_zip(&bytes(ARCHIVE), &target).unwrap();
        assert_eq!(fs::read_to_string(target.join("bin/tool")).unwrap(), "tool ".repeat(20));
        assert_eq!(fs::read_to_string(target.join("README")).unwrap(), "read me");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |name| fs::metadata(target.join(name)).unwrap().permissions().mode();
            assert_eq!((mode("bin/tool") & 0o111, mode("README") & 0o111), (0o111, 0));
        }
    }

    #[test]
    fn refuses_paths_outside_the_folder_and_damaged_archives() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("server");
        assert!(extract_zip(&bytes(ESCAPING), &target).unwrap_err().contains("../out"));
        assert!(!dir.path().join("out").exists());

        let archive = bytes(ARCHIVE);
        for length in 0..archive.len() {
            assert!(extract_zip(&archive[..length], &target).is_err(), "cut at {length}");
        }
    }
}
