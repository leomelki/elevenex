import { ChangeDetectionStrategy, Component, Injectable, computed, effect, forwardRef, inject, signal, untracked, viewChild, type Signal, type WritableSignal } from '@angular/core';
import type { TaskArtefactAddress } from '@elevenex/shared';
import { NgTemplateOutlet } from '@angular/common';
import { CdkMenuTrigger } from '@angular/cdk/menu';
import { AgentMarkComponent, AgentUsageNoticeComponent, ApprovalCardComponent, ChatComponent, ChatLoadingComponent, ComposerComponent, PresetCreatorComponent, PresetPickerComponent, QuestionCardComponent, ToolContentComponent } from '../../src/app/conversation';
import { OpensWhenBackComponent } from '../../src/app/machines';
import { ProjectMenuComponent } from '../../src/app/projects';
import { PanelTabsComponent, StatusSummaryComponent, TaskGroupComponent, TaskListComponent } from '../../src/app/tasks';
import { AutoHeightDirective, ButtonComponent, DropdownComponent, DropdownItemComponent, DropdownMenuComponent, FoldComponent, IconButtonComponent, IconComponent, KbdComponent, PresenceComponent, SkeletonComponent, StatusGlyphComponent, TickerComponent, ToastComponent, TooltipDirective } from '../../src/app/ui';
import { ArtefactsComponent } from '../../src/app/artefacts';
import { ArtefactStore } from '../../src/app/artefacts/artefact-store';
import { SessionChatClient } from '../../src/app/backend/session-chat-client.service';
import { CodePanelComponent } from '../../src/app/code';
import { DropdownComponent as Dropdown, EaseSwapComponent, SegmentedComponent, SwitchComponent } from '../../src/app/ui';
import { LeadFormComponent } from '../../src/app/leads/lead-form.component';
import { LeadTravel } from '../../src/app/leads/lead-travel';
import { LeadStore } from '../../src/app/leads/lead.store';
import { withoutContext } from '../../src/app/leads/lead-view';
import { MachineWorkspaceComponent } from '../../src/app/machines/application/machine-workspace.component';
import { SessionActivityComponent } from '../../src/app/session-chat/session-activity.component';
import { SessionAgentComponent } from '../../src/app/session-chat/session-agent.component';
import { SessionChatAttachments } from '../../src/app/session-chat/session-chat-attachments';
import { SessionChatContentComponent } from '../../src/app/session-chat/session-chat-content.component';
import { SessionChatDrafts } from '../../src/app/session-chat/session-chat-drafts';
import { SessionChatMedia } from '../../src/app/session-chat/session-chat-media';
import { SessionChatOutbox } from '../../src/app/session-chat/session-chat-outbox';
import { SessionChatReviewComponent } from '../../src/app/session-chat/session-chat-review.component';
import { SessionChatComponent } from '../../src/app/session-chat/session-chat.component';
import { SessionChatStore } from '../../src/app/session-chat/session-chat.store';
import { SessionPresetChangesComponent } from '../../src/app/session-chat/session-preset-changes.component';
import { SessionPromptEditorComponent } from '../../src/app/session-chat/session-prompt-editor.component';
import { AppShellComponent } from '../../src/app/shell/app-shell.component';
import { TaskAppsComponent } from '../../src/app/task-apps';
import { TaskBrowserComponent } from '../../src/app/task-browser';
import { ReviewViewedFiles } from '../../src/app/task-review/review-viewed-files';
import { TaskTerminalComponent } from '../../src/app/task-terminal';
import { PanelCommandPaletteComponent, PanelToolPreferences, PanelToolRailComponent, type PanelTool, type PanelToolItem } from '../../src/app/workbench/panel-navigation';
import { PanelToolSettingsComponent } from '../../src/app/workbench/panel-navigation/panel-tool-settings.component';
import { WorkspacePanelsComponent } from '../../src/app/workbench/workspace-panels.component';
import { WorkspaceDialogsComponent, WorkspaceNavigationComponent, WorkspaceOnboardingComponent, WorkspaceProjectRailComponent, WorkspaceStore, WorkspaceTaskHeaderComponent, WorkspaceTaskSetupComponent } from '../../src/app/workspace';
import { PanelToolIntents } from '../../src/app/workspace/panel-tool-intents';
import { WorkspacePanelHistory } from '../../src/app/workspace/workspace-panel-history';
import { WorkspacePanelNavigation } from '../../src/app/workspace/workspace-panel-navigation';
import { WorkspaceToolAccess } from '../../src/app/workspace/workspace-tool-access';
import { WorkspaceWritingJournal } from '../../src/app/workspace/workspace-writing-journal';
import { NextDeskComponent } from './desk.component';
import { NextLeadOutlineComponent } from './lead-outline.component';
import { LeadViews, NextLeadStore } from './lead-next.store';
import { NextLeadPlaceComponent } from './lead-place.component';
import { LeadProgressComponent } from './lead-progress.component';
import { LeadReplyComponent } from './lead-reply.component';

/**
 * The production workspace with the new lead pages in it. Every component here
 * keeps its production template and class: a tag resolves to whatever the
 * `imports` list holds, so changing one entry is the whole swap.
 */

/** Becomes an entry of PANEL_TOOLS, offered while a goal is open. */
const PROGRESS: PanelToolItem = { id: 'progress' as PanelTool, label: 'Progress', icon: 'plan' };

@Component({
  selector: 'ex-panel-tool-rail', imports: [IconComponent, TooltipDirective, PanelToolSettingsComponent], changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: '../../src/app/workbench/panel-navigation/panel-tool-rail.component.html', styleUrl: '../../src/app/workbench/panel-navigation/panel-tool-rail.component.css',
})
export class NextToolRailComponent extends PanelToolRailComponent {
  private readonly arrangement = inject(PanelToolPreferences);
  protected override readonly visible = computed(() => [...this.tools().filter(tool => tool.id === PROGRESS.id), ...this.arrangement.arrange(this.tools().filter(tool => tool.id !== PROGRESS.id))]);
}

/** `selectPanel` lists the tools it knows. Progress joins that list, for the task it was opened on. */
@Injectable()
export class NextWorkspaceStore extends WorkspaceStore {
  override selectPanel(panel: string): void {
    const task = this.taskSelection()?.taskId;
    if (panel !== PROGRESS.id) { super.selectPanel(panel); return; }
    if (task === undefined) return;
    const own = this as unknown as { taskPanels: WritableSignal<ReadonlyMap<number, string>>; requestedPanel: { next(panel: string): void } };
    own.taskPanels.update(panels => new Map(panels).set(task, panel));
    own.requestedPanel.next(panel);
  }
}

/** One `@if` is new: Progress is a body of the panel like the others. */
@Component({
  selector: 'ex-workspace-panels', imports: [LeadProgressComponent, NgTemplateOutlet, PanelTabsComponent, IconButtonComponent, IconComponent, OpensWhenBackComponent], changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './next-panels.component.html', styleUrl: '../../src/app/workbench/workspace-panels.component.css',
})
export class NextPanelsComponent extends WorkspacePanelsComponent {
  protected override readonly panels = [{ id: PROGRESS.id as string, label: PROGRESS.label, icon: PROGRESS.icon, panelId: 'workspace-panel-progress' },
    { id: 'terminal', label: 'Terminal', icon: 'terminal', panelId: 'workspace-panel-terminal' }, { id: 'changes', label: 'Changes', icon: 'changes', panelId: 'workspace-panel-changes' },
    { id: 'artefacts', label: 'Artefacts', icon: 'layers', panelId: 'workspace-panel-artefacts' }, { id: 'code', label: 'Code', icon: 'code', panelId: 'workspace-panel-code' },
    { id: 'browser', label: 'Browser', icon: 'globe', panelId: 'workspace-panel-browser' }, { id: 'apps', label: 'Apps', icon: 'window', panelId: 'workspace-panel-apps' }];
}

/** The Desk link says that something came back, apart from what needs a decision. */
@Component({
  selector: 'ex-workspace-navigation', changeDetection: ChangeDetectionStrategy.OnPush, host: { '[class.news]': 'news()' },
  imports: [NextLeadOutlineComponent, StatusSummaryComponent, TaskListComponent, TaskGroupComponent, ButtonComponent, DropdownItemComponent, DropdownMenuComponent, IconButtonComponent, IconComponent, KbdComponent, TickerComponent, TooltipDirective, CdkMenuTrigger, ProjectMenuComponent],
  templateUrl: '../../src/app/workspace/workspace-navigation.component.html', styleUrl: '../../src/app/workspace/workspace-navigation.component.css',
  styles: `.desk-link > ex-icon { position: relative; } :host(.news) .desk-link > ex-icon::after { content: ''; position: absolute; top: -3px; right: -4px; width: 7px; height: 7px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 0 2px var(--surface); animation: news var(--dur-deliberate) var(--ease-spring); } @keyframes news { from { transform: scale(0); } }`,
})
export class NextNavigationComponent extends WorkspaceNavigationComponent {
  private readonly views = inject(LeadViews);
  protected readonly news = computed(() => this.views.unread().some(talk => talk.state === 'answered'));
}

@Component({
  selector: 'ex-session-chat', changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SessionChatStore, SessionChatMedia, SessionChatAttachments, { provide: SessionChatComponent, useExisting: forwardRef(() => NextSessionChatComponent) }],
  imports: [LeadReplyComponent, OpensWhenBackComponent, SessionChatContentComponent, SessionPromptEditorComponent, SessionActivityComponent, SessionAgentComponent, ChatComponent, ChatLoadingComponent, ComposerComponent, ApprovalCardComponent, AgentUsageNoticeComponent, AgentMarkComponent, QuestionCardComponent, PresetPickerComponent, PresetCreatorComponent, SessionPresetChangesComponent, ToolContentComponent, ButtonComponent, IconComponent, DropdownComponent, FoldComponent, PresenceComponent, ToastComponent, StatusGlyphComponent, TickerComponent],
  templateUrl: '../../src/app/session-chat/session-chat.component.html', styleUrl: '../../src/app/session-chat/session-chat.component.css',
})
export class NextSessionChatComponent extends SessionChatComponent {
  private readonly leads = inject(LeadStore) as NextLeadStore;
  private readonly views = inject(LeadViews);
  private readonly put = signal<number | null>(null);
  private readonly talk = computed(() => this.views.latest(this.leads.current()?.task));
  /** Stays until it is put away, also for somebody who comes back to it later. */
  protected override readonly recentExchange = computed(() => {
    const talk = this.talk(), last = this.composerOnly() && talk && talk.id !== this.put() ? this.exchanges().at(-1) : undefined;
    return last?.prompt && withoutContext(last.prompt) === talk?.text ? last : null;
  });
  protected override dismissReply(id: string): void { if (this.recentExchange()?.id === id) this.put.set(this.talk()?.id ?? null); }
  /** Names the outcome a message is about. */
  override readonly contextLabel = computed(() => {
    const context = this.context(), about = /^About “(.*)” \(still open\)$/.exec(context)?.[1];
    if (about) return (about === this.leads.goal()?.question?.choice.title ? 'About this question' : 'About: ' + about) as 'About this question';
    return context ? 'About this result' : '';
  });
  constructor() {
    super();
    // What a message was about ends with that message, not with every word that streams in.
    const said = computed(() => this.exchanges().at(-1)?.id);
    let last = untracked(said);
    effect(() => { const id = said(); if (id !== last) { last = id; untracked(() => this.leads.about.set(null)); } });
    effect(() => { const talk = this.talk(); if (this.leads.lead() && talk?.state === 'answered' && !talk.seen) untracked(() => this.views.see(talk.goal)); });
  }
}

/** A new goal has no limits to read or to set. They wait in the menu of the goal. */
@Component({
  selector: 'ex-lead-form', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: '../../src/app/leads/lead-form.component.html', styleUrl: '../../src/app/leads/lead-form.component.css', styles: `.disclose, .disclose + ex-fold { display: none; }`,
  imports: [ButtonComponent, Dropdown, EaseSwapComponent, FoldComponent, IconComponent, KbdComponent, SegmentedComponent, StatusGlyphComponent, SwitchComponent],
})
export class NextLeadFormComponent extends LeadFormComponent {}

@Component({
  selector: 'ex-next-workspace', changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [{ provide: WorkspaceStore, useClass: NextWorkspaceStore }, LeadTravel, { provide: LeadStore, useClass: NextLeadStore }, ArtefactStore, SessionChatDrafts, SessionChatClient, SessionChatOutbox, WorkspaceWritingJournal, PanelToolIntents, WorkspacePanelNavigation, WorkspaceToolAccess, WorkspacePanelHistory, ReviewViewedFiles],
  imports: [NextLeadPlaceComponent, NextLeadFormComponent, NextDeskComponent, TaskAppsComponent, ArtefactsComponent, CodePanelComponent, TaskBrowserComponent, TaskTerminalComponent, OpensWhenBackComponent, SessionChatReviewComponent, NextSessionChatComponent, AppShellComponent, AutoHeightDirective, ButtonComponent, FoldComponent, IconComponent, SkeletonComponent, StatusGlyphComponent, NextPanelsComponent, WorkspaceProjectRailComponent, NextNavigationComponent, WorkspaceTaskHeaderComponent, WorkspaceDialogsComponent, WorkspaceOnboardingComponent, WorkspaceTaskSetupComponent, NextToolRailComponent, PanelCommandPaletteComponent],
  templateUrl: '../../src/app/machines/application/machine-workspace.component.html', styleUrl: '../../src/app/machines/application/machine-workspace.component.css',
})
export class NextWorkspaceComponent extends MachineWorkspaceComponent {
  private readonly frame = viewChild(AppShellComponent);
  private readonly inside = computed(() => !!this.leads.current() && this.store.chatOpen() && !this.leads.desk() && !this.leads.creating());
  /** Whether Progress comes along with a goal. Closing it is remembered until it is opened again. */
  private readonly wanted = signal(true);
  constructor() {
    super();
    const tools = this.tools;
    (this as unknown as { tools: Signal<readonly PanelToolItem[]> }).tools = computed(() => this.inside() ? [PROGRESS, ...tools()] : tools());
    // Progress comes along with a goal and its tasks. A tool that is open stays, and so does a closed panel.
    let last: number | undefined;
    effect(() => {
      const task = this.inside() ? this.store.taskSelection()?.taskId : undefined, open = this.nav.open(), ready = !!this.frame();
      if (!ready) return;
      untracked(() => {
        if (task !== undefined && task === last) this.wanted.set(open);
        else if (task !== undefined && this.wanted() && !open && !this.frame()!.compact()) this.access.tool(PROGRESS.id);
        last = task;
      });
    });
  }
  /** The product opens the saved result. Here its place is taken by the changes it shows. */
  protected override openLeadTrial(address: TaskArtefactAddress): void { if (address.id) this.reviewWorkingTree(); }
}
