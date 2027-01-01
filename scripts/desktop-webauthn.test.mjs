import { test } from 'node:test';
import assert from 'node:assert/strict';
import { touchIdClaims } from './desktop-webauthn.mjs';

test('a Developer ID profile can grant the desktop a single device keychain group', () => {
  const team = 'A1B2C3D4E5', bundle = 'app.elevenex.desktop', group = team + '.' + bundle + '.webauthn';
  const identity = { 'com.apple.application-identifier': team + '.' + bundle, 'com.apple.developer.team-identifier': team };
  const profile = { ExpirationDate: '2099-01-01', ProvisionsAllDevices: true,
    Entitlements: { ...identity, 'keychain-access-groups': [team + '.*'], 'get-task-allow': true } };
  const claims = value => touchIdClaims(value, team, bundle);
  const expected = { ...identity, 'keychain-access-groups': [group] };
  assert.deepEqual(claims(profile), expected);
  assert.deepEqual(claims({ ...profile, Entitlements: expected }), expected);
  for (const change of [{ ExpirationDate: '2021-01-01' }, { ProvisionsAllDevices: false },
    { Entitlements: { ...identity, 'keychain-access-groups': ['*'] } }, { Entitlements: identity }])
    assert.throws(() => claims({ ...profile, ...change }));
  assert.throws(() => touchIdClaims(profile, team, 'app.elevenex.other'));
  assert.throws(() => touchIdClaims(profile, 'Z1B2C3D4E5', bundle));
});
