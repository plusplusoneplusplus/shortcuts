//! Values on their way to Postgres and back.

use std::error::Error as StdError;

use tokio_postgres::types::private::BytesMut;
use tokio_postgres::types::{to_sql_checked, FromSql, IsNull, ToSql, Type};
use tokio_postgres::Row as PostgresRow;

use crate::sqlite::{Error, Result, Value};

type Failure = Box<dyn StdError + Sync + Send>;

/// A value bound as the type its place in the statement has, the way SQLite
/// turns a value into its column's type.
#[derive(Debug)]
pub struct Bound(pub Value);

impl ToSql for Bound {
    fn to_sql(&self, ty: &Type, out: &mut BytesMut) -> std::result::Result<IsNull, Failure> {
        let wrong = || -> Failure { format!("a {ty} can't hold {:?}", self.0).into() };
        if self.0 == Value::Null {
            return Ok(IsNull::Yes);
        }
        match *ty {
            Type::INT8 | Type::INT4 | Type::INT2 | Type::BOOL => {
                let number = match &self.0 {
                    Value::Integer(number) => *number,
                    // Times and counts from JavaScript can have a fraction.
                    Value::Real(number) if number.is_finite() => number.round() as i64,
                    Value::Text(text) => text.trim().parse()?,
                    _ => return Err(wrong()),
                };
                match *ty {
                    Type::INT8 => number.to_sql(ty, out),
                    Type::INT4 => i32::try_from(number)?.to_sql(ty, out),
                    Type::INT2 => i16::try_from(number)?.to_sql(ty, out),
                    _ => (number != 0).to_sql(ty, out),
                }
            }
            Type::FLOAT8 | Type::FLOAT4 => {
                let number = match &self.0 {
                    Value::Integer(number) => *number as f64,
                    Value::Real(number) => *number,
                    Value::Text(text) => text.trim().parse()?,
                    _ => return Err(wrong()),
                };
                if *ty == Type::FLOAT8 {
                    number.to_sql(ty, out)
                } else {
                    (number as f32).to_sql(ty, out)
                }
            }
            Type::BYTEA => match &self.0 {
                Value::Blob(bytes) => bytes.to_sql(ty, out),
                _ => Err(wrong()),
            },
            _ => {
                match &self.0 {
                    // Postgres text can't hold a NUL.
                    Value::Text(text) if text.contains('\0') => {
                        out.extend_from_slice(text.replace('\0', "\u{fffd}").as_bytes());
                    }
                    Value::Text(text) => out.extend_from_slice(text.as_bytes()),
                    Value::Integer(number) => out.extend_from_slice(number.to_string().as_bytes()),
                    Value::Real(number) => out.extend_from_slice(number.to_string().as_bytes()),
                    _ => return Err(wrong()),
                }
                Ok(IsNull::No)
            }
        }
    }

    fn accepts(ty: &Type) -> bool {
        // Any other type would need its own binary form.
        matches!(
            *ty,
            Type::INT8
                | Type::INT4
                | Type::INT2
                | Type::BOOL
                | Type::FLOAT8
                | Type::FLOAT4
                | Type::BYTEA
                | Type::TEXT
                | Type::VARCHAR
                | Type::JSON
                | Type::NAME
                | Type::UNKNOWN
        )
    }

    to_sql_checked!();
}

/// A column as it came, with its type.
struct Raw(Value);

impl<'a> FromSql<'a> for Raw {
    fn from_sql(ty: &Type, raw: &'a [u8]) -> std::result::Result<Self, Failure> {
        Ok(Self(match *ty {
            Type::BOOL => Value::Integer(bool::from_sql(ty, raw)?.into()),
            Type::INT2 => Value::Integer(i16::from_sql(ty, raw)?.into()),
            Type::INT4 => Value::Integer(i32::from_sql(ty, raw)?.into()),
            Type::INT8 => Value::Integer(i64::from_sql(ty, raw)?),
            Type::FLOAT4 => Value::Real(f32::from_sql(ty, raw)?.into()),
            Type::FLOAT8 => Value::Real(f64::from_sql(ty, raw)?),
            Type::NUMERIC => numeric(raw).ok_or("a number CoC can't read")?,
            Type::BYTEA => Value::Blob(raw.to_vec()),
            _ => Value::Text(String::from_utf8(raw.to_vec())?),
        }))
    }

    fn from_sql_null(_: &Type) -> std::result::Result<Self, Failure> {
        Ok(Self(Value::Null))
    }

    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::NUMERIC | Type::VOID) || <Bound as ToSql>::accepts(ty)
    }
}

/// A `numeric`, which is what Postgres's `SUM` and `AVG` of whole numbers
/// give: a whole number when it has no decimals.
fn numeric(raw: &[u8]) -> Option<Value> {
    let mut words = raw.as_chunks().0.iter().map(|word| u16::from_be_bytes(*word));
    let (count, weight) = (words.next()?, words.next()? as i16);
    let (sign, decimals) = (words.next()?, words.next()?);
    let digits: Vec<u16> = words.take(count.into()).collect();
    let negative = match sign {
        0x0000 => false,
        0x4000 => true,
        _ => return None,
    };
    if decimals == 0 {
        let mut whole: i64 = 0;
        for place in 0..=i32::from(weight) {
            let digit = digits.get(place as usize).copied().unwrap_or(0);
            whole = whole.checked_mul(10_000)?.checked_add(digit.into())?;
        }
        return Some(Value::Integer(if negative { -whole } else { whole }));
    }
    let mut number = 0.0;
    for (place, digit) in digits.iter().enumerate() {
        number += f64::from(*digit) * 10_000_f64.powi(i32::from(weight) - place as i32);
    }
    Some(Value::Real(if negative { -number } else { number }))
}

pub fn read_row(row: &PostgresRow) -> Result<Vec<Value>> {
    (0..row.len())
        .map(|index| {
            row.try_get::<_, Raw>(index)
                .map(|raw| raw.0)
                .map_err(|_| Error::InvalidColumn(row.columns()[index].name().to_owned()))
        })
        .collect()
}
