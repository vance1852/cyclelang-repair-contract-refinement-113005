import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { compileProgram } from './dcl/compile.mjs';
import { createRunner } from './dcl/runtime.mjs';
import { decodeWireSessions, fetchWireBytes, fetchWireRecords } from './dcl/wire.mjs';

const program = await readFile('fixtures/program.txt', 'utf8');
const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));
const { artifact } = compileProgram(program, { target: 'legacy', artifactId: 'a2' });

test('wire 分片解码后与 records.json 的事件流一致', () => {
  assert.deepEqual(decodeWireSessions(sessions), records.events);
});

test('回环重连取回的事件流可直接执行核验', async () => {
  let index = 0;
  const relay = createServer(socket => {
    const chunks = sessions[index++];
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const { port } = relay.address();
    const events = await fetchWireRecords({ host: '127.0.0.1', port, sessions: sessions.length });
    assert.equal(index, sessions.length);
    const runner = createRunner(artifact);
    const report = runner.run({ requests: records.requests, events });
    assert.deepEqual(report.summary.byStatus, { delivered: 2 });
    assert.equal(report.quarantine.length, 1);
    assert.deepEqual(
      report.business.map(b => b.requestId),
      ['w1', 'w2'],
    );
  } finally {
    relay.close();
    await once(relay, 'close');
  }
});

test('现场取数只允许回环地址', async () => {
  await assert.rejects(fetchWireBytes({ host: '192.0.2.1', port: 9 }), /回环/);
});
