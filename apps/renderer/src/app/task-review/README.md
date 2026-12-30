# Task changes review

The Changes panel opens the working-tree comparison for the selected task.
The action under a reply opens its recorded turn. Use **Open in a new window**
in the Changes panel to continue reviewing that comparison separately.

- **Uncommitted changes** compares the working tree with HEAD and includes
  staged, unstaged and untracked files.
- **Last commit** compares HEAD with its first parent, or with the empty tree
  for a root commit.
- **Branch changes** compares the working tree with the merge base of the
  detected upstream base. Local repositories can use the task's starting commit.
- **Turn changes** uses the saved reply's diff. What the agent's own file tools
  reported is a separate source, if there is any.

One header row holds the comparison, its base and head, the file and line totals,
and actions for diff layout and refresh. The file navigator follows the active diff.
Its filter searches the full comparison and keeps the current files visible while
the filter loads. At compact widths the filter is in the file picker. Viewed
progress counts every matching file, including files outside the viewport.
Marks are local to the open comparison and reset when its revision changes. Unified layout is available at every width. Split layout
appears when the diff column has room for both sides.

The expand controls in the hunk heading's gutter reveal unchanged Git context at
the start, between hunks, and at the end of a file. Between hunks you can expand
from either edge. Each
click loads up to 20 lines in place and keeps the expanded edge in view.
The trailing fold control hides them again. A
file window holds up to 120 expanded lines. Recorded turns provide the context
saved with their patch and **Show more diff lines** when another page is available.

Changes highlights JavaScript, TypeScript, HTML, XML, SVG, CSS, SCSS and Less.
Highlighting works on individual diff lines. Other formats and very long lines
use plain text, and each file window has a fixed token budget.

Diff lint flags conflict markers and whitespace issues in displayed added lines,
inline and as a per-file count. Run project scripts from the task's Terminal.
In a very large repository the list appears before Git has compared and counted everything.
Files without counts say so, and the review reads the exact list by itself once it is there
(`TaskReviewRead.exact`), keeping the file, the page and the marks. When too many files changed to
list, the review says how many. A file with unresolved conflicts is marked **Conflict**.

The scrollbar, navigator and file picker span the entire comparison from the
first response. Wheel through diffs or jump straight to a file using the
navigator (Home and End reach either end). The owner reads metadata in windows
of 100 and keeps up to eight recent pages for the diff stream and navigator.
Only visible diff cards and a few neighbors are mounted. Up to three content
reads run concurrently. The cache keeps sixteen diffs, or the mounted files
if a tall viewport needs more. The backend reuses a byte-bounded summary snapshot for filtering and
file paging. Each file and continuation read verifies the comparison revision and
the diff revision, respectively. Refresh starts a new comparison without changing
the checkout.

Run the standalone component preview at `/review-window`. The native
`task-review.mjs` capture scenario exercises both themes, split view, filtering,
turn changes and compact layout. `changes-infinite-scroll.mjs` crosses a metadata
boundary, jumps to the last file and checks Viewed progress and keyboard focus.
