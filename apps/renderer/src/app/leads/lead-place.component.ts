import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output, signal } from '@angular/core';
import type { SessionChatPreset, TaskArtefactAddress } from '@elevenex/shared';
import { ButtonComponent, IconButtonComponent, IconComponent, StatusGlyphComponent, TooltipDirective } from '../ui';
import { LeadStore, type LeadTab } from './lead.store';
import { LeadFormComponent } from './lead-form.component';
import { LeadQuestionComponent } from './lead-question.component';
import { LeadProgressComponent } from './lead-progress.component';

@Component({
  selector:'ex-lead-place', changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl:'./lead-place.component.html', styleUrl:'./lead-place.component.css',
  imports:[ButtonComponent, IconButtonComponent, IconComponent, StatusGlyphComponent, TooltipDirective, LeadFormComponent, LeadProgressComponent, LeadQuestionComponent],
})
export class LeadPlaceComponent {
  protected readonly leads = inject(LeadStore);
  protected readonly workspace = this.leads.workspace;
  protected readonly canAccept = computed(() => {
    const proof = this.leads.goal()?.proof;
    return proof && !proof.stale && proof.checks.length > 0 && proof.checks.every(check => check.verdict === 'passed');
  });
  protected readonly compactOpen = signal(false);
  readonly presets = input<readonly SessionChatPreset[]>([]);
  readonly changes = output<void>();
  readonly browser = output<void>();
  readonly trial = output<TaskArtefactAddress>();
  protected readonly tabs = computed<readonly LeadTab[]>(() => this.leads.goal()?.question ? ['Question','Result','Conversation'] : ['Result','Conversation']);
  protected readonly note = linkedSignal({ source:() => this.leads.worker()?.task, computation:id => this.leads.draft('back-' + id) });
  protected readonly selection = computed(() => this.workspace.selectedTask());
  protected readonly leadStatus = computed(() => this.leads.live().get(this.leads.current()?.session ?? 0)?.status);
  protected setTab(tab:LeadTab) { this.leads.preview.set(null); this.leads.tab.set(tab); this.compactOpen.set(false); }
  protected update(text:string) { this.note.set(text); this.leads.write('back-' + this.leads.worker()?.task,text); }
  protected async handback(child:number) {
    const result = await this.leads.command({action:'handback', child, note:this.note()});
    if (result) this.leads.write('back-' + child,'');
  }
}
