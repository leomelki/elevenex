use std::{borrow::Cow, error::Error as StdError, fmt};

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// What went wrong, in terms a caller can act on. Maps one to one to HTTP.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Invalid,
    Forbidden,
    NotFound,
    /// The request was valid but the current state does not allow it.
    Conflict,
    TooLarge,
    /// Retrying later may work: a dependency is busy, starting or offline.
    Unavailable,
    Timeout,
    Internal,
}

/// An error that can cross a crate boundary.
///
/// `message` is written for the person using the app. Put diagnostics in the
/// source error, which is logged and never sent to a client.
pub struct Error(Box<Inner>);

struct Inner {
    kind: Kind,
    code: Option<Cow<'static, str>>,
    message: Cow<'static, str>,
    source: Option<Box<dyn StdError + Send + Sync>>,
}

impl Error {
    pub fn new(kind: Kind, message: impl Into<Cow<'static, str>>) -> Self {
        Self(Box::new(Inner { kind, code: None, message: message.into(), source: None }))
    }
    pub fn invalid(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(Kind::Invalid, message)
    }
    pub fn forbidden(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(Kind::Forbidden, message)
    }
    pub fn not_found(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(Kind::NotFound, message)
    }
    pub fn conflict(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(Kind::Conflict, message)
    }
    pub fn too_large(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(Kind::TooLarge, message)
    }
    pub fn unavailable(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(Kind::Unavailable, message)
    }
    pub fn timeout(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(Kind::Timeout, message)
    }
    pub fn internal(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(Kind::Internal, message)
    }

    /// A stable machine-readable reason, matched by clients. `[a-z0-9_-]{1,80}`.
    pub fn code(mut self, code: impl Into<Cow<'static, str>>) -> Self {
        self.0.code = Some(code.into());
        self
    }
    pub fn source_error(mut self, source: impl Into<Box<dyn StdError + Send + Sync>>) -> Self {
        self.0.source = Some(source.into());
        self
    }

    pub fn kind(&self) -> Kind {
        self.0.kind
    }
    pub fn code_str(&self) -> Option<&str> {
        self.0.code.as_deref()
    }
    pub fn message(&self) -> &str {
        &self.0.message
    }
    pub fn has_code(&self, code: &str) -> bool {
        self.code_str() == Some(code)
    }
    /// Coalesced callers each need their own error. The source stays with the first.
    pub fn duplicate(&self) -> Self {
        Self(Box::new(Inner {
            kind: self.0.kind,
            code: self.0.code.clone(),
            message: self.0.message.clone(),
            source: None,
        }))
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0.message)
    }
}
impl fmt::Debug for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self.0.kind)?;
        if let Some(code) = &self.0.code {
            write!(f, "[{code}]")?;
        }
        write!(f, ": {}", self.0.message)?;
        let mut source = self.0.source.as_deref().map(|e| e as &dyn StdError);
        while let Some(error) = source {
            write!(f, ": {error}")?;
            source = error.source();
        }
        Ok(())
    }
}
impl StdError for Error {
    fn source(&self) -> Option<&(dyn StdError + 'static)> {
        self.0.source.as_deref().map(|e| e as _)
    }
}

/// Unexpected I/O is internal unless the call site says otherwise with [`Context`].
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::internal("A file or process operation failed.").source_error(error)
    }
}
impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Self::internal("Unexpected data format.").source_error(error)
    }
}

/// Attach a readable message while keeping the original error for the log.
pub trait Context<T> {
    fn context(self, kind: Kind, message: impl Into<Cow<'static, str>>) -> Result<T>;
}
impl<T, E: Into<Box<dyn StdError + Send + Sync>>> Context<T> for std::result::Result<T, E> {
    fn context(self, kind: Kind, message: impl Into<Cow<'static, str>>) -> Result<T> {
        self.map_err(|error| Error::new(kind, message).source_error(error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_diagnostics_out_of_the_message() {
        let io = std::io::Error::other("token=secret");
        let error = Error::from(io);
        assert!(!error.to_string().contains("secret"));
        assert!(format!("{error:?}").contains("secret"));
        assert!(!format!("{:?}", error.duplicate()).contains("secret"));
    }
}
