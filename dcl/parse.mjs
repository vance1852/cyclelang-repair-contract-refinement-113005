// 依赖契约语言（DCL）解析器。
//
// 语句形式：
//   contract scan(n: 2..8, p: Part) -> Data<n,p>;
//   target legacy scan(m: 1..4, p: Part) -> Segment<m,p>;
//   adapter legacy accepts paired windows;
//   call join(scan(n,part));
//   require complete(n) and same(part);
//
// 参数用有界整数（lo..hi，闭区间）或实例类型（如 Part）限定；
// 返回类型由参数实例化（Data<n,p>），缺省参数即"声明被擦除"。
// 表达式可引用前一次调用的实际界：first.len / first.lo / first.hi /
// first.part / first.<参数名>。

export class ParseError extends Error {
  constructor(message, pos, source) {
    const { line, column } = locate(source, pos);
    super(`解析失败 ${line}:${column}：${message}`);
    this.name = 'ParseError';
  }
}

function locate(source, pos) {
  let line = 1;
  let column = 1;
  for (let i = 0; i < pos && i < source.length; i++) {
    if (source[i] === '\n') {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}

export function tokenize(source) {
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[A-Za-z0-9_]/.test(source[j])) j++;
      tokens.push({ type: 'ident', value: source.slice(i, j), pos: i });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[0-9]/.test(source[j])) j++;
      tokens.push({ type: 'int', value: Number(source.slice(i, j)), pos: i });
      i = j;
      continue;
    }
    if (ch === '-' && source[i + 1] === '>') {
      tokens.push({ type: 'punct', value: '->', pos: i });
      i += 2;
      continue;
    }
    if (ch === '.' && source[i + 1] === '.') {
      tokens.push({ type: 'punct', value: '..', pos: i });
      i += 2;
      continue;
    }
    if ('(),;:<>.'.includes(ch)) {
      tokens.push({ type: 'punct', value: ch, pos: i });
      i++;
      continue;
    }
    throw new ParseError(`无法识别的字符 ${JSON.stringify(ch)}`, i, source);
  }
  tokens.push({ type: 'eof', value: null, pos: source.length });
  return tokens;
}

class Parser {
  constructor(source) {
    this.source = source;
    this.tokens = tokenize(source);
    this.index = 0;
  }

  peek() {
    return this.tokens[this.index];
  }

  next() {
    return this.tokens[this.index++];
  }

  atPunct(value) {
    const t = this.peek();
    return t.type === 'punct' && t.value === value;
  }

  atIdent(value) {
    const t = this.peek();
    return t.type === 'ident' && (value === undefined || t.value === value);
  }

  expectPunct(value) {
    const t = this.next();
    if (t.type !== 'punct' || t.value !== value) {
      throw new ParseError(`期望 ${value}，得到 ${t.value ?? '文件结束'}`, t.pos, this.source);
    }
  }

  expectIdent(label = '标识符') {
    const t = this.next();
    if (t.type !== 'ident') {
      throw new ParseError(`期望${label}，得到 ${t.value ?? '文件结束'}`, t.pos, this.source);
    }
    return t.value;
  }

  expectInt() {
    const t = this.next();
    if (t.type !== 'int') {
      throw new ParseError(`期望整数，得到 ${t.value ?? '文件结束'}`, t.pos, this.source);
    }
    return t.value;
  }

  // expr := int | ident | ident '.' ident
  parseExpr() {
    const t = this.next();
    if (t.type === 'int') return { kind: 'int', value: t.value };
    if (t.type !== 'ident') {
      throw new ParseError(`期望表达式，得到 ${t.value ?? '文件结束'}`, t.pos, this.source);
    }
    if (this.atPunct('.')) {
      this.next();
      const field = this.expectIdent('字段名');
      return { kind: 'field', of: t.value, field };
    }
    return { kind: 'ident', name: t.value };
  }

  parseExprList() {
    const exprs = [this.parseExpr()];
    while (this.atPunct(',')) {
      this.next();
      exprs.push(this.parseExpr());
    }
    return exprs;
  }

  // param := ident ':' (int '..' int | ident)
  parseParams() {
    const params = [];
    if (this.atPunct(')')) return params;
    for (;;) {
      const name = this.expectIdent('参数名');
      this.expectPunct(':');
      if (this.peek().type === 'int') {
        const lo = this.expectInt();
        this.expectPunct('..');
        const hi = this.expectInt();
        if (lo > hi) throw new ParseError(`界 ${lo}..${hi} 为空`, this.peek().pos, this.source);
        params.push({ name, sort: { kind: 'int', lo, hi } });
      } else {
        params.push({ name, sort: { kind: 'instance', type: this.expectIdent('实例类型') } });
      }
      if (!this.atPunct(',')) break;
      this.next();
    }
    return params;
  }

  // typeRef := ident ['<' ident (',' ident)* '>']
  parseTypeRef() {
    const type = this.expectIdent('返回类型');
    const args = [];
    if (this.atPunct('<')) {
      this.next();
      args.push(this.expectIdent('类型参数'));
      while (this.atPunct(',')) {
        this.next();
        args.push(this.expectIdent('类型参数'));
      }
      this.expectPunct('>');
    }
    return { type, args };
  }

  parseStatement() {
    const t = this.peek();
    if (t.type !== 'ident') {
      throw new ParseError(`期望语句，得到 ${t.value ?? '文件结束'}`, t.pos, this.source);
    }
    switch (t.value) {
      case 'contract': {
        this.next();
        const name = this.expectIdent('契约名');
        this.expectPunct('(');
        const params = this.parseParams();
        this.expectPunct(')');
        this.expectPunct('->');
        const returns = this.parseTypeRef();
        this.expectPunct(';');
        return { kind: 'contract', name, params, returns };
      }
      case 'target': {
        this.next();
        const target = this.expectIdent('目标设备名');
        const name = this.expectIdent('操作名');
        this.expectPunct('(');
        const params = this.parseParams();
        this.expectPunct(')');
        this.expectPunct('->');
        const returns = this.parseTypeRef();
        this.expectPunct(';');
        return { kind: 'target', target, name, params, returns };
      }
      case 'adapter': {
        this.next();
        const target = this.expectIdent('目标设备名');
        const accepts = this.expectIdent('accepts');
        if (accepts !== 'accepts') {
          throw new ParseError(`期望 accepts，得到 ${accepts}`, t.pos, this.source);
        }
        const words = [];
        while (this.atIdent()) words.push(this.next().value);
        if (words.length === 0) {
          throw new ParseError('adapter 需要能力描述', this.peek().pos, this.source);
        }
        this.expectPunct(';');
        return { kind: 'adapter', target, capability: words.join(' ') };
      }
      case 'call': {
        this.next();
        const name = this.expectIdent('调用名');
        this.expectPunct('(');
        const fn = this.expectIdent('契约名');
        this.expectPunct('(');
        const args = this.atPunct(')') ? [] : this.parseExprList();
        this.expectPunct(')');
        this.expectPunct(')');
        this.expectPunct(';');
        return { kind: 'call', name, fn, args };
      }
      case 'require': {
        this.next();
        const atoms = [];
        for (;;) {
          const name = this.expectIdent('约束名');
          this.expectPunct('(');
          const args = this.parseExprList();
          this.expectPunct(')');
          atoms.push({ name, args });
          if (!this.atIdent('and')) break;
          this.next();
        }
        this.expectPunct(';');
        return { kind: 'require', atoms };
      }
      default:
        throw new ParseError(`未知语句 ${t.value}`, t.pos, this.source);
    }
  }

  parseProgram() {
    const statements = [];
    while (this.peek().type !== 'eof') statements.push(this.parseStatement());
    return { statements };
  }
}

export function parse(source) {
  return new Parser(source).parseProgram();
}

export function exprText(expr) {
  switch (expr.kind) {
    case 'int':
      return String(expr.value);
    case 'ident':
      return expr.name;
    case 'field':
      return `${expr.of}.${expr.field}`;
    default:
      return '?';
  }
}
