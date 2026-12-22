import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { AGENT_RUNTIME_PROVIDERS } from './agent-runtime.tokens.js';
import { AgentCliDiscovery } from './agent-cli-discovery.js';
import {
  clearBinaryPathCache,
  refreshLoginShellEnv,
} from '../config/system-paths.js';
import type {
  AgentProviderId,
  AgentProviderModelCatalog,
  AgentRuntimeProvider,
  AgentRuntimeProviderFeatures,
  AgentRuntimeProviderInfo,
} from './agent-runtime.types.js';

@Injectable()
export class AgentRuntimeRegistryService {
  private readonly logger = new Logger('AgentRuntimeRegistryService');
  private readonly providersById: Map<string, AgentRuntimeProvider>;
  private readonly discovery = new AgentCliDiscovery();

  constructor(
    @Inject(AGENT_RUNTIME_PROVIDERS)
    providers: AgentRuntimeProvider[],
  ) {
    this.providersById = new Map(
      providers.map((provider) => [provider.info.id, provider]),
    );
  }

  listProviders(): AgentRuntimeProviderInfo[] {
    return [...this.providersById.values()].map((provider) => provider.info);
  }

  checkInstallations(): void {
    for (const provider of this.providersById.values()) {
      void this.discovery.check(provider, 'background').catch(() => {
        this.logger.debug(
          `Could not check the ${provider.info.id} installation.`,
        );
      });
    }
  }

  onModuleDestroy(): void {
    this.discovery.close();
  }

  /**
   * Model catalogs for every registered provider, in registration order. One
   * provider failing (CLI missing, signed out, slow) degrades to an empty
   * catalog for that provider instead of failing the whole request.
   */
  async refreshModelCatalogs(
    providerId?: string,
  ): Promise<AgentProviderModelCatalog[]> {
    if (providerId) this.getProvider(providerId);
    await refreshLoginShellEnv(true);
    clearBinaryPathCache();
    return this.listModelCatalogs(true, providerId);
  }

  async listModelCatalogs(
    refresh: boolean | 'picker' = false,
    providerId?: string,
  ): Promise<AgentProviderModelCatalog[]> {
    const providers = providerId
      ? [this.getProvider(providerId)]
      : [...this.providersById.values()];
    return Promise.all(
      providers.map(async (provider) => {
        const base = {
          provider: provider.info.id,
          displayName: provider.info.displayName,
        };

        if (typeof provider.getModelCatalog !== 'function') {
          return {
            ...base,
            models: [],
            reasoningEfforts: [],
            providerDefaultModelId: null,
            supportsModelSelection: false,
          };
        }

        try {
          const updated = refresh
            ? await this.discovery.check(
                provider,
                refresh === true ? 'manual' : 'picker',
              )
            : null;
          const catalog = updated ?? (await provider.getModelCatalog(false));
          return {
            ...base,
            ...catalog,
          };
        } catch (error) {
          this.logger.debug(
            `Failed to load model catalog provider=${provider.info.id}: ${String(error)}`,
          );
          return {
            ...base,
            models: [],
            reasoningEfforts: [],
            providerDefaultModelId: null,
            supportsModelSelection: true,
            unavailableReason: 'Could not reach this agent to list its models.',
          };
        }
      }),
    );
  }

  getProvider(providerId: AgentProviderId = 'claude'): AgentRuntimeProvider {
    const provider = this.providersById.get(providerId);
    if (!provider) {
      throw new NotFoundException(
        `Agent provider "${providerId}" is not available.`,
      );
    }
    return provider;
  }

  getProviderFeature<Feature extends keyof AgentRuntimeProviderFeatures>(
    providerId: AgentProviderId,
    feature: Feature,
  ): AgentRuntimeProvider &
    Required<Pick<AgentRuntimeProviderFeatures, Feature>> {
    const provider = this.getProvider(providerId);
    if (typeof provider[feature] !== 'function') {
      throw new BadRequestException(
        `Agent provider "${providerId}" does not support ${String(feature)}.`,
      );
    }
    return provider as AgentRuntimeProvider &
      Required<Pick<AgentRuntimeProviderFeatures, Feature>>;
  }
}
