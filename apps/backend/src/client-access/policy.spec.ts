import { clientRoute } from './policy.js';

const root = '/api/client/v1/';
const workspace = root + 'desktop-workspace/';
const task = workspace + 'tasks/7/';
const session = task + 'sessions/5/';

describe('client route boundary', () => {
  it.each([
    ['GET', '/api/info'],
    ['GET', root + 'info?token=x'],
    ['GET', root + 'desktop-client/sessions'],
    ['POST', root + 'mcp'],
    ['GET', root + 'mcp-auth-proxy/80'],
    ['GET', root + 'desktop-browser/runtime/tasks/7/stream'],
    ['GET', task + 'terminals'],
    ['GET', task + 'artefacts'],
    ['GET', task + 'apps'],
    ['GET', task + '../7/git'],
    ['GET', task + '%2e%2e/7/git'],
    ['GET', task + 'git/'],
    ['GET', task + 'review%2Ffiles'],
    ['GET', task + 'review/files#x'],
    ['GET', workspace + 'tasks/07'],
    ['GET', workspace + 'projects/9007199254740992'],
    ['GET', task + 'sessions/9007199254740992/chat'],
    ['GET', task + 'sessions/0/chat'],
    ['POST', task + 'finish?confirmStop=true'],
    ['PATCH', task + 'git'],
    ['DELETE', session + 'delete'],
    ['POST', session + 'chat/events'],
    ['GET', session + 'chat/delivery/invalid'],
    ['HEAD', task + 'review/files'],
  ])('denies %s %s', (method, url) => {
    expect(clientRoute(method, url)).toBeNull();
  });

  it.each([
    ['GET', workspace + 'projects?limit=5'],
    ['GET', task + 'git'],
    ['GET', session + 'chat/delivery/0843850b-ad2c-4a14-8a11-e51df684d509'],
    ['PATCH', workspace + 'projects/13'],
    ['PATCH', task + 'stage'],
    ['POST', task + 'finish'],
    ['POST', session + 'chat/attachments'],
    ['POST', session + 'delete'],
    ['POST', workspace + 'projects/5/repositories'],
  ])('permits workspace request %s %s', (method, url) => {
    expect(clientRoute(method, url)).toEqual({ access: 'workspace' });
  });
});
