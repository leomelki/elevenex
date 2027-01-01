const test = require('node:test');
const assert = require('node:assert/strict');
const { address, portable } = require('../dist/phone/routes');

test('HTTPS threads matches the Connect lookup grammar before forwarding', () => {
  const request = (query, method = 'GET') => portable(method, address('/api/desktop-workspace/threads?' + query));
  for (const query of ['view=all&ids=13.29.401', 'ids=9007199254740991.7.6.5.4.3.2.1&view=all', 'view=all&ids=1']) {
    assert.equal(request(query), true);
    for (const method of ['POST', 'PATCH', 'DELETE', 'HEAD']) assert.equal(request(query, method), false);
  }
  for (const query of [
    'ids=1', 'view=all&ids=1&ids=2', 'view=all&view=all&ids=2', 'view=all&ids=1&limit=1',
    'view=all&query=&ids=1', 'ids=1&cursor=x&view=all', 'view=all&ids=1&task=2',
    ...['running', 'attention', 'unread', 'archived'].map(view => 'view=' + view + '&ids=1'),
    ...['', '1.2.1', '1.2.3.4.5.6.7.8.9', '9007199254740992', '0', '1.02', '-2', '+1', '1e2',
      '1..2', '.2', '1.', '1,2', '1%2E2', '%31', '1=2'].map(ids => 'view=all&ids=' + ids),
  ]) assert.throws(() => request(query), { status: 400 }, query);
});
