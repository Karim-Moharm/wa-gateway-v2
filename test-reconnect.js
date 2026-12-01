// node test-reconnect.js

const assert = require('assert');
const { nextRetryDelay } = require('./reconnect');

assert.strictEqual(nextRetryDelay(1, 428), 3000);           // first drop: same 3s as before
assert.strictEqual(nextRetryDelay(2, 428), 6000);           // then backs off
assert.strictEqual(nextRetryDelay(20, 428), 5 * 60 * 1000); // capped, never stops for network drops
assert.strictEqual(nextRetryDelay(4, 405), 24000);          // 405 still retried a few times
assert.strictEqual(nextRetryDelay(5, 405), null);           // then stops

console.log('reconnect: ok');
