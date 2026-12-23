//! Large data between servers. An event carries at most
//! [`peer_delivery::MAX_EVENT_BYTES`]; anything bigger is shared:
//!
//! 1. The sender copies the data into its data folder and queues a small
//!    [`DATA_READY`] event (id, type, size, SHA-256, the caller's metadata),
//!    which travels like any event: at least once, in order, run once.
//! 2. The receiver notes it. The bytes then move in pieces of
//!    [`peer_delivery::CHUNK_BYTES`] by whichever server can dial: a receiver
//!    that dials the sender pulls them with `Fetch`, a sender that dials the
//!    receiver pushes them with `Put`. A piece lands only where the
//!    receiver's copy ends ([`peer_delivery::accept_chunk`]), so after a drop
//!    either side goes on from there, and two paths at once do no harm.
//! 3. With every byte here and the hash checked, the receiver runs the
//!    handler for the data's type once (through [`super::receive`], under the
//!    id `<data id>:data`) with `{ meta, path, size, sha256 }`. The file is
//!    removed once the handler has returned, so it must copy what it keeps.
//!
//! The sender keeps the data until the receiver has it all, at most 24 hours;
//! the receiver keeps a partial copy 48 hours.

use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use coc_api_core::peer_delivery;
use sha2::{Digest, Sha256};

use super::store::{DataIn, DataOut, Store};

/// The event that announces shared data.
pub const DATA_READY: &str = "peer.data";

/// What [`DATA_READY`] carries.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Ready {
    pub id: String,
    #[serde(rename = "type")]
    pub data_type: String,
    pub size: i64,
    pub sha256: String,
    /// The caller's metadata, as JSON.
    pub meta: String,
}

/// Where a piece write left the receiver's copy.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PutOutcome {
    pub next: i64,
    pub done: bool,
    pub known: bool,
}

/// The data folder: `out/<id>` for data shared from here, `in/<sender
/// hash>/<id>` for data coming in.
pub struct DataDir {
    root: PathBuf,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A file name for an id or identity, whatever characters it has.
fn safe(name: &str) -> String {
    hex(&Sha256::digest(name.as_bytes()))[..32].to_owned()
}

fn io(e: std::io::Error) -> String {
    e.to_string()
}

impl DataDir {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub fn out_path(&self, id: &str) -> PathBuf {
        self.root.join("out").join(safe(id))
    }

    pub fn in_path(&self, sender: &str, id: &str) -> PathBuf {
        self.root.join("in").join(safe(sender)).join(safe(id))
    }

    /// Copy `source` in as data shared under `id`; returns its size and hash.
    pub fn take(&self, id: &str, source: &Path) -> Result<(i64, String), String> {
        let path = self.out_path(id);
        fs::create_dir_all(path.parent().expect("out dir")).map_err(io)?;
        let mut input = fs::File::open(source).map_err(|e| format!("{}: {e}", source.display()))?;
        let mut output = fs::File::create(&path).map_err(io)?;
        let mut hash = Sha256::new();
        let mut size = 0i64;
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = input.read(&mut buf).map_err(io)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
            output.write_all(&buf[..n]).map_err(io)?;
            size += n as i64;
        }
        output.sync_all().map_err(io)?;
        Ok((size, hex(&hash.finalize())))
    }

    /// The piece of outgoing data `id` from `offset` (empty at the end).
    pub fn read_out(&self, data: &DataOut, offset: i64) -> Result<Vec<u8>, String> {
        let len = peer_delivery::chunk_len(offset.max(0) as u64, data.size.max(0) as u64);
        if len == 0 {
            return Ok(Vec::new());
        }
        let mut file = fs::File::open(self.out_path(&data.id)).map_err(io)?;
        file.seek(SeekFrom::Start(offset as u64)).map_err(io)?;
        let mut buf = vec![0u8; len as usize];
        file.read_exact(&mut buf).map_err(io)?;
        Ok(buf)
    }

    pub fn remove_out(&self, id: &str) {
        let _ = fs::remove_file(self.out_path(id));
    }

    pub fn remove_in(&self, sender: &str, id: &str) {
        let _ = fs::remove_file(self.in_path(sender, id));
    }

    /// Write a piece of incoming data where the copy ends, by
    /// [`peer_delivery::accept_chunk`]; checks the hash once all is here
    /// (a bad copy starts over). The store row is updated to match.
    pub fn write_in(
        &self,
        store: &Store,
        sender: &str,
        data: &DataIn,
        offset: i64,
        chunk: &[u8],
    ) -> Result<PutOutcome, String> {
        if data.done {
            return Ok(PutOutcome { next: data.size, done: true, known: true });
        }
        let size = data.size.max(0) as u64;
        let received = (data.received.max(0) as u64).min(size);
        let next =
            peer_delivery::accept_chunk(received, offset.max(0) as u64, chunk.len() as u64, size);
        if next == received {
            return Ok(PutOutcome { next: received as i64, done: false, known: true });
        }
        let path = self.in_path(sender, &data.id);
        fs::create_dir_all(path.parent().expect("in dir")).map_err(io)?;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(&path)
            .map_err(io)?;
        // Anything past the copy's end is a piece that never got recorded.
        file.set_len(received).map_err(io)?;
        file.seek(SeekFrom::Start(received)).map_err(io)?;
        file.write_all(chunk).map_err(io)?;
        file.sync_all().map_err(io)?;
        if next < size {
            store.set_data_in(sender, &data.id, next as i64, false)?;
            return Ok(PutOutcome { next: next as i64, done: false, known: true });
        }
        if self.hash_in(sender, &data.id)? == data.sha256 {
            store.set_data_in(sender, &data.id, next as i64, true)?;
            Ok(PutOutcome { next: next as i64, done: true, known: true })
        } else {
            let _ = fs::remove_file(&path);
            store.set_data_in(sender, &data.id, 0, false)?;
            Ok(PutOutcome { next: 0, done: false, known: true })
        }
    }

    fn hash_in(&self, sender: &str, id: &str) -> Result<String, String> {
        let mut file = fs::File::open(self.in_path(sender, id)).map_err(io)?;
        let mut hash = Sha256::new();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buf).map_err(io)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
        }
        Ok(hex(&hash.finalize()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(content: &[u8]) -> (tempfile::TempDir, DataDir, Store, DataIn) {
        let dir = tempfile::tempdir().unwrap();
        let data = DataDir::new(dir.path().join("data"));
        let source = dir.path().join("source");
        fs::write(&source, content).unwrap();
        let (size, sha256) = data.take("d1", &source).unwrap();
        let store = Store::open_in_memory().unwrap();
        let row = DataIn {
            id: "d1".into(),
            data_type: "t".into(),
            meta: "{}".into(),
            size,
            sha256,
            received: 0,
            done: false,
            handled: false,
        };
        store.add_data_in("s", &row, 0).unwrap();
        (dir, data, store, row)
    }

    fn current(store: &Store) -> DataIn {
        store.data_in("s", "d1").unwrap().unwrap()
    }

    #[test]
    fn pieces_out_of_place_are_refused_and_the_copy_resumes() {
        let (_dir, data, store, _) = setup(b"0123456789");
        assert_eq!(data.write_in(&store, "s", &current(&store), 4, b"4567").unwrap().next, 0);
        assert_eq!(data.write_in(&store, "s", &current(&store), 0, b"0123").unwrap().next, 4);
        // A repeat of the same piece changes nothing.
        assert_eq!(data.write_in(&store, "s", &current(&store), 0, b"0123").unwrap().next, 4);
        let done = data.write_in(&store, "s", &current(&store), 4, b"456789").unwrap();
        assert_eq!(done, PutOutcome { next: 10, done: true, known: true });
        assert_eq!(fs::read(data.in_path("s", "d1")).unwrap(), b"0123456789");
        assert!(current(&store).done);
    }

    #[test]
    fn a_copy_that_does_not_match_its_hash_starts_over() {
        let (_dir, data, store, _) = setup(b"abcdef");
        data.write_in(&store, "s", &current(&store), 0, b"abc").unwrap();
        let bad = data.write_in(&store, "s", &current(&store), 3, b"XYZ").unwrap();
        assert_eq!(bad, PutOutcome { next: 0, done: false, known: true });
        assert_eq!(current(&store).received, 0);
    }

    #[test]
    fn reads_go_in_pieces_and_end_empty() {
        let (_dir, data, _store, row) = setup(b"hello");
        let out = DataOut { id: "d1".into(), peer: "p".into(), size: row.size, sha256: row.sha256 };
        assert_eq!(data.read_out(&out, 0).unwrap(), b"hello");
        assert_eq!(data.read_out(&out, 2).unwrap(), b"llo");
        assert!(data.read_out(&out, 5).unwrap().is_empty());
    }
}
