import { orchestratorToolNames } from '../orchestrators/host-tools.js';
import {
  coordinatorPolicy,
  orchestratorThreadConfig,
  requireCoordinatorPolicy,
} from './codex-orchestrator-policy.js';

it('grants the lead its Elevenex tools and inherits the ordinary Codex configuration', () => {
  expect(
    orchestratorThreadConfig({ 'mcp_servers.elevenex': { url: 'loopback' } }),
  ).toEqual({
    'mcp_servers.elevenex': {
      url: 'loopback',
      enabled_tools: orchestratorToolNames,
      tools: Object.fromEntries(
        orchestratorToolNames.map((name) => [
          name,
          { approval_mode: 'approve' },
        ]),
      ),
    },
  });
});

it('does not merge a coordinator profile with inherited filesystem grants', () => {
  expect(() =>
    coordinatorPolicy(101, {
      permissions: {
        'elevenex-coordinator-101': {
          filesystem: { ':workspace_roots': 'write' },
        },
      },
    }),
  ).toThrow('already defined');
});

it.each([
  { activePermissionProfile: { id: ':read-only' } },
  { activePermissionProfile: { id: 'example', extends: ':workspace' } },
  { sandbox: { type: 'readOnly', networkAccess: true } },
  { sandbox: { type: 'workspaceWrite', networkAccess: false } },
  { runtimeWorkspaceRoots: ['other'] },
  { approvalPolicy: 'on-request' },
])(
  'fails closed when the effective coordinator permissions change: %p',
  (override) => {
    expect(() =>
      requireCoordinatorPolicy(
        {
          activePermissionProfile: { id: 'example', extends: null },
          sandbox: { type: 'readOnly', networkAccess: false },
          runtimeWorkspaceRoots: [],
          approvalPolicy: 'never',
          ...override,
        },
        'example',
      ),
    ).toThrow('did not confirm');
  },
);
