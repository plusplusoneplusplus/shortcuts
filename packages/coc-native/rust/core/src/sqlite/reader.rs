//! Several reads on one pooled connection, and rows read without a copy.
//! Nothing of the SQLite library shows here, so that callers don't depend on it.

use rusqlite::Connection;

use super::{bind, query, Database, Error, Parameters, Result, Row, SqliteRow, Value};

/// A column's value as the database holds it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ValueRef<'a> {
    Null,
    Integer(i64),
    Real(f64),
    Text(&'a str),
    Blob(&'a [u8]),
}

/// A result row, valid until the next one is read.
pub struct RowRef<'a> {
    row: &'a SqliteRow<'a>,
    columns: &'a [String],
}

impl<'a> RowRef<'a> {
    /// Column names, in the statement's order.
    pub fn columns(&self) -> &'a [String] {
        self.columns
    }

    pub fn value(&self, index: usize) -> Result<ValueRef<'a>> {
        Ok(match self.row.get_ref(index)? {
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

/// Reads on one connection; see [`Database::read`].
pub struct Reader<'c> {
    connection: &'c Connection,
}

impl Reader<'_> {
    pub fn all(&self, sql: &str, parameters: &Parameters) -> Result<Vec<Row>> {
        query(self.connection, sql, parameters)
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
        let mut statement = self.connection.prepare(sql)?;
        let columns: Vec<String> = statement.column_names().map(ToString::to_string).collect();
        bind(&mut statement, parameters)?;
        let mut cursor = statement.raw_query();
        while let Some(row) = cursor.next()? {
            visit(&RowRef { row, columns: &columns })?;
        }
        Ok(())
    }

    /// Run reads that must all see the database at one moment.
    pub fn snapshot<T>(&self, reads: impl FnOnce() -> Result<T>) -> Result<T> {
        let snapshot = self.connection.unchecked_transaction()?;
        let value = reads()?;
        snapshot.commit()?;
        Ok(value)
    }

    pub fn schema_version(&self) -> Result<i64> {
        self.integer("PRAGMA user_version", &Parameters::None)
    }
}

impl Database {
    /// Read from a pooled connection, or from the writer's for `:memory:`.
    pub fn read<T>(&self, reads: impl FnOnce(&Reader<'_>) -> Result<T>) -> Result<T> {
        self.with_read_connection(|connection| reads(&Reader { connection }))
    }

    /// The schema version the database was stamped with; 0 for a new one.
    pub fn schema_version(&self) -> Result<i64> {
        self.with_writer(|connection| Reader { connection }.schema_version())
    }

    pub fn set_schema_version(&self, version: i64) -> Result<()> {
        self.exec(&format!("PRAGMA user_version = {version}"))
    }

    pub fn has_table(&self, table: &str) -> Result<bool> {
        let found = self
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(&Parameters::Positional(vec![Value::Text(table.to_owned())]))?;
        Ok(found.is_some())
    }

    /// A table's column names; none when there is no such table.
    pub fn columns(&self, table: &str) -> Result<Vec<String>> {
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
