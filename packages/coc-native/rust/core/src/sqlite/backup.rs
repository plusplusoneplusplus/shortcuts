//! A whole database copied to another file, and whether one is damaged.

use std::path::Path;
use std::time::Duration;

use rusqlite::backup::{Backup, StepResult};
use rusqlite::Connection;

use super::{Database, Error, Result};

/// How long the copy waits for another process that holds the database.
const BUSY_RETRIES: u32 = 100;
const BUSY_WAIT: Duration = Duration::from_millis(100);

impl Database {
    /// Copy the database, as it is at one moment, to the empty or missing file
    /// `to`. Others may go on writing it.
    pub fn back_up(&self, to: &Path) -> Result<()> {
        self.with_writer(|source| {
            let mut copy = Connection::open(to)?;
            {
                let backup = Backup::new(source, &mut copy)?;
                let mut tries = 0;
                // All pages in one step: a write in between would start it over.
                while backup.step(-1)? != StepResult::Done {
                    tries += 1;
                    if tries > BUSY_RETRIES {
                        return Err(Error::Sqlite(rusqlite::Error::SqliteFailure(
                            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
                            Some("another program keeps the database locked".into()),
                        )));
                    }
                    std::thread::sleep(BUSY_WAIT);
                }
            }
            copy.close().map_err(|(_, error)| error)?;
            Ok(())
        })
    }

    /// What `PRAGMA quick_check` finds wrong first; `None` for a sound file.
    pub fn damage(&self) -> Result<Option<String>> {
        self.with_writer(|connection| {
            let found: String =
                connection.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
            Ok((found != "ok").then_some(found))
        })
    }
}
