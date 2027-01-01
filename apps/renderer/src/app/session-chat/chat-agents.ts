import type { SessionChatPreset, SessionChatState } from '@elevenex/shared';
import type { AgentConfig, AgentHarness, AgentModel } from '../conversation';

const marks: Readonly<Record<string, string>> = { claude: 'Cl', codex: 'Cx', pi: 'Pi', opencode: 'Oc' };

/** Harnesses as the agent menu shows them. Only one of them has told its models. */
export function chatHarnesses(providers: SessionChatState['providers'], provider: string | undefined, models: readonly AgentModel[]): readonly AgentHarness[] {
  return providers.map(row => ({ ...row, mark: marks[row.id] ?? row.label.slice(0, 2), models: row.id === provider ? models : [] }));
}

export function chatModels(models: SessionChatState['models']): readonly AgentModel[] {
  return models.map(model => ({ id: model.id, label: model.label, thinking: model.reasoningEfforts, supportsFastMode: model.supportsFastMode }));
}

export type SavedChatPreset = AgentConfig & { readonly id: string; readonly preset: string };

export function savedPreset(preset: SessionChatPreset, harnesses: readonly AgentHarness[], isDefault: boolean): SavedChatPreset {
  const harness = harnesses.find(row => row.id === preset.provider);
  return {
    id: preset.id, default: isDefault, preset: preset.name, harness: preset.provider, harnessLabel: preset.providerLabel,
    mark: harness?.mark ?? preset.providerLabel.slice(0, 2), model: preset.model ?? '',
    modelLabel: harness?.models.find(model => model.id === preset.model)?.label || preset.modelLabel,
    thinking: preset.reasoning ?? undefined, fast: preset.fast,
  };
}
