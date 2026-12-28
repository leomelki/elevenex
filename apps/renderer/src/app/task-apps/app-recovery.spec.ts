import { actionProblem, readProblem, refusalNotice, sightMessage } from './app-recovery';

const mac = { machine: 'Studio Mac', remote: true }, here = { machine: 'Mine', remote: false };

describe('App wording', () => {
  it('uses the words of the engine when it refused, and admits when the answer was lost', () => {
    const refused = actionProblem('again', { code: 'http', status: 409, reason: 'too-many-apps', message: 'Too many apps are running. Stop one first.' }, 'Viewer', here);
    expect(refused).toEqual({ title: 'Not launched', body: 'Too many apps are running. Stop one first.' });
    for (const lost of ['interrupted', { code: 'outcome-unknown', message: 'x' }, { code: 'http', status: 504, message: 'x' }] as const)
      expect(actionProblem('stop', lost, 'Viewer', here).body).toContain('may have happened');
    expect(actionProblem('allow', { code: 'unavailable', message: 'Offline' }, 'Viewer', mac)).toEqual({
      title: 'Can\'t reach Studio Mac', body: 'Nothing was changed. Reconnect, then try again.', diagnostic: 'unavailable · Offline',
    });
  });

  it('names a remote machine and never this one', () => {
    expect(readProblem('interrupted', mac).title).toBe('Can\'t reach Studio Mac');
    expect(readProblem({ code: 'timeout', message: '' }, here).title).toBe('Can\'t reach the engine on this computer');
    expect(refusalNotice('permission', mac).body).toContain('Studio Mac');
    expect(refusalNotice('permission', here).body).toContain('this Mac');
  });

  it('offers to try again only where that helps', () => {
    const again = (sight: Parameters<typeof sightMessage>[0]) => sightMessage(sight, null, 'Viewer', here).again;
    expect((['starting', 'waiting', 'locked'] as const).some(again)).toBe(false);
    expect((['ended', 'failed', 'lost', 'broken'] as const).every(again)).toBe(true);
    expect(sightMessage('failed', 'Windows cannot draw.', 'Viewer', here).diagnostic).toBe('Windows cannot draw.');
  });
});
