//! The chat database on a Postgres server instead of in this folder's file.
//!
//! [`SETTING`] in the data folder says so and holds the address. `coc admin
//! move-db` writes it once the chats are there, and removes it once they are
//! back. A server that can't be reached is an error, never a reason to use a
//! file.

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;

use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::schema;
use serde_json::{json, Value};

/// `{"address": "postgres://…"}`. The address holds a password, so only this
/// user can read the file. Node looks for it too (coc's `config.ts`).
const SETTING: &str = "chat-database.json";

/// The address of the Postgres database, when the chats are in one.
pub(crate) fn address(data_dir: &Path) -> Result<Option<String>, String> {
    let file = data_dir.join(SETTING);
    let failed = |reason: String| format!("cannot read {}: {reason}", file.display());
    let text = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(failed(error.to_string())),
    };
    let setting = serde_json::from_str::<Value>(&text).ok();
    let address = setting.as_ref().and_then(|setting| setting["address"].as_str());
    address.map(|address| Some(address.to_owned())).ok_or_else(|| failed("no address in it".into()))
}

pub(crate) fn set_address(data_dir: &Path, address: &str) -> Result<(), String> {
    let write = || {
        // Readable by this user only, from its first moment on.
        let mut file = tempfile::Builder::new().prefix(SETTING).tempfile_in(data_dir)?;
        file.write_all(format!("{:#}\n", json!({ "address": address })).as_bytes())?;
        file.persist(data_dir.join(SETTING)).map_err(|error| error.error)
    };
    write().map(drop).map_err(|error| format!("cannot write {SETTING}: {error}"))
}

pub(crate) fn remove_address(data_dir: &Path) -> Result<(), String> {
    fs::remove_file(data_dir.join(SETTING))
        .map_err(|error| format!("cannot delete {SETTING}: {error}"))
}

/// Open the chat database at `address`, made first when it is new.
pub(crate) fn open(address: &str) -> Result<Database, String> {
    let open = || {
        let database = Database::connect(address)?;
        schema::initialize(&database)?;
        Ok(database)
    };
    open().map_err(|error| match error {
        error @ Error::Unreachable(_) => error.to_string(),
        Error::UnsupportedVersion(version) => format!(
            "the Postgres database has schema v{version}, and this CoC needs v{}",
            schema::SCHEMA_VERSION
        ),
        error => format!("cannot open the Postgres database: {error}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_address_to_this_user() {
        let folder = tempfile::tempdir().unwrap();
        let folder = folder.path();
        assert_eq!(address(folder), Ok(None));
        set_address(folder, "postgres://u:p@h/d").unwrap();
        assert_eq!(address(folder), Ok(Some("postgres://u:p@h/d".into())));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(folder.join(SETTING)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // A damaged setting never means "use the file".
        fs::write(folder.join(SETTING), "{}").unwrap();
        assert!(address(folder).unwrap_err().ends_with("chat-database.json: no address in it"));
        remove_address(folder).unwrap();
        assert_eq!(address(folder), Ok(None));
    }

    #[test]
    fn says_that_the_server_is_not_there() {
        let error = open("postgres://coc@127.0.0.1:1/coc?sslmode=disable").err().unwrap();
        assert!(error.starts_with("CoC can't reach its Postgres database: "), "{error}");
    }
}
