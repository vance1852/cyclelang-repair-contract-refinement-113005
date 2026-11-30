#!/usr/bin/env node
// dclc：依赖契约编译器。换设备契约或脚本后重编，得到可执行产物与无法保证的输入范围。
// 用法：node bin/dclc.mjs <program.txt> [--target 设备名] [--artifact-id 产物号] [--out 目录]

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compileProgram, emitArtifactModule, rangesText, HOLDS_LABELS } from '../dcl/compile.mjs';

function parseArgs(argv) {
  const args = { target: undefined, artifactId: undefined, out: 'build' };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--target':
        args.target = argv[++i];
        break;
      case '--artifact-id':
        args.artifactId = argv[++i];
        break;
      case '--out':
        args.out = argv[++i];
        break;
      default:
        positional.push(argv[i]);
    }
  }
  if (positional.length !== 1) {
    console.error('用法：node bin/dclc.mjs <program.txt> [--target 设备名] [--artifact-id 产物号] [--out 目录]');
    process.exit(2);
  }
  args.program = positional[0];
  return args;
}

const args = parseArgs(process.argv.slice(2));
const source = await readFile(args.program, 'utf8');
const { artifact, report } = compileProgram(source, {
  target: args.target,
  artifactId: args.artifactId,
});

await mkdir(args.out, { recursive: true });
const artifactPath = join(args.out, 'artifact.json');
const modulePath = join(args.out, 'artifact.mjs');
await writeFile(artifactPath, JSON.stringify(artifact, null, 2) + '\n');
await writeFile(modulePath, emitArtifactModule(artifact));

console.log(`产物 ${artifact.id} → ${artifactPath} , ${modulePath}`);
console.log(`适配后真正用的签名：${report.effectiveSignature}`);
if (report.erased.length) console.log(`警告：返回声明缺长度参数 ${report.erased.join(', ')}，相关保证降级为现场见证`);
for (const call of report.calls) {
  console.log(`调用 ${call.name}：${HOLDS_LABELS[call.holds]}`);
  for (const req of call.requirements) {
    const parts = [];
    if (req.static.length) parts.push(`静态 ${rangesText(req.static)}`);
    if (req.witness.length) parts.push(`见证 ${rangesText(req.witness)}`);
    if (req.impossible.length) parts.push(`无法保证 ${rangesText(req.impossible)}`);
    console.log(`  ${req.text}：${parts.join('；')}`);
  }
}
if (report.unguaranteed.conditional.length) {
  console.log('向调用端暴露的有界可用条件：');
  for (const c of report.calls.flatMap(c => c.conditions)) {
    console.log(`  - [${c.call}] ${c.text}`);
  }
}
if (report.unguaranteed.impossible.length) {
  console.log('无法保证的输入范围：');
  for (const u of report.unguaranteed.impossible) {
    console.log(`  - [${u.call}] ${u.requirement}：${rangesText(u.ranges)}`);
  }
}
console.log(report.guaranteedForAll ? '结论：约束对所有允许输入成立。' : '结论：约束只对部分参数成立，详见上述条件。');
