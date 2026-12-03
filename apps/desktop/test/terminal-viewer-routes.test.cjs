const { test } = require('node:test');
const assert = require('node:assert/strict');
const { needsDesktopViewerAccess } = require('../dist/remote/desktop-viewer-routes');

test('only exact terminal routes on the engine forward receive the private viewer capability', () => {
  const base = '/api/desktop-workspace/tasks/8/terminals';
  const id = '79899b23-e16c-435d-9a57-22b0c5b407ce';
  for (const request of ['GET '+base+'?agentTerminals=1', 'POST '+base+'/4', 'DELETE '+base+'/4',
    'GET '+base+'/4/output?after=0&generation='+id, 'GET '+base+'/4/context?generation='+id,
    'GET /desktop-terminal/v1?agentTerminals=1&taskId=8&terminalId=4&after=0&generation='+id])
    assert.equal(needsDesktopViewerAccess(request+' HTTP/1.1'), true, request);
  for (const request of ['GET /api/proxy/'+base, 'POST '+base+'/4/../proxy', 'GET '+base+'/4/stream?url=https://example.com',
    'POST https://example.com'+base+'/4', 'GET '+base+'?agentTerminals=1&redirect=other'])
    assert.equal(needsDesktopViewerAccess(request+' HTTP/1.1'), false, request);
});

