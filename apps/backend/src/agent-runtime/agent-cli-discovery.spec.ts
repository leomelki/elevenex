import { AgentCliDiscovery } from './agent-cli-discovery.js';
import { binaryIdentity } from '../config/binary-identity.js';
import {
  findBinaryAsync,
  refreshLoginShellEnv,
} from '../config/system-paths.js';
import type { AgentProviderModelCatalogPayload } from './agent-runtime.types.js';

jest.mock('../config/system-paths.js', () => ({
  findBinaryAsync: jest.fn(),
  refreshLoginShellEnv: jest.fn(),
}));
jest.mock('../config/binary-identity.js');
jest.mock('../opencode-runtime/opencode-version.js', () => ({
  resolveOpenCodeBinary: () => Promise.resolve('/bin/opencode'),
}));

const catalog: AgentProviderModelCatalogPayload = {
  models: [],
  reasoningEfforts: [],
  providerDefaultModelId: null,
  supportsModelSelection: true,
};

function harness(id: string) {
  return {
    info: { id },
    getModelCatalog: jest.fn(() => Promise.resolve(catalog)),
  };
}

describe('agent installation changes', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.resetAllMocks();
    jest.mocked(findBinaryAsync).mockResolvedValue('/bin/agent');
    jest.mocked(binaryIdentity).mockResolvedValue('original');
  });
  afterEach(() => jest.useRealTimers());

  it.each(['claude', 'codex', 'pi', 'opencode', 'antigravity'])(
    'coalesces picker checks and reloads a replaced %s executable once',
    async (id) => {
      const discovery = new AgentCliDiscovery();
      const provider = harness(id);
      await discovery.check(provider, 'background');
      jest.mocked(binaryIdentity).mockResolvedValue('replacement');
      await discovery.check(provider, 'picker');
      expect(refreshLoginShellEnv).not.toHaveBeenCalled();
      jest.advanceTimersByTime(10_000);
      const responses = await Promise.all([
        discovery.check(provider, 'picker'),
        discovery.check(provider, 'picker'),
      ]);
      expect(responses).toEqual([catalog, catalog]);
      expect(refreshLoginShellEnv).toHaveBeenCalledTimes(1);
      await discovery.check(provider, 'background');
      expect(provider.getModelCatalog.mock.calls).toEqual([[true]]);
      await discovery.check(provider, 'manual');
      expect(provider.getModelCatalog).toHaveBeenCalledTimes(2);
    },
  );

  it('retries a failed install and leaves unchanged providers alone', async () => {
    const discovery = new AgentCliDiscovery();
    const claude = harness('claude');
    const pi = harness('pi');
    jest.mocked(findBinaryAsync).mockResolvedValueOnce(null);
    await discovery.check(claude, 'background');
    await discovery.check(pi, 'background');
    claude.getModelCatalog.mockResolvedValueOnce({
      ...catalog,
      unavailableReason: 'installing',
    });
    await discovery.check(claude, 'background');
    await discovery.check(claude, 'background');
    await discovery.check(pi, 'background');
    expect(claude.getModelCatalog).toHaveBeenCalledTimes(2);
    expect(pi.getModelCatalog).not.toHaveBeenCalled();
  });

  it('does not start a provider after shutdown during lookup', async () => {
    const discovery = new AgentCliDiscovery();
    const provider = harness('codex');
    await discovery.check(provider, 'background');
    jest.mocked(binaryIdentity).mockImplementationOnce(() => {
      discovery.close();
      return Promise.resolve('replacement');
    });
    await discovery.check(provider, 'background');
    expect(provider.getModelCatalog).not.toHaveBeenCalled();
  });
});
