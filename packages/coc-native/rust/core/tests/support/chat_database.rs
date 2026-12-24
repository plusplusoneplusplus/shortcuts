//! An empty chat database for a test: SQLite in memory, or, with
//! `COC_TEST_POSTGRES` set to the address of a Postgres database, a schema of
//! its own there. So the same tests check both.

use std::sync::atomic::{AtomicU32, Ordering};

use coc_native_core::sqlite::Database;

#[allow(dead_code)]
pub fn open() -> Database {
    if is_postgres() {
        open_with_address().0
    } else {
        Database::open(":memory:", false).unwrap()
    }
}

/// A new Postgres one, with the address it is at.
#[allow(dead_code)]
pub fn open_with_address() -> (Database, String) {
    let address = std::env::var("COC_TEST_POSTGRES").unwrap();
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let next = NEXT.fetch_add(1, Ordering::Relaxed);
    let schema = format!("test_{}_{next}", std::process::id());
    let create = format!("DROP SCHEMA IF EXISTS {schema} CASCADE; CREATE SCHEMA {schema}");
    let server = address.clone();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let (client, connection) =
                tokio_postgres::connect(&server, tokio_postgres::NoTls).await.unwrap();
            tokio::spawn(connection);
            client.batch_execute(&create).await.unwrap();
        });
    })
    .join()
    .unwrap();
    let join = if address.contains('?') { '&' } else { '?' };
    let address = format!("{address}{join}options=-csearch_path%3D{schema}");
    (Database::connect(&address).unwrap(), address)
}

#[allow(dead_code)]
pub fn is_postgres() -> bool {
    std::env::var_os("COC_TEST_POSTGRES").is_some_and(|address| !address.is_empty())
}

/// A stored number as it is read back: whole-number columns of a Postgres
/// database round a fraction; SQLite's keep it.
#[allow(dead_code)]
pub fn read_back(number: f64) -> f64 {
    if is_postgres() {
        number.round()
    } else {
        number
    }
}
