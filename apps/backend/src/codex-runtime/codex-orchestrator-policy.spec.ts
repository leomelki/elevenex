import type { CodexAppServerClient } from './codex-app-server.js';
import {
  orchestratorThreadConfig,
  verifyOrchestratorTools,
} from './codex-orchestrator-policy.js';

it('disables unrelated machine integrations only for the lead thread and checks the effective catalog', async () => {
  const request = jest
    .fn()
    .mockResolvedValueOnce({
      config: { mcp_servers: { elevenex: {}, tickets: {} } },
    })
    .mockResolvedValueOnce({
      data: [
        { name: 'elevenex', tools: { lead_board: {} } },
        { name: 'tickets', tools: {} },
      ],
    })
    .mockResolvedValueOnce({
      data: [{ name: 'tickets', tools: { update: {} } }],
    });
  const client = { request } as unknown as CodexAppServerClient;
  const config = await orchestratorThreadConfig(client, 'checkout', {
    'mcp_servers.elevenex': { url: 'loopback' },
  });
  expect(config).toMatchObject({
    'mcp_servers.tickets.enabled': false,
    'mcp_servers.elevenex': { url: 'loopback' },
    'features.apps': false,
  });
  await verifyOrchestratorTools(client, 'thread');
  await expect(verifyOrchestratorTools(client, 'thread')).rejects.toThrow(
    'isolated',
  );
});
