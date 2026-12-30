use base::Error;
use std::fmt;

/// What a unit of database work returns. `?` accepts both database errors and
/// our own, so checks and queries mix freely inside a transaction.
pub type Outcome<T> = Result<T, Fault>;

pub enum Fault {
    Sql(rusqlite::Error),
    App(Error),
}

impl From<rusqlite::Error> for Fault {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sql(error)
    }
}
impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        Self::App(error)
    }
}
impl From<serde_json::Error> for Fault {
    fn from(error: serde_json::Error) -> Self {
        Self::App(error.into())
    }
}
impl fmt::Debug for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Sql(error) => error.fmt(f),
            Self::App(error) => error.fmt(f),
        }
    }
}

impl Fault {
    /// Whether a UNIQUE or PRIMARY KEY rule refused the write.
    pub fn is_duplicate(&self) -> bool {
        use rusqlite::ffi::{SQLITE_CONSTRAINT_PRIMARYKEY, SQLITE_CONSTRAINT_UNIQUE};
        let Self::Sql(error) = self else { return false };
        error.sqlite_extended_error_code().is_some_and(|code| {
            code == SQLITE_CONSTRAINT_UNIQUE || code == SQLITE_CONSTRAINT_PRIMARYKEY
        })
    }
}

impl From<Fault> for Error {
    fn from(fault: Fault) -> Self {
        match fault {
            Fault::App(error) => error,
            Fault::Sql(rusqlite::Error::QueryReturnedNoRows) => {
                Error::not_found("That item no longer exists.")
            }
            fault if fault.is_duplicate() => match fault {
                Fault::Sql(error) => {
                    Error::conflict("That already exists.").code("duplicate").source_error(error)
                }
                Fault::App(error) => error,
            },
            Fault::Sql(error) => {
                Error::internal("The database operation failed.").source_error(error)
            }
        }
    }
}
