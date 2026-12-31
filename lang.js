// ---------- Lexer ----------
function lex(src) {
  const re = /([ \t\r]+|#[^\n]*)|(\n)|("(?:\\.|[^"\\\n])*"|`[^`]*`)|(\d+(?:\.\d+)?)|([A-Za-z_]\w*)|(==|!=|<=|>=|\*\*|\+=|-=|\*=|\/=|[-+*/%<>=()[\]{},:.])/y;
  const out = [];
  let line = 1;
  while (re.lastIndex < src.length) {
    const m = re.exec(src);
    if (!m) throw new Error(`Line ${line}: unreadable character`);
    if (m[1]) continue;
    const type = m[2] ? "nl" : m[3] ? (m[3][0] === "`" ? "tpl" : "str") : m[4] ? "num" : m[5] ? "name" : "sym";
    const v = m[3] ? m[3].slice(1, -1).replace(/\\(.)/g, (_, c) => (c === "n" ? "\n" : c))
      : m[4] ? Number(m[4]) : m[0];
    out.push({ type, v, line });
    line += m[0].split("\n").length - 1;
  }
  out.push({ type: "end", v: "end of file", line });
  return out;
}

// ---------- Suggestions ----------
const WORDS = ["show", "ask", "open", "wait", "serve", "page", "import", "write", "return", "break", "continue", "repeat", "while", "for", "if", "try", "func", "const", "throw", "asset", "command", "start_bot"];
function distance(a, b) {
  let row = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
function suggest(word, list) {
  const best = list.map((w) => [distance(word, w), w]).sort((a, b) => a[0] - b[0])[0];
  return best && best[0] <= 2 && word.length > 2 ? `. Did you mean "${best[1]}"?` : "";
}

// ---------- Parser (builds the tree) ----------
const LEVEL = { or: 1, and: 2, "==": 3, "!=": 3, "<": 4, ">": 4, "<=": 4, ">=": 4, "+": 5, "-": 5, "*": 6, "/": 6, "%": 6, "**": 7 };

function parse(src) {
  const t = lex(src);
  let p = 0;
  const is = (v) => t[p].type !== "str" && t[p].v === v;
  const fail = (msg) => { throw new Error(`Line ${t[p].line}: ${msg}`); };
  const eat = (v) => is(v) && ++p;
  const need = (v) => eat(v) || fail(`expected "${v}"`);
  const skip = () => { while (eat("\n")); };
  const name = () => (t[p].type === "name" ? t[p++].v : fail("expected a name"));

  function list(close, item) {
    const items = [];
    skip();
    while (!eat(close)) {
      items.push(item());
      skip();
      if (!eat(",")) { need(close); break; }
      skip();
    }
    return items;
  }
  function atom() {
    const k = t[p];
    if (k.type === "tpl") {
      p++;
      const parts = k.v.split(/\{([^{}\n]+)\}/).map((x, i) => (i % 2 ? parse("show " + x)[0].a : { op: "lit", v: x }));
      return { op: "template", parts };
    }
    if (eat("func")) return { op: "lambda", ...signature() };
    if (eat("new")) { const n = name(); need("("); return { op: "new", name: n, args: list(")", expr) }; }
    if (k.type === "num" || k.type === "str") { p++; return { op: "lit", v: k.v }; }
    if (eat("true")) return { op: "lit", v: true };
    if (eat("null")) return { op: "lit", v: null };
    if (eat("false")) return { op: "lit", v: false };
    if (eat("-")) return { op: "neg", a: postfix() };
    if (eat("not")) return { op: "not", a: expr(3) };
    if (eat("random")) return { op: "random", a: postfix() };
    if (eat("(")) { skip(); const e = expr(); skip(); need(")"); return e; }
    if (eat("[")) return { op: "list", items: list("]", expr) };
    if (eat("{")) return { op: "dict", items: list("}", () => { const key = expr(); need(":"); return [key, expr()]; }) };
    const id = name();
    if (eat("(")) return { op: "call", name: id, args: list(")", expr), line: k.line };
    return { op: "var", name: id };
  }
  function postfix() {
    let e = atom();
    for (;;) {
      if (eat("[")) { e = { op: "index", a: e, i: expr() }; need("]"); }
      else if (eat(".")) {
        const n = name();
        e = eat("(") ? { op: "method", a: e, name: n, args: list(")", expr) } : { op: "index", a: e, i: { op: "lit", v: n } };
      } else break;
    }
    return e;
  }
  function expr(min = 1) {
    let a = postfix();
    while (t[p].type !== "str" && Object.hasOwn(LEVEL, t[p].v) && LEVEL[t[p].v] >= min) {
      const o = t[p++].v;
      a = { op: "bin", o, a, b: expr(LEVEL[o] + (o === "**" ? 0 : 1)) };
    }
    return a;
  }
  function block() {
    need("{");
    const body = [];
    skip();
    while (!eat("}")) {
      if (t[p].type === "end") fail('missing "}"');
      body.push(statement());
      skip();
    }
    return body;
  }
  function signature() {
    need("(");
    const params = list(")", () => ({ name: name(), def: eat("=") ? expr() : null }));
    return { params, body: block() };
  }
  function statement() {
    const line = t[p].line;
    const s = (op, rest) => ({ op, line, ...rest });
    if (eat("throw")) return s("throw", { a: expr() });
    if (eat("const")) { const n = name(); need("="); return s("const", { name: n, a: expr() }); }
    if (eat("show")) return s("show", { a: expr() });
    if (eat("open")) return s("open", { a: expr() });
    if (eat("wait")) return s("wait", { a: expr() });
    if (eat("serve")) return s("serve", { a: expr() });
    if (eat("import")) return s("import", { a: expr() });
    if (eat("page")) return s("page", { a: expr(), b: expr() });
    if (eat("asset")) return s("asset", { a: expr(), b: expr() });
    if (eat("command")) return s("command", { a: expr(), b: expr(), c: expr() });
    if (eat("start_bot")) return s("start_bot");
    if (eat("write")) return s("write", { a: expr(), b: expr() });
    if (eat("ask")) return s("ask", { name: name(), a: expr() });
    if (eat("return")) return s("return", { a: is("\n") || is("}") ? null : expr() });
    if (eat("break")) return s("break");
    if (eat("continue")) return s("continue");
    if (eat("repeat")) return s("repeat", { a: expr(), body: block() });
    if (eat("while")) return s("while", { a: expr(), body: block() });
    if (eat("for")) { eat("each"); const n = name(); need("in"); return s("for", { name: n, a: expr(), body: block() }); }
    if (eat("if")) {
      const node = s("if", { a: expr(), body: block(), other: [] });
      if (eat("else")) node.other = is("if") ? [statement()] : block();
      return node;
    }
    if (eat("try")) { const body = block(); need("catch"); return s("try", { body, name: name(), other: block() }); }
    if (eat("func")) { const n = name(); return s("func", { name: n, ...signature() }); }
    if (eat("class")) {
      const n = name();
      const body = block();
      if (body.some((x) => x.op !== "func")) fail("a class can only contain functions");
      return s("class", { name: n, methods: new Map(body.map((x) => [x.name, x])) });
    }
    if (eat("switch")) {
      const node = s("switch", { a: expr(), cases: [], other: [] });
      need("{"); skip();
      while (!eat("}")) {
        if (eat("default")) node.other = block();
        else { if (!eat("case")) fail('expected "case"'); node.cases.push([expr(), block()]); }
        skip();
      }
      return node;
    }
    const target = expr();
    for (const o of ["=", "+=", "-=", "*=", "/="]) {
      if (eat(o)) {
        if (target.op !== "var" && target.op !== "index") fail("cannot assign to this");
        return s("set", { o, target, a: expr() });
      }
    }
    if (target.op !== "call" && target.op !== "method") fail("unknown command" + (target.op === "var" ? suggest(target.name, WORDS) : ""));
    return s("expr", { a: target });
  }

  const program = [];
  skip();
  while (t[p].type !== "end") {
    program.push(statement());
    if (!is("\n") && t[p].type !== "end") fail("one command per line");
    skip();
  }
  return program;
}

module.exports = { lex, parse, suggest };
