import type { Signal } from '@angular/core';
import type { SessionChatToolSource } from '@elevenex/shared';
import type { MarkdownAsset, MarkdownEmbed } from './markdown/markdown-parser';

/** A viewed image's address in the transcript, independent of its display path. */
export interface ToolImage extends MarkdownEmbed {
  readonly itemId: string;
  readonly mediaId: string;
}
export type ToolImageResolver = (image: ToolImage) => MarkdownAsset | undefined;
export type ToolImageProvider = (images: readonly ToolImage[], signal: AbortSignal) => ToolImageResolver;

/** Original transcript addresses; the connected owner performs bounded reads. */
export interface ToolContentSource {
  readonly outputId?: string;
}
export interface ToolContentRequest {
  readonly itemId: string;
  readonly part: 'text';
}
export interface ToolEvidence {
  readonly presentation: ToolPresentation;
  readonly fullContent?: ToolContentSource;
}
export type ToolDetailsState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly evidence: ToolEvidence }
  | { readonly status: 'error'; readonly reason: 'unavailable' | 'changed' | 'failed' };
export interface ToolDetailsInspection {
  readonly state: Signal<ToolDetailsState>;
  retry(): void;
}
/** The connected owner supplies evidence only while an expanded row observes it. */
export interface ToolDetailsProvider {
  (source: SessionChatToolSource, signal: AbortSignal): ToolDetailsInspection;
  /**
   * Optionally warm a closed row's evidence on hover, focus or press intent.
   * The owner bounds speculative reads, cancels superseded ones and lets a
   * later observer join the read. Plain provider functions omit it.
   */
  readonly prefetch?: (source: SessionChatToolSource) => void;
}

/** Bounded display data supplied by a tool adapter; all strings remain inert text. */
export interface ToolPresentation {
  readonly summary: string;
  readonly meta?: string;
  readonly blocks: readonly ToolBlock[];
  /** Captured shell output; parsed lazily when the tool disclosure is mounted. */
  readonly shell?: ShellToolPresentation;
  readonly outputShortened?: boolean;
  readonly notice?: string;
}
export interface ToolField {
  readonly label: string;
  readonly value: string;
}
export interface ToolListItem {
  readonly label: string;
  readonly detail?: string;
  readonly status?: "pending" | "running" | "done" | "failed";
  /** Scalar properties shown as compact label/value pairs beside the label. */
  readonly facts?: readonly ToolField[];
}
/** A repository path, optionally annotated ("Deleted", "3 matches"). */
export interface ToolFileItem {
  readonly path: string;
  readonly detail?: string;
}
export interface ToolMatchLine {
  readonly line?: number;
  readonly text: string;
  /** A surrounding line rather than a hit. */
  readonly context?: boolean;
}
/** Search hits or references grouped under the file that contains them. */
export interface ToolMatchGroup {
  readonly path: string;
  readonly lines: readonly ToolMatchLine[];
}
/** A web result. The URL opens only through the owner's validated link intent. */
export interface ToolSource {
  readonly title: string;
  readonly url?: string;
  readonly snippet?: string;
}
export interface ToolQuestion {
  readonly header?: string;
  readonly question: string;
  readonly options: readonly { readonly label: string; readonly detail?: string }[];
  /** Recorded answers; an answer outside the options is a free-text reply. */
  readonly answers: readonly string[];
}
export type ToolBlock =
  | {
      readonly kind: "fields";
      readonly title?: string;
      readonly fields: readonly ToolField[];
    }
  /** Secondary request context, such as a search scope, shown as small chips. */
  | {
      readonly kind: "facts";
      readonly title?: string;
      readonly fields: readonly ToolField[];
    }
  | {
      readonly kind: "code";
      readonly title?: string;
      readonly text: string;
      readonly language?: string;
      /** Number lines from here; omitted for output without line positions. */
      readonly startLine?: number;
      readonly meta?: string;
    }
  | {
      readonly kind: "patch";
      readonly title?: string;
      readonly text: string;
      readonly badge?: string;
      /** Highlighting for an untitled change; a titled one uses its path. */
      readonly language?: string;
    }
  | {
      readonly kind: "text";
      readonly title?: string;
      readonly text: string;
      /** `quiet` for request context such as a prompt; `danger` for a failure. */
      readonly tone?: "quiet" | "danger";
    }
  /** Agent-authored prose, rendered inertly by the shared Markdown renderer. */
  | { readonly kind: "markdown"; readonly title?: string; readonly text: string }
  | {
      readonly kind: "diff";
      readonly title?: string;
      readonly before: string;
      readonly after: string;
      readonly badge?: string;
      readonly language?: string;
    }
  | {
      readonly kind: "list";
      readonly title?: string;
      readonly items: readonly ToolListItem[];
    }
  | {
      readonly kind: "files";
      readonly title?: string;
      readonly meta?: string;
      readonly items: readonly ToolFileItem[];
    }
  | {
      readonly kind: "matches";
      readonly title?: string;
      readonly meta?: string;
      readonly groups: readonly ToolMatchGroup[];
    }
  | {
      readonly kind: "sources";
      readonly title?: string;
      readonly items: readonly ToolSource[];
    }
  | {
      readonly kind: "questions";
      readonly title?: string;
      readonly items: readonly ToolQuestion[];
    };

/** Shell facts are provider-neutral; timeline status supplies running/unknown completion. */
export interface ShellToolPresentation {
  readonly command: string;
  readonly directory: string;
  readonly description: string;
  readonly output: string;
  readonly exitCode?: number;
  readonly interrupted: boolean;
  readonly failed: boolean;
  readonly duration?: string;
  readonly commandShortened: boolean;
  readonly outputShortened: boolean;
}
