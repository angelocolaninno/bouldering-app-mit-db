const test = require('node:test');
const assert = require('node:assert/strict');
const gym = require('../gym-location.js');

const at = (latitude, longitude, accuracy = 30) => ({ latitude, longitude, accuracy });

test('a position inside Minimum Leutsch counts as a gym visit', () => {
  const result = gym.checkPosition(at(gym.GYM.lat, gym.GYM.lon));
  assert.equal(result.atGym, true);
  assert.equal(result.distance, 0);
});

test('the edge of the hall area counts, the neighbourhood does not', () => {
  // ~0.0009° Breite ≈ 100 m nördlich
  assert.equal(gym.checkPosition(at(gym.GYM.lat + 0.0009, gym.GYM.lon, 20)).atGym, true);
  // Bahnhof Oerlikon, gut 1 km entfernt
  const oerlikon = gym.checkPosition(at(47.4116, 8.5441, 20));
  assert.equal(oerlikon.atGym, false);
  assert.ok(oerlikon.distance > 800);
});

test('very inaccurate fixes are ignored even when centred on the hall', () => {
  assert.deepEqual(gym.checkPosition(at(gym.GYM.lat, gym.GYM.lon, 1500)), { atGym: false, distance: 0, reason: 'inaccurate' });
});

test('invalid input never checks in', () => {
  assert.equal(gym.checkPosition(null).atGym, false);
  assert.equal(gym.checkPosition({ latitude: NaN, longitude: 8 }).atGym, false);
});
