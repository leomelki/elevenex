import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { CLAUDE_SESSION_SURFACES } from '../settings.types.js';
import {
  DEFAULT_AGENT_PROVIDERS,
  MAX_WORKTREES_PER_REPO_CEILING,
  MAX_RUN_TIME_LIMIT_HOURS,
} from '../settings.types.js';
import type {
  AgentModelPreset,
  AgentProviderPreferencePatch,
  DefaultAgentProvider,
  DefaultClaudeSessionSurface,
  SessionToolbarButtonSetting,
  SpeechToTextSettings,
} from '../settings.types.js';

class AgentModelPresetDto implements AgentModelPreset {
  @IsString()
  id!: string;

  @IsString()
  name!: string;

  @IsString()
  provider!: string;

  @IsOptional()
  @IsString()
  model!: string | null;

  @IsOptional()
  @IsString()
  reasoningEffort!: string | null;

  @IsOptional()
  @IsBoolean()
  fastMode?: boolean;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

class SessionToolbarButtonDto implements SessionToolbarButtonSetting {
  @IsString()
  id!: string;

  @IsBoolean()
  visible!: boolean;
}

export class UpdateAppSettingsDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  leadsMaxRunningAgents?:number;

  @IsOptional()
  @IsString()
  @IsIn(CLAUDE_SESSION_SURFACES)
  defaultClaudeSessionSurface?: DefaultClaudeSessionSurface;

  @IsOptional()
  @IsString()
  @IsIn(DEFAULT_AGENT_PROVIDERS)
  defaultAgentProvider?: DefaultAgentProvider;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SessionToolbarButtonDto)
  sessionToolbarButtons?: SessionToolbarButtonDto[] | null;

  /** Worktrees allowed per repo before creation must be confirmed; 0 = no cap. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_WORKTREES_PER_REPO_CEILING)
  maxWorktreesPerRepo?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_RUN_TIME_LIMIT_HOURS)
  runTimeLimitHours?: number;

  // Per-provider patches (`{"claude":"opus"}`, `null` value clears one entry).
  // Keys and values stay open-ended so a new provider or a model released
  // tomorrow needs no backend change; `SettingsService` validates their shape.
  @IsOptional()
  @IsObject()
  defaultModelByProvider?: AgentProviderPreferencePatch | null;

  @IsOptional()
  @IsObject()
  defaultReasoningEffortByProvider?: AgentProviderPreferencePatch | null;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AgentModelPresetDto)
  agentModelPresets?: AgentModelPresetDto[];

  // Partial dictation patch. Field-level validation lives in `SettingsService.
  // mergeSpeechToTextSettings` so provider ids and cleanup modes are checked
  // against the same constants the rest of the service uses.
  @IsOptional()
  @IsObject()
  speechToText?: Partial<SpeechToTextSettings> | null;

  /**
   * Write-only. Omit to keep the stored key, send `null` or `''` to clear it.
   * Never echoed back — `GET /api/settings` exposes only
   * `speechToTextApiKeyConfigured`.
   */
  @IsOptional()
  @IsString()
  speechToTextApiKey?: string | null;
}

export class CompleteOnboardingDto {
  @IsString()
  @IsIn(DEFAULT_AGENT_PROVIDERS)
  defaultAgentProvider!: DefaultAgentProvider;

  @IsOptional()
  @IsString()
  @IsIn(CLAUDE_SESSION_SURFACES)
  defaultClaudeSessionSurface?: DefaultClaudeSessionSurface;
}
