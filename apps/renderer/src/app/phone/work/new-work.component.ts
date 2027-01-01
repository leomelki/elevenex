import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { WorkspaceProjectDetail } from '@elevenex/shared';
import { projectFace } from '../../projects';
import { shortBranchName, validBranchName } from '../../tasks';
import { ButtonComponent, FoldComponent, IconComponent, StatusGlyphComponent } from '../../ui';
import { workspaceTaskSignal } from '../../workspace/workspace-task-progress';
import { PhoneMarkComponent } from '../navigation/phone-mark.component';
import { PhonePageComponent } from '../navigation/phone-page.component';
import type { WorkRoute } from '../navigation/phone-route';
import { PhoneWorkspace } from '../phone-workspace';
import { AgentOptionsComponent } from './agent-options.component';
import { BranchChoiceComponent } from './branch-choice.component';
import { ProjectWindow } from './project-window';
import { type StartRequest } from './start-draft';
import { StartFlow } from './start-flow';
import { WorkFocus } from './work-focus';
import { branchIdentity } from './work-guards';
import { WorkPlaces, type WorkPage } from './work-places';

@Component({
  selector: 'ex-phone-new-work',
  imports: [PhonePageComponent, PhoneMarkComponent, ButtonComponent, IconComponent, StatusGlyphComponent,
    FoldComponent, BranchChoiceComponent, AgentOptionsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './new-work.component.html',
  styleUrl: './new-work.component.css',
})
export class NewWorkComponent {
  readonly route = input.required<Extract<WorkRoute, {screen: 'new'}>>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly leads = this.hub.leads;
  protected readonly places = inject(WorkPlaces);
  protected readonly draft = this.places.brief(this.hub.nav.key());
  protected readonly pending = this.draft.pending;
  protected readonly flow = new StartFlow(this.draft);
  protected readonly directory = new ProjectWindow(signal<WorkPage | null>(null), () => !this.pending());
  protected readonly detail = signal<WorkspaceProjectDetail | null>(null);
  protected readonly projectId = computed(() => this.pending()?.projectId ?? this.draft.project() ?? this.route().projectId ??
    Number(this.directory.rows()[0]?.id ?? 0));
  protected readonly pinned = computed(() => !this.directory.rows().some(item => +item.id === this.projectId()));
  protected readonly mark = computed(() => {
    const project = this.detail()?.project;
    return project?.id === this.projectId() ? projectFace({ name: project.name, ...project.appearance }) : null;
  });
  protected readonly mode = computed(() => this.pending()?.mode ?? this.draft.mode() ?? this.route().mode ?? 'task');
  protected readonly lead = computed(() => this.mode() === 'lead');
  protected readonly planning = computed(() => this.mode() === 'plan');
  protected readonly title = computed(() => this.draft.title().trim() ||
    Array.from(this.draft.text().trim().split(/\r?\n/)[0] ?? '').slice(0, 76).join(''));
  protected readonly repositories = computed(() => this.detail()?.repositories.items ?? []);
  protected readonly repo = computed(() => {
    const id = this.draft.repo() ?? this.repositories()[0]?.id;
    return this.repositories().find(item => item.id === id && item.projectId === this.projectId());
  });
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly limits = computed(() => this.draft.limits() ?? (this.draft.recovered() ?
    { ...this.leads.limitRules().defaults, integrate: false } : this.leads.limitRules().defaults));
  protected readonly limitSummary = computed(() => {
    const limits = this.limits();
    if (!this.leads.validLimits(limits)) return 'Check limits';
    return [limits.parallel && limits.parallel + ' at once', limits.assignments && limits.assignments + ' total']
      .filter(Boolean).join(' · ') || 'No limits';
  });
  protected readonly agentLabel = computed(() => {
    const agent = this.draft.agent();
    return agent?.kind === 'preset' ? agent.preset.name : agent?.label ?? 'Machine default';
  });
  protected readonly source = computed(() => {
    const saved = this.pending();
    if (saved) return saved.source;
    const existing = this.draft.existing();
    if (existing) return 'On ' + existing.name;
    return 'From ' + shortBranchName(this.draft.base()?.name || this.repo()?.defaultBase || 'default branch');
  });
  protected readonly checking = computed(() => !!this.pending()?.delivery || !!this.pending()?.leadRequest);
  protected readonly busy = this.draft.busy;
  protected readonly discarding = signal(false);
  protected readonly locked = computed(() => !!this.busy() || this.checking() || !!this.pending()?.applying);
  protected readonly status = workspaceTaskSignal;
  protected readonly enabled = computed(() => {
    if (!this.hub.scope() || this.busy() || this.draft.review() || this.discarding()) return false;
    if (this.pending() && !this.flow.ready()) return true;
    if (!this.draft.text().trim() && !this.planning() && !(this.draft.manual() && !this.pending())) return false;
    if (this.lead() && (!this.leads.known() || !this.leads.validLimits(this.limits()) || this.draft.existing())) return false;
    if (this.pending()) return true;
    const branch = this.draft.branch();
    return !!this.title() && !!this.repo() && !this.loading() && !this.error() && !this.draft.picking() &&
      (!!this.draft.existing() || !branch || validBranchName(branch) && !branch.startsWith('refs/'));
  });
  protected readonly label = computed(() => {
    if (this.busy()) return this.busy() + '…';
    const pending = this.pending();
    if (this.checking()) return 'Check delivery';
    if (pending?.applying) return 'Check agent';
    if (pending && !pending.taskId) return 'Check task';
    if (this.planning()) return 'Save as planned';
    if (pending && !this.flow.ready()) return 'Check setup';
    if (!pending && this.draft.manual()) return 'Prepare task';
    if (this.lead()) return 'Start lead';
    return pending ? 'Send brief' : 'Start task';
  });
  private readonly refresh = signal(0);
  private readonly focus = new WorkFocus();

  constructor() {
    this.hub.store.leadChanges.pipe(takeUntilDestroyed()).subscribe(change => {
      if ((change.projects || change.reset) && !this.pending()) this.retry();
    });
    effect(onCleanup => {
      const projectId = this.projectId(), scope = this.hub.scope(), route = this.route();
      this.refresh();
      if (this.pending() || !scope || !projectId) return;
      this.loading.set(true);
      this.error.set('');
      let active = true;
      onCleanup(() => active = false);
      void this.hub.api.workspaceProject(scope, projectId).then(reply => {
        if (!active || this.hub.scope() !== scope || projectId !== this.projectId() || this.hub.nav.route() !== route) return;
        this.loading.set(false);
        if (!reply.ok) { this.error.set(reply.error.message); return; }
        if (reply.value.project.id !== projectId) { this.error.set('Select this project again.'); return; }
        this.detail.set(reply.value);
        if (this.draft.project() === undefined) this.draft.project.set(projectId);
        if (this.draft.repo() === undefined) this.draft.repo.set(reply.value.repositories.items[0]?.id);
      });
    });
  }

  protected retry(): void { this.refresh.update(n => n + 1); }

  protected projects(cursor?: string): void {
    if (this.busy() || this.pending() || this.directory.loading()) return;
    if (this.projectId()) this.draft.project.set(this.projectId());
    this.directory.show(cursor);
  }

  protected later(): void {
    if (this.busy() || this.hub.nav.route() !== this.route() || !this.places.saveForLater(this.draft)) return;
    this.hub.nav.select('projects');
  }

  protected projectChanged(id: number): void {
    if (this.pending() || this.busy() || !this.directory.rows().some(item => +item.id === id)) return;
    this.draft.project.set(id);
    this.draft.changeRepository();
    this.detail.set(null);
  }

  protected write(text: string): void {
    if (this.locked()) return;
    if (this.projectId()) this.draft.project.set(this.projectId());
    if (this.repo()) this.draft.repo.set(this.repo()!.id);
    this.draft.text.set(text);
  }

  protected setMode(value: string): void {
    if (this.pending() || this.busy() || value !== 'task' && value !== 'lead' && value !== 'plan') return;
    if (value === 'lead' && (this.draft.existing() || this.draft.picking() === 'existing')) return;
    this.draft.mode.set(value);
    this.draft.error.set('');
    if (this.draft.section() !== 'branch') this.draft.section.set(null);
  }

  protected toggle(section: 'branch' | 'agent' | 'limits'): void {
    if (this.locked() || this.pending() && section === 'branch') return;
    if (this.draft.section() === 'branch') this.draft.picking.set(null);
    this.draft.section.update(value => value === section ? null : section);
    if (this.draft.section()) this.focus.move(section === 'branch' ? 'task-options' :
      section === 'agent' ? 'agent-options' : 'team-options', 'start');
  }

  protected start(): void {
    const draft = this.draft, repo = this.repo();
    if (!this.enabled() || this.hub.nav.route() !== this.route()) return;
    if (this.pending()) { void this.flow.submit(null, this.limits()); return; }
    if (!repo || repo.projectId !== this.projectId()) return;
    const existing = draft.existing(), base = draft.base();
    if (existing && (existing.heldTaskName || this.lead())) return;
    const request: StartRequest = {
      projectId: repo.projectId, projectName: this.detail()!.project.name, repository: repo.name,
      mode: this.mode(), manual: draft.manual(), source: this.source(),
      input: {
        repoId: repo.id, name: this.title(), requestId: crypto.randomUUID(), mode: existing ? 'existing' : 'new',
        branchName: existing ? branchIdentity(existing) : draft.branch() || undefined,
        baseRef: !existing && base ? branchIdentity(base) : undefined,
      },
    };
    void this.flow.submit(request, this.limits());
  }
}
