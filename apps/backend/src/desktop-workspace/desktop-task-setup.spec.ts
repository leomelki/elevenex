import { desktopTaskSetupIssue, desktopTaskSetupStep } from './desktop-task-setup.js';

describe('Desktop task setup display boundary', () => {
  it('offers retry for a saved workspace-limit failure without forwarding raw errors', () => {
    const issue = desktopTaskSetupIssue({
      code: 'worktree_limit_reached',
      count: 23,
      limit: 5,
      message: 'private output',
    });
    expect(issue).toMatchObject({
      code: 'other',
      canUseSnapshot: false,
      canExceedWorktreeLimit: true,
    });
    expect(issue?.message).toContain('Retry setup');
    expect(JSON.stringify(issue)).not.toContain('private');
  });
  it('exposes the recovery choices and path while dropping private setup details', () => {
    const issue = desktopTaskSetupIssue(
      JSON.stringify({
        code: 'external_checkout',
        path: '/work/existing',
        canSnapshot: true,
        message: 'Private command output',
        token: 'private',
      }),
    );
    expect(issue).toMatchObject({
      code: 'external-checkout',
      workspacePath: '/work/existing',
      canUseSnapshot: true,
    });
    expect(issue?.message).toContain('already checked out');
    expect(JSON.stringify(issue)).not.toMatch(/Private|private|token/);
  });
  it('names the fetch cause and saved revision without forwarding Git output', () => {
    const issue = desktopTaskSetupIssue(
      JSON.stringify({
        code: 'fetch_failed',
        ref: 'refs/remotes/origin/main',
        reason: 'auth',
        failure: 'fatal: private stderr https://token@example.test',
        detail: { stderr: 'private stderr' },
        savedCommit: 'b'.repeat(40),
        savedCommittedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        savedFetchedAt: null,
      }),
    );
    expect(issue).toEqual({
      code: 'other',
      message:
        'Could not refresh origin/main. Git could not authenticate with the remote. Retry, or start from the saved revision (bbbbbbb, committed 3 days ago); it may be behind the remote.',
      canUseSnapshot: false,
      canUseSavedRef: true,
      savedCommit: 'b'.repeat(40),
    });
    expect(JSON.stringify(issue)).not.toMatch(/private|token/);
  });
  it('offers no saved revision when none was fetched before', () => {
    const issue = desktopTaskSetupIssue({
      code: 'fetch_failed',
      ref: 'origin/main',
      reason: 'network',
      savedCommit: null,
    });
    expect(issue?.canUseSavedRef).toBeUndefined();
    expect(issue?.message).toBe(
      'Could not refresh origin/main. The remote could not be reached. Your task has been saved; retry setup or check the repository.',
    );
  });
  it.each([null, undefined])('omits absent failure metadata: %s', (value) =>
    expect(desktopTaskSetupIssue(value)).toBeUndefined(),
  );
  it.each([
    'not json',
    'x'.repeat(20000),
    { code: 'unknown', canSnapshot: true, message: 'secret' },
  ])(
    'uses safe generic feedback for malformed or unsupported errors',
    (value) => {
      expect(desktopTaskSetupIssue(value)).toMatchObject({
        code: 'other',
        canUseSnapshot: false,
      });
      expect(JSON.stringify(desktopTaskSetupIssue(value))).not.toContain(
        'secret',
      );
    },
  );
  it('never advertises external checkout consent for a busy or owned branch', () => {
    expect(
      desktopTaskSetupIssue({ code: 'branch_in_use', canSnapshot: true }),
    ).toMatchObject({ code: 'branch-in-use', canUseSnapshot: true });
    expect(
      desktopTaskSetupIssue({ code: 'environment_busy', canSnapshot: true }),
    ).toMatchObject({ code: 'environment-busy', canUseSnapshot: true });
    expect(
      desktopTaskSetupIssue({
        code: 'external_checkout',
        path: '/work/\ninvalid',
      })?.workspacePath,
    ).toBeUndefined();
  });
});

describe('Desktop task setup step', () => {
  const config = (preparationStage?: string) => JSON.stringify({ mode: 'new', branchName: 'x', preparationStage });
  it.each([
    ['refreshing_ref', 'fetching'],
    ['waiting_for_checkout', 'waiting'],
    ['preparing_checkout', 'checkout'],
    ['restoring_sessions', 'sessions'],
  ])('maps the %s stage to a bounded display step', (stage, step) => {
    expect(desktopTaskSetupStep('preparing', config(stage))).toBe(step);
    expect(desktopTaskSetupStep('failed', config(stage))).toBe(step);
  });
  it('reports a queued setup that has not started a stage', () => {
    expect(desktopTaskSetupStep('preparing', config())).toBe('queued');
    expect(desktopTaskSetupStep('preparing', null)).toBe('queued');
  });
  it('omits the step outside setup and for unknown or malformed stages', () => {
    expect(desktopTaskSetupStep('failed', config())).toBeUndefined();
    expect(desktopTaskSetupStep('ready', config('preparing_checkout'))).toBeUndefined();
    expect(desktopTaskSetupStep('finishing', config('preparing_checkout'))).toBeUndefined();
    expect(desktopTaskSetupStep('failed', config('private-stage'))).toBeUndefined();
    expect(desktopTaskSetupStep('failed', '{not json')).toBeUndefined();
    expect(desktopTaskSetupStep('preparing', config('__proto__'))).toBe('queued');
  });
});
