#!/usr/bin/env node
// dclrun：执行核验。按编译产物核对现场记录，输出逐请求结果、隔离记录与业务视图。
// 用法：node bin/dclrun.mjs <artifact.json> (--records <records.json> | --wire <wire.json> --requests <records.json>)

import { readFile } from 'node:fs/promises';
import { createRunner, ERROR_LABELS, STATUS_LABELS } from '../dcl/runtime.mjs';
import { decodeWireSessions } from '../dcl/wire.mjs';

function parseArgs(argv) {
  const args = { records: undefined, wire: undefined, requests: undefined };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--records':
        args.records = argv[++i];
        break;
      case '--wire':
        args.wire = argv[++i];
        break;
      case '--requests':
        args.requests = argv[++i];
        break;
      default:
        positional.push(argv[i]);
    }
  }
  const ok =
    positional.length === 1 &&
    ((args.records && !args.wire && !args.requests) || (!args.records && args.wire && args.requests));
  if (!ok) {
    console.error('用法：node bin/dclrun.mjs <artifact.json> (--records <records.json> | --wire <wire.json> --requests <records.json>)');
    process.exit(2);
  }
  args.artifact = positional[0];
  return args;
}

const args = parseArgs(process.argv.slice(2));
const artifact = JSON.parse(await readFile(args.artifact, 'utf8'));

let requests;
let events;
if (args.records) {
  const records = JSON.parse(await readFile(args.records, 'utf8'));
  requests = records.requests;
  events = records.events;
} else {
  events = decodeWireSessions(JSON.parse(await readFile(args.wire, 'utf8')));
  requests = JSON.parse(await readFile(args.requests, 'utf8')).requests;
}

const runner = createRunner(artifact);
const report = runner.run({ requests, events });

console.log(`产物 ${report.artifactId}｜${report.effectiveSignature}`);
for (const result of report.results) {
  console.log(`请求 ${result.requestId}（${result.call}）：${STATUS_LABELS[result.status]}`);
  if (result.status === 'delivered') {
    console.log(`  试件 ${result.part}，长度 ${result.length}，覆盖 ${JSON.stringify(result.coverage)}`);
  }
  for (const [requirement, proof] of Object.entries(result.provenance ?? {})) {
    const basis = { static: '静态条件', witness: '现场见证', 'static+witness': '静态条件+现场见证' }[proof.basis];
    console.log(`  溯源 ${requirement}：${basis}（${proof.detail}）`);
  }
  for (const reason of result.reasons ?? []) console.log(`  原因：${reason}`);
  for (const note of result.notes ?? []) console.log(`  备注：${note}`);
}
if (report.quarantine.length) {
  console.log('隔离的矛盾记录：');
  for (const q of report.quarantine) {
    const kinds = q.kinds.map(k => ERROR_LABELS[k]).join('、');
    console.log(`  - 事件#${q.eventIndex}${q.request ? `（请求 ${q.request}）` : ''} ${kinds}：${q.reasons.join('；')}`);
  }
}
console.log(`业务视图（仅已交付）：${JSON.stringify(report.business)}`);
console.log(`汇总：${JSON.stringify(report.summary.byStatus)}，隔离 ${report.summary.quarantined} 条`);

// 有未证实/阻塞/拒绝的结果时以非零退出：未证实的组合不得流向业务端
const withheld = (report.summary.byStatus.unproven ?? 0) + (report.summary.byStatus.blocked ?? 0) + (report.summary.byStatus.rejected ?? 0);
process.exit(withheld === 0 ? 0 : 1);
