import { ChangeDetectionStrategy, Component, ElementRef, computed, inject } from '@angular/core';
import { CdkMenuTrigger } from '@angular/cdk/menu';
import { ButtonComponent, DropdownItemComponent, DropdownMenuComponent, IconComponent, ToastComponent, TooltipDirective } from '../../ui';
import { WorkspaceStore } from '../../workspace/workspace.store';
import { LeadMarkComponent } from '../lead-mark.component';
import { LeadsWorkspace } from './leads-workspace';

/**
 * Who drives the selected task (plan §4.7–4.8). For a led task: “Led by X ·
 * Take over”. After you take over: “Yours now · Give back”. Running work is
 * never interrupted by a move.
 */
@Component({
  selector: 'ex-lead-owner-line',
  imports: [ButtonComponent, LeadMarkComponent],
  template: `
    @if (owner(); as owner) {
      <p class="owner" role="note">
        <ex-lead-mark size="sm" [hue]="owner.hue ?? 'steel'" />
        <span>Led by <b>{{ owner.title }}</b> · it answers this agent and gets its reports</span>
        <button exButton size="sm" variant="ghost" data-owner-action [disabled]="leads.moving().has(owner.taskId)" (click)="takeOver(owner.taskId, owner.title)">Take over</button>
      </p>
    } @else if (released(); as released) {
      <p class="owner" role="note">
        <span>Yours now · you took it over from <b>{{ released.leadTitle }}</b></span>
        <button exButton size="sm" variant="ghost" data-owner-action [disabled]="leads.moving().has(released.taskId)" [attr.aria-label]="'Give back to ' + released.leadTitle" (click)="giveBack()">Give back</button>
      </p>
    }`,
  styles: `
    .owner { display: flex; align-items: center; gap: var(--space-2); margin: 0; padding: var(--space-1) var(--space-4); border-bottom: 1px solid var(--line); color: var(--ink-muted); font-size: var(--text-caption-size); }
    .owner span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .owner b { color: var(--ink); font-weight: 600; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LeadOwnerLineComponent {
  private readonly model = inject(LeadsWorkspace);
  protected readonly leads = this.model.leads;
  private readonly workspace = inject(WorkspaceStore);
  private readonly root = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected readonly owner = computed(() => {
    const task = this.workspace.selectedTask();
    if (!task || !this.model.enabled()) return null;
    const owner = this.leads.owners().get(String(task.id));
    if (!owner) return null;
    const row = this.model.rows().find(item => item.id === String(owner.leadId));
    return { taskId: task.id, leadId: owner.leadId, title: row?.title ?? 'its lead', hue: row?.project.hue };
  });
  protected readonly released = computed(() => {
    const task = this.workspace.selectedTask();
    const taken = task && !this.leads.owners().has(String(task.id)) ? this.leads.takenOver().get(task.id) : undefined;
    return task && taken ? { taskId: task.id, taskTitle: task.name, leadId: taken.leadId, leadTitle: taken.leadTitle } : null;
  });

  protected async takeOver(taskId: number, leadTitle: string): Promise<void> {
    const task = this.workspace.selectedTask();
    if (await this.leads.releaseTask(taskId, { task: task?.name ?? 'This task', lead: leadTitle })) this.focusAction();
  }
  protected async giveBack(): Promise<void> {
    const released = this.released();
    if (released && await this.leads.adoptTask(released.taskId, released.leadId, { task: released.taskTitle, lead: released.leadTitle })) this.focusAction();
  }
  /** Focus stays on the surviving trigger (plan §4.12). */
  private focusAction(): void {
    requestAnimationFrame(() => this.root.querySelector<HTMLButtonElement>('[data-owner-action]')?.focus({ preventScroll: true }));
  }
}

/** Task actions: “Give to a lead ▸” lists the open leads of the task's project. */
@Component({
  selector: 'ex-give-to-lead',
  imports: [CdkMenuTrigger, DropdownMenuComponent, DropdownItemComponent, IconComponent, TooltipDirective],
  template: `
    @if (candidates().length && task(); as task) {
      <button type="button" class="give" [cdkMenuTriggerFor]="menu" [disabled]="moving().has(task.id)" aria-label="Give this task to a lead" exTooltip="Give to a lead"><ex-icon name="lead" [size]="13" /><span>Give to a lead</span></button>
      <ng-template #menu>
        <ex-dropdown-menu label="Give to a lead">
          @for (lead of candidates(); track lead.id) {
            <button exDropdownItem (triggered)="give(task.id, task.name, lead.id, lead.title)">{{ lead.title }}</button>
          }
        </ex-dropdown-menu>
      </ng-template>
    }`,
  styles: `
    :host { flex: none; display: inline-flex; }
    .give { white-space: nowrap; display: inline-flex; align-items: center; gap: var(--space-1); padding: 2px var(--space-2); border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--ink-muted); font: inherit; font-size: var(--text-caption-size); cursor: pointer; }
    .give:hover:not(:disabled) { color: var(--ink); background: var(--surface-sunken); }
    .give:disabled { opacity: .5; cursor: default; }
    /* Narrow windows keep the icon; the accessible name still says what it does. */
    @media (max-width: 1100px) { .give span { display: none; } }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GiveToLeadComponent {
  /** Optional: task headers composed outside the connected workspace have no Leads. */
  private readonly model = inject(LeadsWorkspace, { optional: true });
  private readonly workspace = inject(WorkspaceStore);
  protected readonly task = computed(() => {
    const task = this.workspace.selectedTask(), model = this.model;
    // A task you just took over offers Give back on its owner line; one way to hand it on is enough.
    return model && task && task.state === 'ready' && model.enabled() && !model.leads.owners().has(String(task.id)) && !model.leads.takenOver().has(task.id) ? task : null;
  });
  protected readonly moving = computed(() => this.model?.leads.moving() ?? new Set<number>());
  protected readonly candidates = computed(() => {
    const task = this.task();
    return task && this.model ? this.model.leads.summaries().filter(lead => lead.projectId === task.projectId && lead.state === 'active' && lead.health === 'ok').slice(0, 20) : [];
  });
  protected give(taskId: number, taskTitle: string, leadId: number, leadTitle: string): void {
    void this.model?.leads.adoptTask(taskId, leadId, { task: taskTitle, lead: leadTitle });
  }
}

/** The receipt for the last ownership move, with Undo while it is still exact. */
@Component({
  selector: 'ex-lead-move-receipt',
  imports: [ToastComponent],
  template: `
    @if (receipt(); as receipt) {
      @for (key of [receipt.key]; track key) {
        <div class="toast" role="status"><ex-toast [title]="receipt.title" [detail]="receipt.detail" [action]="receipt.action" [busy]="leads.moving().has(receipt.taskId)" (actionSelected)="undo()" (dismissed)="leads.lastMove.set(null)" /></div>
      }
    }
    @if (leads.moveError(); as error) {
      <div class="toast" role="alert"><ex-toast [title]="error" tone="danger" glyph="failed" (dismissed)="leads.moveError.set(null)" /></div>
    }`,
  styles: `.toast { position: fixed; bottom: calc(var(--space-8) * 3); left: 50%; transform: translateX(-50%); z-index: 80; width: min(440px, calc(100vw - var(--space-8))); }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LeadMoveReceiptComponent {
  protected readonly leads = inject(LeadsWorkspace).leads;
  protected readonly receipt = computed(() => {
    const move = this.leads.lastMove();
    if (!move) return null;
    const exact = this.leads.canUndo(move);
    if (move.kind === 'release') {
      const parts = ['its questions now come to you', 'running work continues'];
      if (move.receipt.withdrawnDecisions) parts.push(`${move.receipt.withdrawnDecisions} ${move.receipt.withdrawnDecisions === 1 ? 'decision' : 'decisions'} withdrawn`);
      if (move.receipt.droppedQueuedMessages) parts.push(`${move.receipt.droppedQueuedMessages} queued ${move.receipt.droppedQueuedMessages === 1 ? 'message' : 'messages'} from ${move.leadTitle} dropped`);
      return { key: `${move.taskId}:${move.receipt.ownershipVersion}`, taskId: move.taskId, title: `You took over ${move.taskTitle}`, detail: parts.join(' · '),
        action: move.previous ? (exact ? 'Undo' : `Give back to ${move.leadTitle}`) : '' };
    }
    return { key: `${move.taskId}:${move.receipt.ownershipVersion}`, taskId: move.taskId, title: `${move.taskTitle} is now led by ${move.leadTitle}`, detail: 'it answers its questions', action: exact ? 'Undo' : '' };
  });

  protected undo(): void {
    const move = this.leads.lastMove();
    if (!move) return;
    const titles = { task: move.taskTitle, lead: move.leadTitle };
    if (move.kind === 'release' && move.previous) void this.leads.adoptTask(move.taskId, move.previous.leadId, titles);
    else if (move.kind === 'adopt' && this.leads.canUndo(move)) void this.leads.releaseTask(move.taskId, titles);
  }
}
