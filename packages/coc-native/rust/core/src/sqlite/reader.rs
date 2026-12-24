//! Several reads on one pooled connection, and rows read without a copy.
//! Nothing of the SQLite library shows here, so that callers don't depend on it.

use rusqlite::Connection;

use super::{bind, query, Database, Engine, Error, Parameters, Result, Row, SqliteRow, Value};
use crate::postgres::{Server, Session};

/// A column's value as the database holds it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ValueRef<'a> {
    Null,
    Integer(i64),
    Real(f64),
    Text(&'a str),
    Blob(&'a [u8]),
}

enum Source<'a> {
    Sqlite(&'a SqliteRow<'a>),
    Postgres(&'a [Value]),
}

/// A result row, valid until the next one is read.
pub struct RowRef<'a> {
    row: Source<'a>,
    columns: &'a [String],
}

impl<'a> RowRef<'a> {
    /// Column names, in the statement's order.
    pub fn columns(&self) -> &'a [String] {
        self.columns
    }

    pub fn value(&self, index: usize) -> Result<ValueRef<'a>> {
        let row = match self.row {
            Source::Sqlite(row) => row,
            Source::Postgres(values) => {
                return Ok(match values.get(index) {
                    Some(Value::Null) => ValueRef::Null,
                    Some(Value::Integer(value)) => ValueRef::Integer(*value),
                    Some(Value::Real(value)) => ValueRef::Real(*value),
                    Some(Value::Text(value)) => ValueRef::Text(value),
                    Some(Value::Blob(value)) => ValueRef::Blob(value),
                    None => return Err(Error::InvalidColumn(index.to_string())),
                })
            }
        };
        Ok(match row.get_ref(index)? {
            rusqlite::types::ValueRef::Null => ValueRef::Null,
            rusqlite::types::ValueRef::Integer(value) => ValueRef::Integer(value),
            rusqlite::types::ValueRef::Real(value) => ValueRef::Real(value),
            rusqlite::types::ValueRef::Text(bytes) => ValueRef::Text(
                std::str::from_utf8(bytes)
                    .map_err(|error| rusqlite::Error::Utf8Error(index, error))?,
            ),
            rusqlite::types::ValueRef::Blob(bytes) => ValueRef::Blob(bytes),
        })
    }

    /// The text of a column that must hold one, such as an id.
    pub fn text(&self, column: &str) -> Result<&'a str> {
        let index = self.columns.iter().position(|name| name == column);
        match index.map(|index| self.value(index)).transpose()? {
            Some(ValueRef::Text(text)) => Ok(text),
            _ => Err(Error::InvalidColumn(column.to_owned())),
        }
    }
}

enum Link<'c> {
    Sqlite(&'c Connection),
    Postgres(&'c Server, &'c Session),
}

/// Reads on one connection; see [`Database::read`].
pub struct Reader<'c> {
    connection: Link<'c>,
}

impl Reader<'_> {
    pub fn all(&self, sql: &str, parameters: &Parameters) -> Result<Vec<Row>> {
        match self.connection {
            Link::Sqlite(connection) => query(connection, sql, parameters),
            Link::Postgres(_, session) => session.query(sql, parameters)?.into_rows(),
        }
    }

    /// The first column of the first row, a whole number such as a count.
    pub fn integer(&self, sql: &str, parameters: &Parameters) -> Result<i64> {
        let mut found = None;
        self.each(sql, parameters, |row| {
            found = found.or(Some(match row.value(0)? {
                ValueRef::Integer(value) => value,
                _ => return Err(Error::InvalidColumn(row.columns()[0].clone())),
            }));
            Ok(())
        })?;
        found.ok_or(Error::Sqlite(rusqlite::Error::QueryReturnedNoRows))
    }

    /// Visit each row as it is read, without keeping them all in memory.
    pub fn each(
        &self,
        sql: &str,
        parameters: &Parameters,
        mut visit: impl FnMut(&RowRef<'_>) -> Result<()>,
    ) -> Result<()> {
        let connection = match self.connection {
            Link::Sqlite(connection) => connection,
            Link::Postgres(_, session) => {
                let answer = session.query(sql, parameters)?;
                for row in 0..answer.rows.len() {
                    let values = answer.values(row)?;
                    visit(&RowRef { row: Source::Postgres(&values), columns: &answer.columns })?;
                }
                return Ok(());
            }
        };
        let mut statement = connection.prepare(sql)?;
        let columns: Vec<String> = statement.column_names().map(ToString::to_string).collect();
        bind(&mut statement, parameters)?;
        let mut cursor = statement.raw_query();
        while let Some(row) = cursor.next()? {
            visit(&RowRef { row: Source::Sqlite(row), columns: &columns })?;
        }
        Ok(())
    }

    /// Run reads that must all see the database at one moment.
    pub fn snapshot<T>(&self, reads: impl FnOnce() -> Result<T>) -> Result<T> {
        let connection = match self.connection {
            Link::Sqlite(connection) => connection,
            Link::Postgres(_, session) => return session.snapshot(reads),
        };
        let snapshot = connection.unchecked_transaction()?;
        let value = reads()?;
        snapshot.commit()?;
        Ok(value)
    }

    pub fn schema_version(&self) -> Result<i64> {
        match self.connection {
            Link::Sqlite(connection) => file_version(connection),
            Link::Postgres(server, _) => server.schema_version(),
        }
    }
}

fn file_version(connection: &Connection) -> Result<i64> {
    Reader { connection: Link::Sqlite(connection) }
        .integer("PRAGMA user_version", &Parameters::None)
}

impl Database {
    /// Read from a pooled connection, or from the writer's for `:memory:`.
    pub fn read<T>(&self, reads: impl FnOnce(&Reader<'_>) -> Result<T>) -> Result<T> {
        match &self.engine {
            Engine::Sqlite(_) => self.with_read_connection(|connection| {
                reads(&Reader { connection: Link::Sqlite(connection) })
            }),
            Engine::Postgres(server) => server
                .read(|session| reads(&Reader { connection: Link::Postgres(server, session) })),
        }
    }

    /// The schema version the database was stamped with; 0 for a new one.
    pub fn schema_version(&self) -> Result<i64> {
        match &self.engine {
            Engine::Sqlite(_) => self.with_writer(file_version),
            Engine::Postgres(server) => server.schema_version(),
        }
    }

    pub fn set_schema_version(&self, version: i64) -> Result<()> {
        match &self.engine {
            Engine::Sqlite(_) => self.exec(&format!("PRAGMA user_version = {version}")),
            Engine::Postgres(server) => server.set_schema_version(version),
        }
    }

    pub fn has_table(&self, table: &str) -> Result<bool> {
        if let Engine::Postgres(server) = &self.engine {
            return server.has_table(table);
        }
        let found = self
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(&Parameters::Positional(vec![Value::Text(table.to_owned())]))?;
        Ok(found.is_some())
    }

    /// A table's column names; none when there is no such table.
    pub fn columns(&self, table: &str) -> Result<Vec<String>> {
        if let Engine::Postgres(server) = &self.engine {
            return server.columns(table);
        }
        let columns = self.pragma(&format!("table_info({table})"))?;
        Ok(columns
            .into_iter()
            .filter_map(|mut column| match column.remove("name") {
                Some(Value::Text(name)) => Some(name),
                _ => None,
            })
            .collect())
    }
}
