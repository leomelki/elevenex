/** Installed only in the isolated gallery window. Keep scope checks in PhoneFixture.fetch. */
export function pinnedFixture({ fixture }, action) {
  const trial = fixture.threads;
  if (action === 'install') {
    trial.lookups = [];
    const read = trial.read.bind(trial);
    trial.read = async (tasks, query, signal) => {
      if (!query.has('ids')) return read(tasks, query, signal);
      const ids = query.get('ids');
      if (!/^\d+(\.\d+){0,7}$/.test(ids) || query.toString() !== 'view=all&ids=' + ids) throw Error('Invalid lookup');
      trial.lookups.push(ids);
      if (trial.status) return Response.json({ message: 'Unavailable' }, { status: trial.status });
      const items = ids.split('.').flatMap(value => {
        const id = Number(value);
        const task = tasks.find(item => item.sessions.items.some(row => row.id === id));
        const session = task?.sessions.items.find(row => row.id === id);
        return session && session.status !== 'archived' ? [{ session, task }] : [];
      });
      return Response.json({ items, nextCursor: null });
    };
  }
  if (action === 'busy') {
    for (let id = 2000; id < 2100; id++) fixture.update(id, 'queued');
    fixture.update(3002, 'attention');
    fixture.update(101, 'review');
  }
  if (action === 'archive') fixture.update(3002, 'archived');
  if (action === 'offline') fixture.setOffline(true);
  if (action === 'online') { fixture.setOffline(false); fixture.update(3002, 'queued'); }
  if (action === 'legacy') { trial.status = 400; fixture.expire(); }
  if (action === 'renew') { trial.status = 0; fixture.expire(); }
  return { lookups: trial.lookups, sent: fixture.sent, opens: fixture.opens };
}
