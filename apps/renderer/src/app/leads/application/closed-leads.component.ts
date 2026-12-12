import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { ButtonComponent, ReachEndDirective } from '../../ui';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadMarkComponent } from '../lead-mark.component';
import { leadProject } from './lead-views';
import { LeadsWorkspace } from './leads-workspace';

/**
 * Closed leads inside the existing Closed view (plan §4.11): their chat, plan
 * and tasks stay readable. Rows open the read-only lead view; bounded pages
 * load as the end of the list nears.
 */
@Component({
  selector: 'ex-closed-leads',
  imports: [ButtonComponent, LeadMarkComponent, ReachEndDirective],
  template: `
    <section class="closed-leads" aria-labelledby="closed-leads-title">
      <h2 id="closed-leads-title">Closed leads</h2>
      @for (row of rows(); track row.id) {
        <button type="button" class="row" [class.selected]="row.id === selected()" [attr.aria-current]="row.id === selected() ? 'true' : null"
          [attr.aria-label]="row.title + ', closed ' + row.closed" (click)="open(row.id)">
          <ex-lead-mark size="sm" [hue]="row.hue" />
          <span class="title">{{ row.title }}</span>
          <span class="when">{{ row.closed }}</span>
        </button>
      } @empty {
        @if (!leads.closedLoading() && !leads.closedError()) { <p>No closed leads.</p> }
      }
      @if (leads.closedLoading()) { <p role="status">Loading closed leads…</p> }
      @if (leads.closedError(); as error) {
        <p role="alert">{{ error }} <button exButton size="sm" variant="ghost" (click)="leads.loadMoreClosed()">Try again</button></p>
      }
      @if (leads.closedHasMore() && !leads.closedError()) {
        <div class="reach-end" aria-hidden="true" [exReachEnd]="!leads.closedLoading()" [reachEndKey]="rows().length" (reachEnd)="leads.loadMoreClosed()"></div>
      }
    </section>`,
  styles: `
    .closed-leads { display: flex; flex-direction: column; gap: var(--space-1); padding: 0 var(--space-1) var(--space-3); }
    /* Sticks while the rows pass beneath, like every sidebar section heading (see WorkspaceNavigation). */
    h2 { position: sticky; top: calc(-1 * var(--outline-heading-gap, var(--space-2))); z-index: 5; display: flex; align-items: center; box-sizing: content-box; height: var(--outline-heading-height, auto); margin: 0; padding: var(--outline-heading-gap, var(--space-2)) var(--space-1) 0; background: var(--outline-sticky-surface, var(--surface)); color: var(--ink-muted); font-size: var(--text-overline-size); font-weight: var(--text-overline-weight); letter-spacing: var(--text-overline-tracking); text-transform: uppercase; }
    .reach-end { height: 1px; }
    .row { display: flex; align-items: center; gap: var(--space-2); min-height: 34px; padding: 0 var(--space-2); border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--ink); font: inherit; text-align: left; cursor: pointer; }
    .row:hover, .row.selected { background: var(--surface-sunken); }
    .title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
    .when { flex: none; color: var(--ink-muted); font-size: var(--text-caption-size); }
    p { margin: 0 var(--space-2); color: var(--ink-muted); font-size: var(--text-caption-size); }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClosedLeadsComponent {
  protected readonly leads = inject(LeadsWorkspace).leads;
  private readonly workspace = inject(WorkspaceStore);
  protected readonly selected = computed(() => this.leads.selectedLeadId());
  protected readonly rows = computed(() => this.leads.closedLeads().map(lead => ({
    id: lead.id, title: lead.title, hue: leadProject(lead.projectId, this.workspace.projects()).hue ?? 'steel',
    closed: closedLabel(lead.updatedAt),
  })));
  protected open(leadId: number): void { this.leads.open('lead', { leadId }); }
}

function closedLabel(at: string): string {
  const time = Date.parse(at);
  return Number.isNaN(time) ? '' : new Date(time).toLocaleDateString([], { month: 'short', day: 'numeric' });
}
