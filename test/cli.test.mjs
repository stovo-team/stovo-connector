import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { printHelp, printVersion } from '../src/main.mjs';

function outputFrom(write) {
  let output = '';
  const stream = new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback(); } });
  write(stream);
  return output;
}

test('CLI help describes the MCP-based bridge and setup without pairing', () => {
  const output = outputFrom(printHelp);
  assert.match(output, /Usage:/);
  assert.match(output, /Messenger/);
  assert.match(output, /stovo-connector setup/);
  assert.doesNotMatch(output, /pair|Insight relay/i);
});

test('CLI version is available', () => {
  assert.match(outputFrom(printVersion), /@stovo-team\/stovo-connector v0\.2\.0/);
});
