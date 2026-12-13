import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readSecret } from '../src/secret.js';

test('token prompt never echoes input and restores terminal mode', async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = value => { input.isRaw = value; };
  let output = '';
  const secret = readSecret('Token: ', input, { write: text => { output += text; } });
  input.emit('keypress', 'private-token', { name: undefined });
  input.emit('keypress', '\r', { name: 'return' });
  assert.equal(await secret, 'private-token');
  assert.equal(output, 'Token: \n');
  assert.equal(input.isRaw, false);
  input.destroy();
});
