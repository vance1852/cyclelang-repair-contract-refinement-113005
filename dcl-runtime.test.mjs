import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compileProgram } from './dcl/compile.mjs';
import { createRunner, ErrorKind } from './dcl/runtime.mjs';

const program = await readFile('fixtures/program.txt', 'utf8');
const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
const { artifact } = compileProgram(program, { target: 'legacy', artifactId: 'a2' });
const runner = createRunner(artifact);

function runWith(events, requests = records.requests) {
  return runner.run({ requests, events });
}

test('现场记录组装：w1 两段见证拼合，w2 单段静态成立，矛盾记录被隔离分类', () => {
  const report = runWith(records.events);
  const [w1, w2] = report.results;

  assert.equal(w1.status, 'delivered');
  assert.equal(w1.part, 'P2');
  assert.equal(w1.length, 6);
  assert.deepEqual(w1.coverage, [[0, 6]]);
  // 回查：complete 由静态条件+现场见证支持，same 由现场见证支持
  assert.equal(w1.provenance['complete(n)'].basis, 'static+witness');
  assert.equal(w1.provenance['same(part)'].basis, 'witness');
  assert.deepEqual(w1.provenance['same(part)'].witnesses, [1, 4]);

  assert.equal(w2.status, 'delivered');
  assert.equal(w2.provenance['same(part)'].basis, 'static');

  // 迟到的 P1 段被隔离，同时属旧批迟到与错误对象
  assert.equal(report.quarantine.length, 1);
  const q = report.quarantine[0];
  assert.equal(q.eventIndex, 2);
  assert.equal(q.request, 'w1');
  assert.ok(q.kinds.includes(ErrorKind.StaleBatch));
  assert.ok(q.kinds.includes(ErrorKind.WrongObject));

  assert.deepEqual(report.summary.byStatus, { delivered: 2 });
  assert.equal(report.business.length, 2);
});

test('未证实的组合不交给业务端，且不吞掉其他独立结果', () => {
  // 去掉完好的 P2[4,6] 段：w1 只剩 P2[0,4] 与迟到的 P1[4,6]
  const events = records.events.filter((_, i) => i !== 4);
  const report = runWith(events);
  const [w1, w2] = report.results;
  assert.equal(w1.status, 'unproven');
  assert.deepEqual(w1.missing, [{ gap: [4, 6] }]);
  assert.equal(w2.status, 'delivered');
  assert.deepEqual(report.business.map(b => b.requestId), ['w2']);
});

test('目标给出更宽的结果：接受并裁剪到请求长度', () => {
  const events = records.events.map(e =>
    e.kind === 'segment' && e.request === 'w2' ? { ...e, span: [0, 4] } : e,
  );
  const report = runWith(events);
  const w2 = report.results.find(r => r.requestId === 'w2');
  assert.equal(w2.status, 'delivered');
  assert.equal(w2.length, 3);
  assert.deepEqual(w2.coverage, [[0, 3]]);
  assert.ok(w2.notes.some(n => n.includes('宽于请求')));
});

test('超出承诺的记录：单段超上限、区间畸形、未派发请求、未知种类', () => {
  const events = [
    ...records.events,
    { device: 'legacy', kind: 'segment', request: 'w1', part: 'P2', span: [0, 5] }, // 5 项 > 4 项承诺
    { device: 'legacy', kind: 'segment', request: 'w1', part: 'P2', span: [3, 3] }, // 畸形
    { device: 'legacy', kind: 'segment', request: 'w9', part: 'P2', span: [0, 2] }, // 未派发
    { device: 'legacy', kind: 'mystery' },
  ];
  const report = runWith(events);
  const exceeded = report.quarantine.filter(q => q.kinds.includes(ErrorKind.ExceedsPromise));
  assert.equal(exceeded.length, 4);
  assert.ok(exceeded[0].reasons[0].includes('超出设备承诺'));
  assert.ok(exceeded[1].reasons[0].includes('畸形'));
  assert.ok(exceeded[2].reasons[0].includes('未派发的请求'));
  assert.ok(exceeded[3].reasons[0].includes('未知记录种类'));
  // 独立结果不受影响
  assert.deepEqual(report.summary.byStatus, { delivered: 2 });
});

test('旧批迟到：读入产物不符、请求指向旧产物', () => {
  const events = [{ device: 'legacy', kind: 'loaded', artifact: 'a1' }, ...records.events.slice(1)];
  const report = runWith(events);
  assert.ok(report.quarantine.some(q => q.kinds.includes(ErrorKind.StaleBatch) && q.record.kind === 'loaded'));
  assert.deepEqual(report.summary.byStatus, { delivered: 2 });

  const staleRequests = records.requests.map(r => ({ ...r, artifact: 'a0' }));
  const report2 = runWith(records.events, staleRequests);
  assert.deepEqual(report2.summary.byStatus, { rejected: 2 });
  assert.equal(report2.business.length, 0);
});

test('段数超出适配承诺被隔离', () => {
  const events = [
    ...records.events,
    { device: 'legacy', kind: 'segment', request: 'w1', part: 'P2', span: [0, 2] },
  ];
  const report = runWith(events);
  assert.ok(
    report.quarantine.some(q => q.kinds.includes(ErrorKind.ExceedsPromise) && q.reasons[0].includes('段数超出适配承诺')),
  );
  assert.equal(report.results[0].status, 'delivered');
});

test('依赖调用：second 引用 first 返回的实际界', async () => {
  const dependent = await readFile('examples/dependent.program.txt', 'utf8');
  const compiled = compileProgram(dependent, { target: 'legacy', artifactId: 'a5' });
  const depRunner = createRunner(compiled.artifact);
  const requests = [
    { id: 'r1', call: 'first', artifact: 'a5', n: 6, part: 'P2' },
    { id: 'r2', call: 'second', artifact: 'a5', part: 'P2' },
  ];
  const events = [
    { device: 'legacy', kind: 'loaded', artifact: 'a5' },
    { device: 'legacy', kind: 'segment', request: 'r1', part: 'P2', span: [0, 4] },
    { device: 'legacy', kind: 'segment', request: 'r1', part: 'P2', span: [4, 6] },
    { device: 'legacy', kind: 'segment', request: 'r2', part: 'P2', span: [0, 4] },
    { device: 'legacy', kind: 'segment', request: 'r2', part: 'P2', span: [4, 6] },
  ];
  const report = depRunner.run({ requests, events });
  const [r1, r2] = report.results;
  assert.equal(r1.status, 'delivered');
  assert.equal(r2.status, 'delivered');
  assert.equal(r2.length, 6); // 由 first.len 实际值派生
});

test('依赖未交付时后续调用阻塞，但不影响其他独立结果', async () => {
  const dependent = await readFile('examples/dependent.program.txt', 'utf8');
  const compiled = compileProgram(dependent, { target: 'legacy', artifactId: 'a5' });
  const depRunner = createRunner(compiled.artifact);
  const requests = [
    { id: 'r1', call: 'first', artifact: 'a5', n: 6, part: 'P2' },
    { id: 'r2', call: 'second', artifact: 'a5', part: 'P2' },
  ];
  const events = [
    { device: 'legacy', kind: 'segment', request: 'r1', part: 'P2', span: [0, 4] },
    { device: 'legacy', kind: 'segment', request: 'r2', part: 'P2', span: [0, 4] },
    { device: 'legacy', kind: 'segment', request: 'r2', part: 'P2', span: [4, 6] },
  ];
  const report = depRunner.run({ requests, events });
  const [r1, r2] = report.results;
  assert.equal(r1.status, 'unproven');
  assert.equal(r2.status, 'blocked');
  assert.equal(r2.missing[0].dependency, 'first');
  assert.equal(report.business.length, 0);
});

test('派生长度越出声明界：运行时检查拒绝派发', async () => {
  const dependent = await readFile('examples/dependent.program.txt', 'utf8');
  const compiled = compileProgram(dependent, { target: 'legacy', artifactId: 'a5' });
  const depRunner = createRunner(compiled.artifact);
  const requests = [
    { id: 'r1', call: 'first', artifact: 'a5', n: 7, part: 'P2' },
    { id: 'r2', call: 'second', artifact: 'a5', part: 'P2' },
  ];
  const events = [
    { device: 'legacy', kind: 'segment', request: 'r1', part: 'P2', span: [0, 4] },
    { device: 'legacy', kind: 'segment', request: 'r1', part: 'P2', span: [4, 7] },
  ];
  const report = depRunner.run({ requests, events });
  const [r1, r2] = report.results;
  assert.equal(r1.status, 'delivered');
  assert.equal(r1.length, 7);
  assert.equal(r2.status, 'rejected'); // first.len = 7 越出 audit 的 2..6
  assert.ok(r2.reasons[0].includes('2..6'));
});

test('跨调用同一性：实例不一致即拒绝，一致才交付', () => {
  const source = [
    'contract scan(n: 2..4, p: Part) -> Data<n,p>;',
    'target legacy scan(m: 1..4, p: Part) -> Segment<m,p>;',
    'call a(scan(n,pa));',
    'call b(scan(n,pb));',
    'require complete(n) and same(a.part, b.part);',
  ].join('\n');
  const { artifact: crossArtifact, report: crossReport } = compileProgram(source, {
    target: 'legacy',
    artifactId: 'a7',
  });
  // same(a.part, b.part) 挂到 b，且只能由见证支持
  const b = crossReport.calls.find(c => c.name === 'b');
  assert.ok(b.requirements.some(r => r.kind === 'same-eq'));

  const crossRunner = createRunner(crossArtifact);
  const events = [
    { device: 'legacy', kind: 'segment', request: 'ra', part: 'P1', span: [0, 3] },
    { device: 'legacy', kind: 'segment', request: 'rb', part: 'P1', span: [0, 3] },
  ];
  const ok = crossRunner.run({
    requests: [
      { id: 'ra', call: 'a', artifact: 'a7', n: 3, part: 'P1' },
      { id: 'rb', call: 'b', artifact: 'a7', n: 3, part: 'P1' },
    ],
    events,
  });
  assert.deepEqual(ok.summary.byStatus, { delivered: 2 });

  const mixed = crossRunner.run({
    requests: [
      { id: 'ra', call: 'a', artifact: 'a7', n: 3, part: 'P1' },
      { id: 'rb', call: 'b', artifact: 'a7', n: 3, part: 'P2' },
    ],
    events: events.map(e => (e.request === 'rb' ? { ...e, part: 'P2' } : e)),
  });
  const [ra, rb] = mixed.results;
  assert.equal(ra.status, 'delivered'); // 独立结果不被吞
  assert.equal(rb.status, 'rejected');
  assert.ok(rb.reasons[0].includes('same(a.part, b.part)'));
});
