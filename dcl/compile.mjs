// 依赖契约编译器：把契约源稿与目标设备声明适配成可执行产物。
//
// 编译期判定（长度域闭合，逐值枚举）：
//   - complete(n)：窗口数 ceil(n/maxCount) 不超过适配能力即静态可行；
//   - same(part)：单段时静态成立，多段时只能由现场见证支持；
//   - 返回声明被擦除长度参数时，complete 失去静态面，全部降级为见证。
// 输出：artifact（参数化派发，不按每个数值单独出包）、report
// （对每个调用给出 forall / conditional / partial / impossible，
//  以及向调用端暴露的有界可用条件和无法保证的输入范围）。

import { createHash } from 'node:crypto';
import { parse, exprText } from './parse.mjs';

export const HOLDS = Object.freeze({
  FORALL: 'forall',
  CONDITIONAL: 'conditional',
  PARTIAL: 'partial',
  IMPOSSIBLE: 'impossible',
});

export const HOLDS_LABELS = Object.freeze({
  forall: '对所有允许输入成立',
  conditional: '部分参数需现场见证',
  partial: '部分输入无法保证',
  impossible: '无法保证',
});

const WINDOW_WORDS = new Map([
  ['single', 1],
  ['paired', 2],
  ['triple', 3],
  ['quadruple', 4],
]);

const MAX_DOMAIN = 4096;

export class CompileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CompileError';
  }
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function enumerate(lo, hi, what) {
  if (hi - lo + 1 > MAX_DOMAIN) throw new CompileError(`${what} 的域过大（${lo}..${hi}）`);
  const values = [];
  for (let v = lo; v <= hi; v++) values.push(v);
  return values;
}

// 把满足谓词的连续整数值合并为闭区间列表 [[lo,hi],...]
export function rangesOf(values, predicate) {
  const ranges = [];
  for (const v of values) {
    if (!predicate(v)) continue;
    const last = ranges[ranges.length - 1];
    if (last && last[1] === v - 1) last[1] = v;
    else ranges.push([v, v]);
  }
  return ranges;
}

export function rangesText(ranges) {
  return ranges.map(([lo, hi]) => (lo === hi ? `${lo}` : `${lo}..${hi}`)).join(', ');
}

function parseWindows(capability) {
  if (!capability) return 1;
  const [word, rest] = capability.split(' ');
  const n = WINDOW_WORDS.get(word);
  if (n === undefined || rest !== 'windows') {
    throw new CompileError(
      `不认识的适配能力 ${JSON.stringify(capability)}，支持：${[...WINDOW_WORDS.keys()].map(w => w + ' windows').join(' / ')}`,
    );
  }
  return n;
}

export function compileProgram(source, options = {}) {
  const ast = parse(source);
  const contracts = new Map();
  const targets = [];
  const adapters = new Map();
  const calls = [];
  const requires = [];
  for (const stmt of ast.statements) {
    switch (stmt.kind) {
      case 'contract':
        if (contracts.has(stmt.name)) throw new CompileError(`契约 ${stmt.name} 重复声明`);
        contracts.set(stmt.name, stmt);
        break;
      case 'target':
        targets.push(stmt);
        break;
      case 'adapter':
        adapters.set(stmt.target, stmt);
        break;
      case 'call':
        calls.push(stmt);
        break;
      case 'require':
        requires.push(stmt);
        break;
    }
  }
  if (calls.length === 0) throw new CompileError('源稿没有任何 call');

  const targetName = options.target ?? targets[0]?.target;
  const targetDecl = targets.find(t => t.target === targetName);
  if (!targetDecl) {
    throw new CompileError(`没有目标 ${targetName ?? ''} 的声明（已知：${targets.map(t => t.target).join(', ') || '无'}）`);
  }
  const targetInt = targetDecl.params.find(p => p.sort.kind === 'int');
  if (!targetInt) throw new CompileError(`目标 ${targetName} 缺少有界整数参数`);
  const paramNames = new Set(targetDecl.params.map(p => p.name));
  for (const arg of targetDecl.returns.args) {
    if (!paramNames.has(arg)) {
      throw new CompileError(`目标 ${targetName} 的返回声明引用了未声明的参数 ${arg}`);
    }
  }
  // 返回声明里被擦掉的长度参数：静态面随之失效
  const erased = targetDecl.params
    .filter(p => p.sort.kind === 'int' && !targetDecl.returns.args.includes(p.name))
    .map(p => p.name);
  const erasedLength = erased.includes(targetInt.name);

  const maxCount = targetInt.sort.hi;
  const maxWindows = parseWindows(adapters.get(targetName)?.capability);

  // ---- 解析调用与参数绑定 ----
  const compiledCalls = calls.map((stmt, index) => {
    const contract = contracts.get(stmt.fn);
    if (!contract) throw new CompileError(`call ${stmt.name} 引用了未声明的契约 ${stmt.fn}`);
    if (stmt.args.length !== contract.params.length) {
      throw new CompileError(`call ${stmt.name} 实参 ${stmt.args.length} 个，契约 ${stmt.fn} 需要 ${contract.params.length} 个`);
    }
    const lengthParam =
      contract.params.find(p => p.sort.kind === 'int' && contract.returns.args.includes(p.name)) ??
      contract.params.find(p => p.sort.kind === 'int');
    if (!lengthParam) throw new CompileError(`契约 ${stmt.fn} 缺少有界整数参数`);

    const call = {
      name: stmt.name,
      fn: stmt.fn,
      index,
      contract,
      lengthParam: lengthParam.name,
      args: [],
      dependsOn: [],
    };

    contract.params.forEach((param, i) => {
      const expr = stmt.args[i];
      if (param.sort.kind === 'int') {
        const interval = staticInterval(expr, call, calls, contracts, param);
        call.args.push({ param: param.name, role: 'int', expr, interval, domain: [param.sort.lo, param.sort.hi] });
      } else {
        const variable = instanceVariable(expr, call, calls);
        call.args.push({ param: param.name, role: 'instance', expr, variable });
      }
    });
    return call;
  });

  // ---- 解析 require，挂到相应调用 ----
  const requirementAtoms = requires.flatMap(r => r.atoms);
  for (const call of compiledCalls) call.requirements = [];
  for (const atom of requirementAtoms) {
    if (atom.name !== 'complete' && atom.name !== 'same') {
      throw new CompileError(`不支持的约束 ${atom.name}（支持 complete / same）`);
    }
    const text = `${atom.name}(${atom.args.map(exprText).join(', ')})`;
    // 含限定引用（second.k、first.part）的约束挂到被引用调用中序号最大者；
    // 不含限定的约束逐调用解析，挂到每个能解析的调用上。
    const referenced = new Set(atom.args.filter(a => a.kind === 'field').map(a => a.of));
    if (referenced.size === 0) {
      let attached = 0;
      for (const call of compiledCalls) {
        const requirement = resolveAtomInScope(atom, call, compiledCalls);
        if (requirement) {
          call.requirements.push(requirement);
          attached++;
        }
      }
      if (attached === 0) throw new CompileError(`约束 ${text} 对任何调用都无法解析`);
    } else {
      let target = null;
      for (const call of compiledCalls) if (referenced.has(call.name)) target = call;
      if (!target) throw new CompileError(`约束 ${text} 引用了不存在的调用`);
      const requirement = resolveAtomInScope(atom, target, compiledCalls);
      if (!requirement) throw new CompileError(`约束 ${text} 无法在调用 ${target.name} 上解析`);
      target.requirements.push(requirement);
    }
  }

  // ---- 静态判定 ----
  const reportCalls = [];
  const unguaranteed = { conditional: [], impossible: [] };
  const artifactCalls = [];

  for (const call of compiledCalls) {
    const lengthArg = call.args.find(a => a.param === call.lengthParam);
    const domainValues = enumerate(lengthArg.interval[0], lengthArg.interval[1], `call ${call.name} 长度域`);
    const windowsOf = n => Math.ceil(n / maxCount);
    const feasible = n => windowsOf(n) <= maxWindows;

    const requirements = [];
    const conditions = [];

    for (const req of call.requirements) {
      if (req.kind === 'complete') {
        const staticRanges = erasedLength ? [] : rangesOf(domainValues, feasible);
        const witnessRanges = rangesOf(domainValues, feasible);
        const impossible = rangesOf(domainValues, n => !feasible(n));
        requirements.push({ text: req.text, kind: 'complete', static: staticRanges, witness: witnessRanges, impossible });
        if (impossible.length) {
          unguaranteed.impossible.push({ call: call.name, requirement: req.text, ranges: impossible });
        } else if (erasedLength) {
          unguaranteed.conditional.push({ call: call.name, requirement: req.text, ranges: witnessRanges });
          conditions.push({
            call: call.name,
            when: witnessRanges,
            need: req.text,
            text: `返回声明缺长度参数：${req.text} 只能由现场见证支持`,
          });
        }
      } else if (req.kind === 'same') {
        const staticRanges = rangesOf(domainValues, n => feasible(n) && windowsOf(n) === 1);
        const witnessRanges = rangesOf(domainValues, n => feasible(n) && windowsOf(n) > 1);
        const impossible = rangesOf(domainValues, n => !feasible(n));
        requirements.push({ text: req.text, kind: 'same', static: staticRanges, witness: witnessRanges, impossible });
        if (impossible.length) {
          unguaranteed.impossible.push({ call: call.name, requirement: req.text, ranges: impossible });
        }
        if (witnessRanges.length) {
          unguaranteed.conditional.push({ call: call.name, requirement: req.text, ranges: witnessRanges });
          conditions.push({
            call: call.name,
            when: witnessRanges,
            need: req.text,
            text: `n ∈ ${rangesText(witnessRanges)}：${req.text} 需现场见证（多段拼合须同试件）`,
          });
        }
      } else if (req.kind === 'same-eq') {
        const identical = req.variables.every(v => v === req.variables[0]);
        const staticRanges = identical ? rangesOf(domainValues, feasible) : [];
        const witnessRanges = identical ? [] : rangesOf(domainValues, feasible);
        requirements.push({ text: req.text, kind: 'same-eq', static: staticRanges, witness: witnessRanges, impossible: [] });
        if (witnessRanges.length) {
          unguaranteed.conditional.push({ call: call.name, requirement: req.text, ranges: witnessRanges });
          conditions.push({
            call: call.name,
            when: witnessRanges,
            need: req.text,
            text: `${req.text} 需现场见证（跨调用实例相等）`,
          });
        }
      }
    }

    // 依赖实参越出契约声明界时，向调用端暴露有界可用条件
    const derivedArgs = [];
    for (const arg of call.args) {
      if (arg.role !== 'int') continue;
      if (arg.expr.kind === 'ident' && arg.expr.name === arg.param) continue;
      const [lo, hi] = arg.interval;
      const [dLo, dHi] = arg.domain;
      const entry = { param: arg.param, expr: arg.expr, interval: arg.interval, domain: arg.domain };
      if (lo < dLo || hi > dHi) {
        const text = `${exprText(arg.expr)} ∈ ${dLo}..${dHi}`;
        entry.condition = text;
        conditions.push({ call: call.name, when: null, need: text, text: `运行时检查：${text}（越界即拒绝派发）` });
        unguaranteed.conditional.push({ call: call.name, requirement: text, ranges: null });
      }
      derivedArgs.push(entry);
    }

    const rangeSize = ranges => ranges.reduce((s, [lo, hi]) => s + hi - lo + 1, 0);
    const anyImpossible = requirements.some(r => r.impossible.length > 0);
    const allImpossible = requirements.length > 0 && requirements.every(r => r.static.length === 0 && r.witness.length === 0);
    // 条件性 = 见证域超出静态域（仍需现场见证才能成立的部分）
    const anyConditional =
      requirements.some(r => rangeSize(r.witness) > rangeSize(r.static)) || derivedArgs.some(d => d.condition);
    const holds = allImpossible
      ? HOLDS.IMPOSSIBLE
      : anyImpossible
        ? HOLDS.PARTIAL
        : anyConditional
          ? HOLDS.CONDITIONAL
          : HOLDS.FORALL;

    reportCalls.push({
      name: call.name,
      fn: call.fn,
      holds,
      length: { param: call.lengthParam, domain: lengthArg.domain },
      requirements,
      conditions,
      dependsOn: call.dependsOn,
    });

    artifactCalls.push({
      name: call.name,
      fn: call.fn,
      lengthParam: call.lengthParam,
      args: call.args.map(a =>
        a.role === 'int'
          ? { param: a.param, role: 'int', expr: a.expr, domain: a.domain }
          : { param: a.param, role: 'instance', expr: a.expr },
      ),
      domain: lengthArg.domain,
      plan: { maxCount, maxWindows, erasedLength },
      requirements: call.requirements.map(r =>
        r.kind === 'complete'
          ? { kind: 'complete', text: r.text, expr: r.expr, staticFacet: !erasedLength }
          : r.kind === 'same'
            ? { kind: 'same', text: r.text, intra: true }
            : { kind: 'same-eq', text: r.text, variables: r.variables, calls: r.calls },
      ),
      derivedArgs: derivedArgs.map(d => ({ ...d, expr: d.expr })),
      dependsOn: call.dependsOn,
    });
  }

  const artifactId = options.artifactId ?? 'a-' + sha256(source).slice(0, 8);
  const effectiveSignature =
    `${targetName}.${targetDecl.name}(${targetInt.name}: ${targetInt.sort.lo}..${targetInt.sort.hi}) ×≤${maxWindows}` +
    (erasedLength ? '（返回声明缺长度参数）' : '');

  const artifact = {
    format: 'dcl-artifact/1',
    id: artifactId,
    target: targetName,
    sourceDigest: sha256(source),
    effectiveSignature,
    erased,
    conditions: reportCalls.flatMap(c => c.conditions),
    calls: artifactCalls,
  };

  const report = {
    target: targetName,
    artifactId,
    sourceDigest: artifact.sourceDigest,
    effectiveSignature,
    erased,
    guaranteedForAll: reportCalls.every(c => c.holds === HOLDS.FORALL),
    calls: reportCalls,
    unguaranteed,
  };
  return { artifact, report };
}

// 整数表达式的静态区间：字面量、本调用长度参数（全域）、或前次调用的实际界。
function staticInterval(expr, call, callStmts, contracts, param) {
  switch (expr.kind) {
    case 'int':
      return [expr.value, expr.value];
    case 'ident':
      if (expr.name === param.name) return [param.sort.lo, param.sort.hi];
      throw new CompileError(`call ${call.name} 的整数实参 ${expr.name} 未绑定（应为 ${param.name}、字面量或前次调用的界）`);
    case 'field': {
      const referred = referredCall(expr.of, call, callStmts);
      const referredContract = contracts.get(referred.fn);
      const referredLength =
        referredContract.params.find(p => p.sort.kind === 'int' && referredContract.returns.args.includes(p.name)) ??
        referredContract.params.find(p => p.sort.kind === 'int');
      if (expr.field === 'lo') return [0, 0];
      if (expr.field === 'hi' || expr.field === 'len') {
        markDependency(call, expr.of);
        return [referredLength.sort.lo, referredLength.sort.hi];
      }
      const referredParam = referredContract.params.find(p => p.name === expr.field);
      if (referredParam && referredParam.sort.kind === 'int') {
        markDependency(call, expr.of);
        return [referredParam.sort.lo, referredParam.sort.hi];
      }
      throw new CompileError(`call ${call.name} 引用了 ${expr.of} 的未知整数界 ${expr.field}`);
    }
    default:
      throw new CompileError(`call ${call.name} 的实参无法静态求界`);
  }
}

function instanceVariable(expr, call, callStmts) {
  if (expr.kind === 'ident') return expr.name;
  if (expr.kind === 'field' && expr.field === 'part') {
    referredCall(expr.of, call, callStmts);
    markDependency(call, expr.of);
    return `${expr.of}.part`;
  }
  throw new CompileError(`call ${call.name} 的实例实参 ${exprText(expr)} 无效`);
}

function referredCall(name, call, callStmts) {
  const referred = callStmts.find(c => c.name === name);
  if (!referred) throw new CompileError(`call ${call.name} 引用了不存在的调用 ${name}`);
  const referredIndex = callStmts.indexOf(referred);
  const selfIndex = callStmts.findIndex(c => c.name === call.name);
  if (referredIndex >= selfIndex) throw new CompileError(`call ${call.name} 只能引用先于自己的调用（${name}）`);
  return referred;
}

function markDependency(call, name) {
  if (!call.dependsOn.includes(name)) call.dependsOn.push(name);
}

// 把 require 原子解析到某个调用的作用域；无法解析返回 null。
function resolveAtomInScope(atom, call, compiledCalls) {
  const text = `${atom.name}(${atom.args.map(exprText).join(', ')})`;
  if (atom.name === 'complete') {
    if (atom.args.length !== 1) throw new CompileError(`complete 只接受一个参数：${text}`);
    const resolved = resolveIntExpr(atom.args[0], call, compiledCalls);
    if (!resolved) return null;
    return { kind: 'complete', text, expr: atom.args[0] };
  }
  // same(...)
  const variables = [];
  const involved = new Set([call.name]);
  for (const expr of atom.args) {
    const resolved = resolveInstanceExpr(expr, call, compiledCalls);
    if (!resolved) return null;
    variables.push(resolved.variable);
    for (const c of resolved.calls) involved.add(c);
  }
  if (atom.args.length === 1) return { kind: 'same', text, variables };
  return { kind: 'same-eq', text, variables, calls: [...involved] };
}

function resolveIntExpr(expr, call, compiledCalls) {
  if (expr.kind === 'int') return { interval: [expr.value, expr.value] };
  if (expr.kind === 'ident') {
    const arg = call.args.find(a => a.role === 'int' && a.param === expr.name);
    if (arg) return { interval: arg.interval };
    return null;
  }
  if (expr.kind === 'field') {
    const referred = compiledCalls.find(c => c.name === expr.of);
    if (!referred) return null;
    if (expr.field === 'lo') return { interval: [0, 0] };
    if (expr.field === 'hi' || expr.field === 'len') {
      const arg = referred.args.find(a => a.param === referred.lengthParam);
      return { interval: arg.interval };
    }
    const arg = referred.args.find(a => a.role === 'int' && a.param === expr.field);
    return arg ? { interval: arg.interval } : null;
  }
  return null;
}

function resolveInstanceExpr(expr, call, compiledCalls) {
  if (expr.kind === 'ident') {
    const arg = call.args.find(a => a.role === 'instance' && a.variable === expr.name);
    return arg ? { variable: arg.variable, calls: [call.name] } : null;
  }
  if (expr.kind === 'field' && expr.field === 'part') {
    const referred = compiledCalls.find(c => c.name === expr.of);
    return referred ? { variable: `${expr.of}.part`, calls: [call.name, referred.name] } : null;
  }
  return null;
}

// 生成可独立执行的产物模块（参数化派发，无外部依赖）。
export function emitArtifactModule(artifact) {
  const json = JSON.stringify(artifact, null, 2);
  return `// 由 dclc 生成的可执行适配产物：${artifact.id}
// 适配后真正用的签名：${artifact.effectiveSignature}
export const artifact = ${json};

// 参数化派发：给定请求长度 n，给出窗口划分与可行性。
export function planWindows(n, callName) {
  const call = artifact.calls.find(c => c.name === (callName ?? artifact.calls[0].name));
  if (!call) throw new Error('未知调用 ' + callName);
  const [lo, hi] = call.domain;
  if (!Number.isInteger(n) || n < lo || n > hi) {
    throw new Error('长度 ' + n + ' 越出闭合域 ' + lo + '..' + hi);
  }
  const { maxCount, maxWindows } = call.plan;
  const count = Math.ceil(n / maxCount);
  const windows = [];
  for (let i = 0; i < count; i++) windows.push([i * maxCount, Math.min(n, (i + 1) * maxCount)]);
  return { n, windows, count, feasible: count <= maxWindows, needsWitness: count > 1 };
}

// 调用端可用条件：哪些输入范围只能由现场见证支持。
export function usableConditions() {
  return artifact.conditions;
}

if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href) {
  const n = Number(process.argv[2]);
  console.log(JSON.stringify(Number.isInteger(n) ? planWindows(n, process.argv[3]) : usableConditions(), null, 2));
}
`;
}
