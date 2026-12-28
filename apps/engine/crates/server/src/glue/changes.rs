//! What agents did to files, from `review`'s records in `chat`'s words.

use base::{Result, SessionId};
use chat::{
    ChangeSource, ChangeSummary, ChangedFile, ChangesPage, ChangesRead, Edit, Exchange, FileLines,
    FileStatus, Line, LineKind, LineTotals, TurnChange,
};
use harness::{ItemId, Later, ToolCall, ToolResult};
use review::{Captured, Reported, Source, Turns};
use std::path::Path;

pub struct Recorded(pub Turns);

impl chat::Changes for Recorded {
    fn turns(&self, session: SessionId) -> Later<'_, Result<Vec<(ItemId, TurnChange)>>> {
        Box::pin(async move {
            let nothing = Reported::default();
            let turns = self.0.recorded(session).await?.into_iter().map(|(item, captured)| {
                let unknown = !captured.is_known();
                let shown = Captured::summary(Some(captured), &nothing);
                (item, TurnChange { unknown, summary: shown.map(summary).unwrap_or_default() })
            });
            Ok(turns.collect())
        })
    }

    fn page(
        &self,
        session: SessionId,
        exchange: Exchange,
        read: ChangesRead,
    ) -> Later<'_, Result<ChangesPage>> {
        Box::pin(async move {
            let source = if read.source.is_none() { Source::Net } else { Source::Provider };
            let asked = review::ChangesRead {
                offset: read.offset,
                source,
                path: read.path,
                line_offset: read.line_offset,
                revision: read.revision,
                query: read.query,
            };
            let calls = exchange.edits.iter().filter_map(Edit::parts);
            let reported = Reported::new(calls, &exchange.root);
            let page =
                self.0.page(session, &exchange.turn, exchange.runs, &reported, &asked).await?;
            Ok(ChangesPage {
                revision: page.revision,
                offset: page.offset,
                next_offset: page.next_offset,
                files: summary(page.summary),
                source: read.source,
                content: page.content.map(|content| FileLines {
                    path: content.path,
                    lines: content.lines.into_iter().map(line).collect(),
                    next_offset: content.next_offset,
                    error: content.error,
                }),
            })
        })
    }

    fn reported(&self, calls: &[(&ToolCall, &ToolResult)], root: &Path) -> Option<ChangeSummary> {
        let reported = Reported::new(calls.iter().copied(), root);
        (!reported.is_empty()).then(|| ChangeSummary {
            sources: vec![ChangeSource::Provider],
            ..summary(reported.summary())
        })
    }
}

fn summary(from: review::Summary) -> ChangeSummary {
    let file = |file: review::ChangedFile| ChangedFile {
        added: file.add as u64,
        deleted: file.del as u64,
        path: file.path,
        status: match file.status {
            review::FileStatus::Added => FileStatus::Added,
            review::FileStatus::Modified => FileStatus::Modified,
            review::FileStatus::Deleted => FileStatus::Deleted,
        },
    };
    let reported = from.sources.contains(&Source::Provider);
    ChangeSummary {
        files: from.files.into_iter().map(file).collect(),
        line_totals: from
            .line_totals
            .map(|all| LineTotals { added: all.add as u64, deleted: all.del as u64 }),
        notice: from.notice,
        shared: from.shared,
        sources: if reported { vec![ChangeSource::Provider] } else { Vec::new() },
        total: from.total,
    }
}

fn line(line: review::Line) -> Line {
    Line {
        id: line.id,
        kind: match line.kind {
            review::LineKind::Same => LineKind::Context,
            review::LineKind::Added => LineKind::Added,
            review::LineKind::Removed => LineKind::Deleted,
        },
        old_number: line.old_number,
        new_number: line.new_number,
        text: line.text,
        evidence: line.evidence,
    }
}
