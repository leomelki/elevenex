import { NavigationEventsService } from '../navigation/navigation-events.service.js';

it('coalesces repeated IDs and falls back to bounded reconciliation after a missed or unscoped update', () => {
  const events = new NavigationEventsService();
  try {
    events.orchestratorChanged(2);
    events.invalidate();
    events.orchestratorChanged(2, true);
    expect(events.orchestratorChangesSince(0)).toEqual({
      from: 0,
      ids: [2],
      decisions: true,
      closed: false,
    });
    const from = events.revision;
    events.orchestratorChanged(3, false, true);
    expect(events.orchestratorChangesSince(from)).toEqual({
      from: 2,
      ids: [3],
      decisions: false,
      closed: true,
    });
    events.orchestratorChanged();
    expect(events.orchestratorChangesSince(from)).toBeUndefined();
    for (let i = 0; i < 130; i++) events.orchestratorChanged(4);
    expect(events.orchestratorChangesSince(0)).toBeUndefined();
    expect(events.orchestratorChangesSince(events.revision - 1)?.ids).toEqual([
      4,
    ]);
  } finally {
    events.onModuleDestroy();
  }
});
