import { Injectable, signal } from '@angular/core';

class Brief {
  readonly text = signal('');
  readonly project = signal<number | undefined>(undefined);
  readonly repo = signal<number | undefined>(undefined);
  readonly lead = signal<boolean | undefined>(undefined);
}

/** Machine-local reading state. A tab interruption destroys its screen,
 * so keep the selected list and unfinished briefs with the tab's owner. */
@Injectable()
export class WorkPlaces {
  readonly closed = signal<number | null>(null);
  readonly page = signal<{ scopeId: string; projectId: number; cursor: string } | null>(null);
  readonly archive = signal<number | null>(null);
  private readonly briefs = new Map<string, Brief>();

  brief(path: string): Brief {
    const draft = this.briefs.get(path) ?? new Brief();
    this.briefs.delete(path);
    this.briefs.set(path, draft);
    // Keep at most one stack of forms in memory. A brief is never an outbox.
    if (this.briefs.size > 12) this.briefs.delete(this.briefs.keys().next().value!);
    return draft;
  }
}
