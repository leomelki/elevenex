import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, resource } from '@angular/core';
import { TASK_ARTEFACT_IMAGE_BYTES, type LeadImage, type LeadProof } from '@elevenex/shared';
import { safeArtefactImageUrl } from '../../artefacts';
import { invalidResponse } from '../../backend/http/transport';
import { object, text } from '../../backend/http/workspace-values';
import { IconComponent } from '../../ui';
import { PhoneWorkspace } from '../phone-workspace';

interface ImageAddress {
  readonly scopeId: string;
  readonly taskId: number;
  readonly session: number;
  readonly id: string;
  readonly revision: number;
  readonly candidate: string;
  readonly checkedAt?: number;
}

export function evidenceImage(value: unknown, target: ImageAddress): string {
  const raw = object(value), meta = object(raw['artefact']);
  if (meta['format'] !== 'image' || raw['bundle'] !== undefined || meta['taskId'] !== target.taskId ||
      meta['sessionId'] !== target.session || meta['id'] !== target.id || meta['revision'] !== target.revision) throw invalidResponse();
  const url = safeArtefactImageUrl(text(raw['content'], Math.ceil(TASK_ARTEFACT_IMAGE_BYTES / 3) * 4 + 28));
  if (!url) throw invalidResponse();
  const data = url.slice(url.indexOf(',') + 1);
  const bytes = data.length * 3 / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (!bytes || bytes > TASK_ARTEFACT_IMAGE_BYTES || meta['bytes'] !== bytes) throw invalidResponse();
  return url;
}

/** Mounted only while the matching check is expanded. No URLs supplied by a lead are fetched. */
@Component({
  selector: 'ex-phone-evidence-image',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  templateUrl: './evidence-image.component.html',
  styleUrl: './evidence-image.component.css',
})
export class EvidenceImageComponent {
  readonly owner = input.required<LeadProof>();
  readonly shot = input.required<LeadImage>();
  protected readonly hub = inject(PhoneWorkspace);
  protected readonly address = computed((): ImageAddress | undefined => {
    const scopeId = this.hub.scope(), owner = this.owner(), shot = this.shot();
    const route = this.hub.nav.route();
    return scopeId && route.screen === 'lead' ? { scopeId, taskId: owner.task, session: owner.session,
      id: shot.id, revision: shot.version, candidate: owner.candidate, checkedAt: owner.checkedAt } : undefined;
  }, { equal: (a, b) => a?.scopeId === b?.scopeId && a?.taskId === b?.taskId && a?.session === b?.session &&
    a?.id === b?.id && a?.revision === b?.revision && a?.candidate === b?.candidate && a?.checkedAt === b?.checkedAt });
  protected readonly failed = linkedSignal({ source: this.address, computation: () => false });
  protected readonly image = resource({
    params: this.address,
    loader: ({ params, abortSignal }) => this.hub.connection.engine.request(params,
      { kind: 'artefacts', id: params.id, revision: params.revision }, value => evidenceImage(value, params),
      { signal: abortSignal, limit: 3 * 1024 * 1024 }),
  });
}
