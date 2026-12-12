import { createTestDb } from '../database/testing/create-test-db.js';
import { actions } from '../database/schema/index.js';
import { ActionsService } from './actions.service.js';

it('retains saved definitions and protects surviving runs across the retirement migration', async () => {
  const db = createTestDb();
  const manager = {
    registerPersistence: jest.fn(),
    hasTmuxSessionForAction: jest.fn(async (id: number) => id === 2),
    reattach: jest.fn(async () => false),
    stop: jest.fn(async () => true),
  };
  try {
    db.db
      .insert(actions)
      .values(
        ['old build', 'old server', 'favorite'].map((name, i) => ({
          name,
          command: 'echo saved',
          currentOutput: 'partial output from the old engine',
          worktreePath: '/recovery',
          status: i < 2 ? 'running' : 'idle',
        })),
      )
      .run();
    const recovery = new ActionsService(db.db, manager as never);
    await recovery.onModuleInit();
    expect(await recovery.findOne(1)).toMatchObject({ status: 'stopped', currentOutput: 'partial output from the old engine' });
    expect((await recovery.findOne(2)).status).toBe('running');
    expect((await recovery.findOne(3)).command).toBe('echo saved');
    expect(await recovery.getRunningCount('/recovery')).toEqual({ count: 1 });
    await recovery.stop(2, true);
    expect(manager.stop).toHaveBeenCalledWith(2, true);
  } finally {
    db.sqlite.close();
  }
});
