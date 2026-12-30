import { describe, expect, it } from 'vitest';
import { setupElapsed, workspaceSetupSteps, workspaceTaskSignal } from './workspace-task-progress';
import { workspaceTask } from '../testing/samples';

const task = workspaceTask(1, { branchName: 'refs/heads/feature/x' });

describe('workspace task progress', () => {
  it('reports nothing for a ready or closed workspace', () => {
    expect(workspaceTaskSignal(task)).toBeNull();
    expect(workspaceTaskSignal({ ...task, state: 'preparing', archivedAt: 'now' })).toBeNull();
    expect(workspaceSetupSteps({ ...task, setupStep: 'checkout' })).toBeNull();
  });

  it('follows the order of the engine, and shows nothing before the first step', () => {
    expect(workspaceSetupSteps({ ...task, state: 'preparing' })).toBeNull();
    expect(workspaceSetupSteps({ ...task, state: 'preparing', setupStep: 'queued' })?.map(step => step.state)).toEqual(['active', 'todo', 'todo']);
    expect(workspaceSetupSteps({ ...task, state: 'preparing', setupStep: 'sessions' })?.map(step => step.state)).toEqual(['done', 'done', 'active']);
    expect(workspaceSetupSteps({ ...task, state: 'preparing', setupStep: 'checkout' })?.[1]?.detail).toBe('Checking out feature/x');
    expect(workspaceSetupSteps({ ...task, state: 'failed', setupStep: 'fetching' })?.map(step => step.state)).toEqual(['failed', 'todo', 'todo']);
  });

  it('summarizes every lifecycle state the open session or sidebar can see', () => {
    expect(workspaceTaskSignal({ ...task, state: 'preparing' })).toMatchObject({ tone: 'working', description: 'Setting up workspace' });
    expect(workspaceTaskSignal({ ...task, state: 'preparing', setupStep: 'waiting' })?.description).toContain('waiting for the repository');
    expect(workspaceTaskSignal({ ...task, state: 'failed', setupStep: 'checkout' })).toMatchObject({ tone: 'attention', label: 'Needs setup' });
    expect(workspaceTaskSignal({ ...task, state: 'failed', setupIssue: { code: 'other', message: 'x', canUseSnapshot: false, closeFailed: true } }))
      .toMatchObject({ tone: 'attention', label: 'Close failed' });
    expect(workspaceTaskSignal({ ...task, state: 'finishing' })).toMatchObject({ tone: 'working', label: 'Closing' });
  });

  it('formats elapsed time after the first few seconds', () => {
    expect(setupElapsed(4_999)).toBeUndefined();
    expect(setupElapsed(65_000)).toBe('1:05');
    expect(setupElapsed(Number.NaN)).toBeUndefined();
  });
});
