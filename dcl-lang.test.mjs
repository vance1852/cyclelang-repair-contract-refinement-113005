import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from './dcl/parse.mjs';
import { compileProgram, emitArtifactModule, HOLDS } from './dcl/compile.mjs';

const program = await readFile('fixtures/program.txt', 'utf8');

test('解析 fixtures/program.txt 的五条语句', () => {
  const ast = parse(program);
  assert.equal(ast.statements.length, 5);
  const [contract, target, adapter, call, require] = ast.statements;
  assert.equal(contract.kind, 'contract');
  assert.deepEqual(contract.params[0], { name: 'n', sort: { kind: 'int', lo: 2, hi: 8 } });
  assert.deepEqual(contract.params[1], { name: 'p', sort: { kind: 'instance', type: 'Part' } });
  assert.deepEqual(contract.returns, { type: 'Data', args: ['n', 'p'] });
  assert.equal(target.kind, 'target');
  assert.equal(target.target, 'legacy');
  assert.deepEqual(adapter, { kind: 'adapter', target: 'legacy', capability: 'paired windows' });
  assert.equal(call.kind, 'call');
  assert.equal(call.name, 'join');
  assert.deepEqual(call.args, [
    { kind: 'ident', name: 'n' },
    { kind: 'ident', name: 'part' },
  ]);
  assert.equal(require.kind, 'require');
  assert.deepEqual(
    require.atoms.map(a => a.name),
    ['complete', 'same'],
  );
});

test('legacy 适配：complete 全域静态可行，same 仅 2..4 静态、5..8 需现场见证', () => {
  const { artifact, report } = compileProgram(program, { target: 'legacy', artifactId: 'a2' });
  assert.equal(report.artifactId, 'a2');
  assert.equal(report.guaranteedForAll, false);
  assert.deepEqual(report.erased, []);
  assert.match(report.effectiveSignature, /legacy\.scan\(m: 1\.\.4\) ×≤2/);

  const join = report.calls[0];
  assert.equal(join.name, 'join');
  assert.equal(join.holds, HOLDS.CONDITIONAL);
  const [complete, same] = join.requirements;
  assert.equal(complete.text, 'complete(n)');
  assert.deepEqual(complete.static, [[2, 8]]);
  assert.deepEqual(complete.impossible, []);
  assert.equal(same.text, 'same(part)');
  assert.deepEqual(same.static, [[2, 4]]);
  assert.deepEqual(same.witness, [[5, 8]]);

  // 向调用端暴露的有界可用条件
  assert.deepEqual(report.unguaranteed.impossible, []);
  assert.deepEqual(report.unguaranteed.conditional, [
    { call: 'join', requirement: 'same(part)', ranges: [[5, 8]] },
  ]);
  assert.equal(join.conditions.length, 1);
  assert.match(join.conditions[0].text, /5\.\.8/);

  // 产物保持参数化派发，不按每个数值出包
  assert.equal(artifact.calls[0].plan.maxCount, 4);
  assert.equal(artifact.calls[0].plan.maxWindows, 2);
  assert.equal(artifact.calls[0].plan.erasedLength, false);
});

test('换 wide 设备契约重编：约束对所有允许输入成立', () => {
  const wide = program
    .replace('target legacy scan(m: 1..4, p: Part) -> Segment<m,p>;', 'target wide scan(m: 1..8, p: Part) -> Segment<m,p>;')
    .replace('adapter legacy accepts paired windows;', 'adapter wide accepts paired windows;');
  const { report } = compileProgram(wide, { target: 'wide', artifactId: 'a3' });
  assert.equal(report.guaranteedForAll, true);
  assert.equal(report.calls[0].holds, HOLDS.FORALL);
  assert.deepEqual(report.calls[0].requirements[1].static, [[2, 8]]);
  assert.deepEqual(report.unguaranteed.conditional, []);
});

test('去掉 paired windows 能力后，5..8 无法保证', () => {
  const noPaired = program.replace('adapter legacy accepts paired windows;\n', '');
  const { report } = compileProgram(noPaired, { target: 'legacy' });
  assert.equal(report.calls[0].holds, HOLDS.PARTIAL);
  assert.deepEqual(report.unguaranteed.impossible, [
    { call: 'join', requirement: 'complete(n)', ranges: [[5, 8]] },
    { call: 'join', requirement: 'same(part)', ranges: [[5, 8]] },
  ]);
});

test('被擦掉长度声明的旧机：complete 失去静态面，全部依赖现场见证', async () => {
  const erased = await readFile('examples/erased.program.txt', 'utf8');
  const { artifact, report } = compileProgram(erased, { target: 'legacy' });
  assert.deepEqual(report.erased, ['m']);
  assert.match(report.effectiveSignature, /缺长度参数/);
  const complete = report.calls[0].requirements[0];
  assert.deepEqual(complete.static, []);
  assert.deepEqual(complete.witness, [[2, 8]]);
  assert.equal(report.calls[0].holds, HOLDS.CONDITIONAL);
  assert.equal(artifact.calls[0].plan.erasedLength, true);
});

test('依赖调用引用前次实际界，并暴露有界可用条件', async () => {
  const dependent = await readFile('examples/dependent.program.txt', 'utf8');
  const { artifact, report } = compileProgram(dependent, { target: 'legacy', artifactId: 'a5' });
  assert.equal(report.calls.length, 2);
  const [first, second] = report.calls;
  assert.equal(first.name, 'first');
  assert.equal(second.name, 'second');
  assert.deepEqual(second.dependsOn, ['first']);
  // complete(second.k) 挂到 second 上
  assert.ok(second.requirements.some(r => r.text === 'complete(second.k)'));
  // first.len 静态区间 2..8 越出 audit 声明界 2..6 → 暴露有界条件
  const condition = second.conditions.find(c => c.when === null);
  assert.ok(condition, '应暴露 first.len 的有界可用条件');
  assert.match(condition.text, /first\.len ∈ 2\.\.6/);
  const derived = artifact.calls[1].derivedArgs.find(d => d.param === 'k');
  assert.equal(derived.condition, 'first.len ∈ 2..6');
});

test('可执行产物模块独立运行：参数化窗口派发', async () => {
  const { artifact } = compileProgram(program, { target: 'legacy', artifactId: 'a2' });
  const dir = await mkdtemp(join(tmpdir(), 'dcl-artifact-'));
  try {
    const path = join(dir, 'artifact.mjs');
    await writeFile(path, emitArtifactModule(artifact));
    const module = await import(pathToFileURL(path).href);
    assert.deepEqual(module.planWindows(6), {
      n: 6,
      windows: [
        [0, 4],
        [4, 6],
      ],
      count: 2,
      feasible: true,
      needsWitness: true,
    });
    assert.equal(module.planWindows(3).needsWitness, false);
    assert.throws(() => module.planWindows(9), /越出闭合域/);
    assert.ok(Array.isArray(module.usableConditions()));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
