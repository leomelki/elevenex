//! Files in a checkout.

mod artefacts;
mod attachments;
mod drive;
mod fault;
mod folders;
mod git;
mod kind;
mod path;
mod prune;
mod reference;
mod root;
mod search;
mod stage;
mod version;
mod watch;

pub use artefacts::{
    Address, Artefact, Artefacts, Chart, ChartKind, Check, Contents, DOCUMENT_STYLE, Draft,
    DraftFile, Excerpt, Finding, Format, Issue, Page, Part, Point, SavedFile, Series, Source,
};
pub use attachments::{Attachment, Attachments};
pub use drive::is_remote;
pub use folders::{FolderSuggestion, repository_name, suggest_folders};
pub use git::{Answer, GitFiles, Pick};
pub use kind::content_type;
pub use path::TreePath;
pub use reference::{Link, Media, MediaKind, MediaSources, Target};
pub use root::{
    Chunks, Copied, Document, Entry, Expected, FileReader, Listing, Removal, Root, Saved, Stat,
    What,
};
pub use search::{FileHits, Hit, Hits, NameQuery, Names, Omitted, Search, TextQuery};
pub use stage::{Staged, Staging};
pub use version::{Digest, Version};
pub use watch::{Changes, Depth, Gone, Touched, Watches, Watching};
