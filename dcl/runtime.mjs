// 执行核验运行时：按编译产物核对现场记录，组装仍待证的返回。
//
// 目标记录出现矛盾时区分为三类：
//   WrongObject    错误对象：记录引用的试件与请求不符；
//   ExceedsPromise 超出承诺：区间畸形、单段超设备上限、段数超适配承诺、未派发的请求等；
//   StaleBatch     旧批迟到：记录标记 late，或读入产物/请求指向的产物与当前不符。
// 被隔离的记录只影响所属请求，不吞掉其他独立结果；
// 未证实的组合（覆盖不全或同一性未见证）不会进入业务视图。

export const ErrorKind = Object.freeze({
  WrongObject: 'WrongObject',
  ExceedsPromise: 'ExceedsPromise',
  StaleBatch: 'StaleBatch',
});

export const ERROR_LABELS = Object.freeze({
  WrongObject: '错误对象',
  ExceedsPromise: '超出承诺',
  StaleBatch: '旧批迟到',
});

export const STATUS_LABELS = Object.freeze({
  delivered: '已交付',
  unproven: '未证实（暂扣）',
  blocked: '依赖阻塞',
  rejected: '越约拒绝',
});

export class RuntimeContractError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RuntimeContractError';
  }
}

export function createRunner(artifact) {
  if (!artifact || artifact.format !== 'dcl-artifact/1') {
    throw new RuntimeContractError('产物格式不符（需要 dcl-artifact/1）');
  }

  function run({ requests, events }) {
    const quarantine = [];
    const notes = new Map(); // requestId -> string[]
    const accepted = new Map(); // requestId -> [{lo,hi,part,eventIndex}]
    const addNote = (id, text) => {
      if (!notes.has(id)) notes.set(id, []);
      notes.get(id).push(text);
    };

    // ---- 调用解析：请求 → 产物中的调用 ----
    const callOf = new Map(); // requestId -> call
    function callFor(request) {
      if (callOf.has(request.id)) return callOf.get(request.id);
      let call;
      if (request.call) {
        call = artifact.calls.find(c => c.name === request.call);
        if (!call) throw new RuntimeContractError(`请求 ${request.id} 指向未知调用 ${request.call}`);
      } else if (artifact.calls.length === 1) {
        call = artifact.calls[0];
      } else {
        throw new RuntimeContractError(`请求 ${request.id} 未指明调用，且产物含多个调用`);
      }
      callOf.set(request.id, call);
      return call;
    }

    const resultsByCall = new Map(); // callName -> result（依赖引用用）

    // 请求长度：显式 n，或由前次调用的实际界派生
    function requestLength(request, call, results) {
      const lengthArg = call.args.find(a => a.param === call.lengthParam);
      const expr = lengthArg.expr;
      if (expr.kind === 'ident' && expr.name === call.lengthParam) {
        return Number.isInteger(request.n) ? request.n : null;
      }
      if (expr.kind === 'int') return expr.value;
      if (expr.kind === 'field') {
        if (!results) return null; // 第一遍时尚未组装，跳过派生长度检查
        const referred = results.get(expr.of);
        if (!referred || referred.status !== 'delivered') return null;
        if (expr.field === 'len' || expr.field === 'hi') return referred.length;
        if (expr.field === 'lo') return 0;
        return referred.length;
      }
      return null;
    }

    // ---- 第一遍：逐条核对现场记录，隔离矛盾记录 ----
    const requestById = new Map(requests.map(r => [r.id, r]));
    for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
      const record = events[eventIndex];
      try {
        classifyRecord(record, eventIndex);
      } catch (error) {
        quarantine.push({
          eventIndex,
          record,
          kinds: [ErrorKind.ExceedsPromise],
          reasons: [`记录无法处理：${error.message}`],
        });
      }
    }

    function reject(eventIndex, record, kinds, reasons, requestId) {
      quarantine.push({ eventIndex, record, kinds, reasons, request: requestId });
    }

    function classifyRecord(record, eventIndex) {
      if (!record || typeof record !== 'object') throw new Error('记录不是对象');
      switch (record.kind) {
        case 'loaded': {
          // loaded 只表读入产物；与当前产物不符即旧批
          if (record.artifact !== artifact.id) {
            reject(eventIndex, record, [ErrorKind.StaleBatch], [
              `读入产物 ${record.artifact ?? '∅'} 与当前产物 ${artifact.id} 不符`,
            ]);
          }
          return;
        }
        case 'segment': {
          const request = requestById.get(record.request);
          if (!request) {
            reject(eventIndex, record, [ErrorKind.ExceedsPromise], [`未派发的请求 ${record.request ?? '∅'}`]);
            return;
          }
          const call = callFor(request);
          const n = requestLength(request, call, null);
          const { maxCount, maxWindows } = call.plan;
          const kinds = [];
          const reasons = [];
          if (record.late === true) {
            kinds.push(ErrorKind.StaleBatch);
            reasons.push('记录标记 late，属旧批迟到');
          }
          if (record.part !== request.part) {
            kinds.push(ErrorKind.WrongObject);
            reasons.push(`试件 ${record.part ?? '∅'} 与请求的 ${request.part} 不符`);
          }
          const span = record.span;
          if (!Array.isArray(span) || span.length !== 2 || !span.every(Number.isInteger)) {
            kinds.push(ErrorKind.ExceedsPromise);
            reasons.push('区间畸形（应为 [lo, hi) 整数对）');
          } else {
            const [lo, hi] = span;
            if (lo < 0 || hi <= lo) {
              kinds.push(ErrorKind.ExceedsPromise);
              reasons.push(`区间 [${lo}, ${hi}) 畸形`);
            } else {
              if (hi - lo > maxCount) {
                kinds.push(ErrorKind.ExceedsPromise);
                reasons.push(`单段 ${hi - lo} 项超出设备承诺 ${maxCount} 项`);
              }
              if (n !== null && lo >= n) {
                kinds.push(ErrorKind.ExceedsPromise);
                reasons.push(`区间 [${lo}, ${hi}) 落在请求长度 ${n} 之外`);
              }
            }
          }
          if (kinds.length === 0) {
            const list = accepted.get(request.id) ?? [];
            const [lo, hi] = span;
            const duplicate = list.some(s => s.lo === lo && s.hi === hi && s.part === record.part);
            if (duplicate) {
              addNote(request.id, `重复到达的段 [${lo}, ${hi}) 已忽略`);
              return;
            }
            const distinct = new Set(list.map(s => `${s.lo},${s.hi}`));
            if (!distinct.has(`${lo},${hi}`) && distinct.size >= maxWindows) {
              reject(eventIndex, record, [ErrorKind.ExceedsPromise], [
                `段数超出适配承诺（≤${maxWindows} 段）`,
              ], request.id);
              return;
            }
            list.push({ lo, hi, part: record.part, eventIndex });
            accepted.set(request.id, list);
            return;
          }
          reject(eventIndex, record, [...new Set(kinds)], reasons, request.id);
          return;
        }
        default:
          reject(eventIndex, record, [ErrorKind.ExceedsPromise], [`未知记录种类 ${record.kind ?? '∅'}`]);
      }
    }

    // ---- 第二遍：按调用次序组装，逐请求独立判定 ----
    // 按产物中的调用顺序处理请求，保证依赖先行
    const callIndex = new Map(artifact.calls.map((c, i) => [c.name, i]));
    const safeIndex = request => {
      try {
        return callIndex.get(callFor(request).name) ?? -1;
      } catch {
        return -1; // 无法解析调用的请求排在前面，由 assemble 记为 rejected
      }
    };
    const orderedRequests = [...requests].sort((a, b) => safeIndex(a) - safeIndex(b));

    const results = [];
    for (const request of orderedRequests) {
      const result = assemble(request);
      results.push(result);
      // 依赖引用随组装随登记：后续调用可引用前次返回的实际界
      if (result.call && !resultsByCall.has(result.call)) resultsByCall.set(result.call, result);
    }

    function assemble(request) {
      const base = { requestId: request.id, artifactId: artifact.id };
      let call;
      try {
        call = callFor(request);
      } catch (error) {
        return { ...base, status: 'rejected', reasons: [error.message], provenance: {} };
      }
      base.call = call.name;

      if (request.artifact !== undefined && request.artifact !== artifact.id) {
        return {
          ...base,
          status: 'rejected',
          kinds: [ErrorKind.StaleBatch],
          reasons: [`请求指向产物 ${request.artifact}，与当前产物 ${artifact.id} 不符（旧批）`],
          provenance: {},
        };
      }

      // 依赖：前次调用必须已交付，才能引用其实际界
      for (const dep of call.dependsOn) {
        const referred = resultsByCall.get(dep);
        if (!referred) {
          return { ...base, status: 'blocked', missing: [{ dependency: dep }], reasons: [`依赖的调用 ${dep} 没有请求`], provenance: {} };
        }
        if (referred.status !== 'delivered') {
          return {
            ...base,
            status: 'blocked',
            missing: [{ dependency: dep, dependencyStatus: referred.status }],
            reasons: [`依赖的调用 ${dep} 未交付（${STATUS_LABELS[referred.status]}）`],
            provenance: {},
          };
        }
      }

      // 跨调用同一性：核对所涉请求绑定的试件实例是否一致
      for (const req of call.requirements) {
        if (req.kind !== 'same-eq') continue;
        const parts = req.calls.map(name => {
          const found = [...requestById.values()].find(r => {
            try {
              return callFor(r).name === name;
            } catch {
              return false;
            }
          });
          return { name, part: found?.part };
        });
        if (parts.some(p => p.part === undefined)) {
          return { ...base, status: 'unproven', reasons: [`${req.text} 无法核对：缺少相关调用的请求`], provenance: {} };
        }
        if (new Set(parts.map(p => p.part)).size > 1) {
          return {
            ...base,
            status: 'rejected',
            reasons: [`${req.text} 被违反：${parts.map(p => `${p.name}→${p.part}`).join('，')}`],
            provenance: {},
          };
        }
      }

      const n = requestLength(request, call, resultsByCall);
      const [dLo, dHi] = call.domain;
      if (n === null) {
        return { ...base, status: 'rejected', reasons: ['缺少请求长度 n'], provenance: {} };
      }      if (!Number.isInteger(n) || n < dLo || n > dHi) {
        const condition = call.derivedArgs.find(d => d.condition)?.condition;
        return {
          ...base,
          status: 'rejected',
          reasons: [`长度 ${n} 越出闭合域 ${dLo}..${dHi}` + (condition ? `（可用条件：${condition}）` : '')],
          provenance: {},
        };
      }
      // 派生实参的运行时检查：越出契约声明界即拒绝派发
      for (const derived of call.derivedArgs) {
        if (!derived.condition) continue;
        if (n < derived.domain[0] || n > derived.domain[1]) {
          return {
            ...base,
            status: 'rejected',
            reasons: [`运行时检查失败：${derived.condition}，实际 ${n}`],
            provenance: {},
          };
        }
      }

      const { maxCount, maxWindows, erasedLength } = call.plan;
      const windowsNeeded = Math.ceil(n / maxCount);
      if (windowsNeeded > maxWindows) {
        return {
          ...base,
          status: 'rejected',
          reasons: [`长度 ${n} 需要 ${windowsNeeded} 段，超出适配承诺 ${maxWindows} 段`],
          provenance: {},
        };
      }

      const segments = (accepted.get(request.id) ?? []).slice().sort((a, b) => a.lo - b.lo || a.hi - b.hi);
      // 半开区间并集，裁剪到 [0, n)
      const union = [];
      for (const seg of segments) {
        const lo = Math.max(0, seg.lo);
        const hi = Math.min(n, seg.hi);
        if (hi <= lo) continue;
        const last = union[union.length - 1];
        if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
        else union.push([lo, hi]);
      }
      const gaps = [];
      let cursor = 0;
      for (const [lo, hi] of union) {
        if (lo > cursor) gaps.push([cursor, lo]);
        cursor = hi;
      }
      if (cursor < n) gaps.push([cursor, n]);
      const complete = gaps.length === 0;

      const wider = segments.filter(s => s.hi > n);
      for (const s of wider) addNote(request.id, `段 [${s.lo}, ${s.hi}) 宽于请求，已裁剪到 [0, ${n})`);

      // 溯源：每条约束分别记录静态面与现场见证
      const witnesses = segments.map(s => s.eventIndex);
      const provenance = {};
      for (const req of call.requirements) {
        if (req.kind === 'complete') {
          const staticFacet = req.staticFacet && !erasedLength;
          provenance[req.text] = {
            basis: staticFacet ? 'static+witness' : 'witness',
            static: staticFacet,
            witnesses,
            detail: erasedLength ? '返回声明缺长度参数，覆盖只能由现场见证支持' : '窗口算术静态可行，实际覆盖由现场段见证',
          };
        } else if (req.kind === 'same') {
          const single = segments.length <= 1;
          provenance[req.text] = {
            basis: single ? 'static' : 'witness',
            static: single,
            witnesses: single ? [] : witnesses,
            detail: single ? '单段返回，无需跨段同一性' : `多段拼合，同一性由 ${witnesses.length} 条现场段见证（试件 ${request.part}）`,
          };
        } else if (req.kind === 'same-eq') {
          const identical = req.variables.every(v => v === req.variables[0]);
          provenance[req.text] = {
            basis: identical ? 'static' : 'witness',
            static: identical,
            witnesses: [],
            detail: identical ? '同一实例变量绑定，运行时核对一致' : '跨调用实例相等，运行时核对一致',
          };
        }
      }

      const requestNotes = notes.get(request.id) ?? [];
      if (!complete) {
        const withheld = quarantine.filter(q => q.request === request.id).length;
        return {
          ...base,
          status: 'unproven',
          n,
          missing: gaps.map(gap => ({ gap })),
          reasons: [
            `覆盖缺口 ${gaps.map(([a, b]) => `[${a}, ${b})`).join(' ')}`,
            ...(withheld ? [`另有 ${withheld} 条矛盾记录被隔离`] : []),
          ],
          provenance,
          notes: requestNotes,
        };
      }
      return {
        ...base,
        status: 'delivered',
        part: request.part,
        length: n,
        coverage: union,
        segments: witnesses,
        provenance,
        notes: requestNotes,
      };
    }

    // 业务视图只含已交付结果；未证实/阻塞/拒绝一律不进入
    const business = results
      .filter(r => r.status === 'delivered')
      .map(r => ({ requestId: r.requestId, call: r.call, part: r.part, length: r.length, coverage: r.coverage }));

    const byKind = {};
    for (const q of quarantine) {
      for (const kind of q.kinds) byKind[kind] = (byKind[kind] ?? 0) + 1;
    }
    const byStatus = {};
    for (const r of results) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;

    return {
      artifactId: artifact.id,
      effectiveSignature: artifact.effectiveSignature,
      results,
      quarantine,
      business,
      summary: { byStatus, quarantined: quarantine.length, byKind },
    };
  }

  return { artifact, run };
}
