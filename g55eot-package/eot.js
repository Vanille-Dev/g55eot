#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const dns = require("dns").promises;
const net = require("net");
const { execFile } = require("child_process");

const VERSION = "1.3.0";
const arg = process.argv[2];
if (arg === "--help") { console.log("Usage: g55eot [file.eot | console | new <name> | --version | --help]"); process.exit(0); }
if (arg === "--version") { console.log("EOT " + VERSION); process.exit(0); }
if (arg === "new") {
  const name = path.basename(process.argv[3] || "main", ".eot") + ".eot";
  try { fs.writeFileSync(name, 'show "Hello from EOT"\n', { flag: "wx" }); console.log("Created " + name); }
  catch { console.log("Cannot create " + name + " (does it already exist?)"); }
  process.exit(0);
}
const file = path.resolve(arg && arg !== "console" ? arg : fs.existsSync("main.eot") ? "main.eot" : "site.eot");
const ROOT = fs.realpathSync(path.dirname(file));
const MAX_STEPS = 1e6, MAX_DEPTH = 200, MAX_SIZE = 1e5;

// ---------- Input ----------
const queue = [];
let waiting = null, closed = false;
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (l) => (waiting ? (waiting(l), (waiting = null)) : queue.push(l)));
rl.on("close", () => { closed = true; if (waiting) waiting(null); });
const read = () => queue.length ? Promise.resolve(queue.shift())
  : closed ? Promise.resolve(null) : new Promise((r) => (waiting = r));

const { lex, parse, suggest } = require("./lang");

// ---------- Security helpers ----------
function allow(what) {
  if ((process.env.EOT_DENY || "").split(",").includes(what)) throw new Error("Permission denied: " + what);
}
function safePath(name, extensions) {
  allow("files");
  const full = path.resolve(ROOT, String(name));
  const real = fs.existsSync(full) ? fs.realpathSync(full)
    : path.join(fs.realpathSync(path.dirname(full)), path.basename(full));
  if (!real.startsWith(ROOT + path.sep)) throw new Error("File outside the project folder");
  if (!extensions.includes(path.extname(real))) throw new Error("Allowed files: " + extensions.join(" "));
  if (fs.existsSync(real) && fs.statSync(real).size > MAX_SIZE) throw new Error("File too big");
  return real;
}
const blocked = new net.BlockList();
for (const [ip, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]])
  blocked.addSubnet(ip, bits);

async function safeFetch(address) {
  allow("web");
  const url = new URL(String(address));
  if (url.protocol !== "https:") throw new Error("Only https links");
  const found = await dns.lookup(url.hostname, { family: 4 });
  if (blocked.check(found.address)) throw new Error("Private address blocked");
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) });
  let size = 0;
  const parts = [];
  for await (const part of res.body) {
    if ((size += part.length) > MAX_SIZE) throw new Error("Answer too big");
    parts.push(part);
  }
  return Buffer.concat(parts).toString();
}

// ---------- Interpreter ----------
const globals = new Map(), funcs = new Map(), imported = new Set();
let started = Date.now(), steps = 0, depth = 0, server = null, inRequest = false, chain = Promise.resolve(), domain = "localhost";
const pages = new Map(), assets = new Map(), commands = new Map();
const BREAK = { kind: "break" }, CONTINUE = { kind: "continue" };

const check = (v) => {
  if ((typeof v === "string" || Array.isArray(v)) && v.length > MAX_SIZE) throw new Error("Value too big");
  return v;
};
const num = (v) => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("Expected a number");
  return v;
};
const text = (v) => v?.fn ? "[function]" : typeof v === "object"
  ? JSON.stringify(v, (_, x) => (x instanceof Map ? Object.fromEntries(x) : x)) : String(v);

const builtins = {
  len: (v) => (v instanceof Map ? v.size : v.length),
  upper: (s) => text(s).toUpperCase(),
  lower: (s) => text(s).toLowerCase(),
  split: (s, sep) => text(s).split(text(sep)),
  join: (l, sep) => l.map(text).join(text(sep)),
  round: (n) => Math.round(num(n)),
  sqrt: (n) => num(Math.sqrt(num(n))),
  min: (...n) => Math.min(...n.map(num)),
  max: (...n) => Math.max(...n.map(num)),
  push: (l, v) => { l.push(v); return check(l); },
  keys: (d) => [...d.keys()],
  read: (f) => fs.readFileSync(safePath(f, [".txt", ".json"]), "utf8"),
  fetch: safeFetch,
  secret: (name) => process.env["EOT_" + text(name).toUpperCase()] ?? "",
  discord: async (message) => {
    allow("discord");
    const url = process.env.DISCORD_WEBHOOK || "";
    if (!url.startsWith("https://discord.com/api/webhooks/")) throw new Error("Set the DISCORD_WEBHOOK variable first");
    const res = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: text(message).slice(0, 2000), allowed_mentions: { parse: [] } }),
    });
    return res.ok;
  },
  replace: (s, a, b) => check(text(s).replaceAll(text(a), () => text(b))),
  contains: (box, v) => (box instanceof Map ? box.has(text(v)) : box.includes(v)),
  trim: (s) => text(s).trim(),
  sort: (l) => [...l].sort((a, b) => (typeof a === "number" && typeof b === "number" ? a - b : text(a).localeCompare(text(b)))),
  reverse: (l) => [...l].reverse(),
  remove: (l, i) => l.splice(position(l, i), 1)[0],
  number: (v) => num(Number(v)),
  type: (v) => v === null ? "null" : Array.isArray(v) ? "list" : v instanceof Map ? "dictionary" : typeof v === "string" ? "text" : typeof v,
  now: () => new Date().toISOString(),
  between: (a, b) => Math.floor(Math.random() * (num(b) - num(a) + 1)) + a,
  range: (a, b) => {
    const size = num(b) - num(a) + 1;
    if (size > MAX_SIZE) throw new Error("Value too big");
    return Array.from({ length: Math.max(0, size) }, (_, i) => a + i);
  },
  to_json: (v) => text(v),
  from_json: (s) => JSON.parse(text(s), (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? new Map(Object.entries(v)) : v)),
  escape: (s) => text(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]),
  domain_name: (d) => {
    if (d !== undefined) {
      if (!/^[a-z0-9.-]+$/i.test(d)) throw new Error("Bad domain name");
      domain = d.toLowerCase();
    }
    return domain;
  },
};

function position(box, i) {
  if (box instanceof Map) return String(i);
  if ((Array.isArray(box) || typeof box === "string") && Number.isInteger(i) && i >= 0 && i < box.length) return i;
  throw new Error("Bad index: " + text(i));
}

async function value(n, scope) {
  if (++steps > MAX_STEPS) throw new Error("Program too long (infinite loop?)");
  if (steps % 1000 === 0 && process.memoryUsage().heapUsed > (Number(process.env.EOT_MEMORY_MB) || 200) * 1048576)
    throw new Error("Memory limit reached");
  const limit = Number(process.env.EOT_TIME_LIMIT);
  if (limit && Date.now() - started > limit * 1000) throw new Error("Time limit reached");
  const v = (x) => value(x, scope);
  const all = async (xs) => { const out = []; for (const x of xs) out.push(await v(x)); return out; };
  switch (n.op) {
    case "lit": return n.v;
    case "var": {
      if (scope.has(n.name)) return scope.get(n.name);
      if (globals.has(n.name)) return globals.get(n.name);
      throw new Error("Unknown variable: " + n.name + suggest(n.name, [...scope.keys(), ...globals.keys()]));
    }
    case "template": return check((await all(n.parts)).map(text).join(""));
    case "lambda": return { fn: n, closure: scope };
    case "new": {
      const methods = classes.get(n.name);
      if (!methods) throw new Error("Unknown class: " + n.name);
      const object = new Map();
      owners.set(object, methods);
      if (methods.has("init")) await invoke(methods.get("init"), await all(n.args), "init", new Map([["self", object]]));
      return object;
    }
    case "method": {
      const object = await v(n.a);
      const own = object instanceof Map ? object.get(n.name) : null;
      const method = owners.get(object)?.get(n.name);
      if (!method && !own?.fn) throw new Error("Unknown method: " + n.name);
      return method ? invoke(method, await all(n.args), n.name, new Map([["self", object]])) : callFunc(own, await all(n.args));
    }
    case "neg": return -num(await v(n.a));
    case "not": return !(await v(n.a));
    case "random": return Math.floor(Math.random() * num(await v(n.a))) + 1;
    case "list": return all(n.items);
    case "dict": {
      const d = new Map();
      for (const [k, x] of n.items) d.set(String(await v(k)), await v(x));
      return d;
    }
    case "index": {
      const box = await v(n.a), i = position(box, await v(n.i));
      if (box instanceof Map && !box.has(i)) throw new Error("Unknown key: " + i);
      return box instanceof Map ? box.get(i) : box[i];
    }
    case "bin": {
      const a = await v(n.a);
      if (n.o === "and") return Boolean(a && (await v(n.b)));
      if (n.o === "or") return Boolean(a || (await v(n.b)));
      const b = await v(n.b);
      if (n.o === "==") return a === b;
      if (n.o === "!=") return a !== b;
      if (n.o === "+") return check(typeof a === "string" || typeof b === "string" ? text(a) + text(b) : num(a) + num(b));
      if (n.o === "<") return a < b;
      if (n.o === ">") return a > b;
      if (n.o === "<=") return a <= b;
      if (n.o === ">=") return a >= b;
      num(a); num(b);
      if (n.o === "**") return num(a ** b);
      return num(n.o === "-" ? a - b : n.o === "*" ? a * b : n.o === "/" ? a / b : a % b);
    }
    case "call": {
      const args = await all(n.args);
      const key = n.name.toLowerCase() === "domain_name" ? "domain_name" : n.name;
      if (Object.hasOwn(builtins, key)) return builtins[key](...args);
      if (n.name === "map" || n.name === "filter") {
        const out = [];
        for (const item of args[0]) {
          const result = await callFunc(args[1], [item]);
          if (n.name === "map") out.push(result);
          else if (result) out.push(item);
        }
        return out;
      }
      const held = scope.get(n.name) ?? globals.get(n.name);
      return callFunc(held?.fn ? held : n.name, args);
    }
  }
}

const classes = new Map(), owners = new WeakMap();
async function invoke(f, args, name, base = []) {
  const required = f.params.filter((x) => !x.def).length;
  if (args.length < required || args.length > f.params.length) throw new Error(`Wrong number of values for ${name}`);
  if (++depth > MAX_DEPTH) throw new Error("Too many nested calls");
  try {
    const frame = new Map(base);
    for (const [i, x] of f.params.entries()) frame.set(x.name, i < args.length ? args[i] : await value(x.def, frame));
    const signal = await run(f.body, frame);
    return signal?.kind === "return" ? signal.v : "";
  } finally { depth--; }
}
function callFunc(target, args) {
  if (target?.fn) return invoke(target.fn, args, "function", target.closure);
  const f = funcs.get(target);
  if (!f) throw new Error("Unknown function: " + target + suggest(String(target), [...funcs.keys(), ...Object.keys(builtins)]));
  return invoke(f, args, target);
}

const consts = new WeakMap();
function assign(scope, name, v) {
  if (consts.get(scope)?.has(name)) throw new Error("Cannot change the constant " + name);
  scope.set(name, v);
}

async function exec(n, scope) {
  const v = (x) => value(x, scope);
  switch (n.op) {
    case "show": console.log(text(await v(n.a))); break;
    case "expr": await v(n.a); break;
    case "set": {
      let x = await v(n.a);
      if (n.o !== "=") x = await value({ op: "bin", o: n.o[0], a: n.target, b: { op: "lit", v: x } }, scope);
      if (n.target.op === "var") assign(scope, n.target.name, x);
      else {
        const box = await v(n.target.a), i = await v(n.target.i);
        if (box instanceof Map) box.set(String(i), x);
        else if (Array.isArray(box)) box[position(box, i)] = x;
        else throw new Error("Cannot change this value");
      }
      break;
    }
    case "ask": {
      if (inRequest) throw new Error("ask cannot be used inside a page");
      console.log(text(await v(n.a)));
      const answer = ((await read()) ?? "").trim();
      assign(scope, n.name, /^-?\d+(\.\d+)?$/.test(answer) ? Number(answer) : answer);
      break;
    }
    case "class": classes.set(n.name, n.methods); break;
    case "switch": {
      const x = await v(n.a);
      for (const [match, body] of n.cases) if ((await v(match)) === x) return run(body, scope);
      return run(n.other, scope);
    }
    case "const":
      assign(scope, n.name, await v(n.a));
      if (!consts.has(scope)) consts.set(scope, new Set());
      consts.get(scope).add(n.name);
      break;
    case "throw": throw new Error(text(await v(n.a)));
    case "if": return run((await v(n.a)) ? n.body : n.other, scope);
    case "repeat": case "while": case "for": {
      const items = n.op === "for" ? await v(n.a) : null;
      const times = n.op === "repeat" ? num(await v(n.a)) : items ? items.length : Infinity;
      for (let i = 0; i < times; i++) {
        if (++steps > MAX_STEPS) throw new Error("Program too long (infinite loop?)");
        if (n.op === "while" && !(await v(n.a))) break;
        if (items) assign(scope, n.name, items[i]);
        const signal = await run(n.body, scope);
        if (signal === BREAK) break;
        if (signal && signal !== CONTINUE) return signal;
      }
      break;
    }
    case "func": funcs.set(n.name, n); break;
    case "return": return { kind: "return", v: n.a ? await v(n.a) : "" };
    case "break": return BREAK;
    case "continue": return CONTINUE;
    case "try":
      try { return await run(n.body, scope); }
      catch (err) {
        if (steps > MAX_STEPS) throw err;
        scope.set(n.name, err.message);
        return run(n.other, scope);
      }
    case "wait": {
      const ms = Math.min(num(await v(n.a)), 60) * 1000;
      await new Promise((r) => setTimeout(r, ms));
      break;
    }
    case "write": {
      const target = safePath(await v(n.a), [".txt", ".json"]);
      fs.writeFileSync(target, check(text(await v(n.b))));
      break;
    }
    case "import": {
      const target = safePath(await v(n.a), [".eot"]);
      if (imported.has(target)) break;
      imported.add(target);
      await run(parse(fs.readFileSync(target, "utf8")), globals);
      break;
    }
    case "page": { const route = text(await v(n.a)); pages.set(route, await v(n.b)); break; }
    case "asset": {
      const route = text(await v(n.a));
      const file = safePath(await v(n.b), [".png", ".jpg", ".gif", ".webp"]);
      const ext = path.extname(file).slice(1);
      assets.set(route, { file, type: "image/" + (ext === "jpg" ? "jpeg" : ext) });
      break;
    }
    case "command": {
      const name = text(await v(n.a)), description = text(await v(n.b)), fn = await v(n.c);
      if (!/^[a-z0-9_-]{1,32}$/.test(name) || !fn?.fn) throw new Error("command needs a lowercase name, a description and a func");
      commands.set(name, { description, run: (user) => guarded(() => callFunc(fn, fn.fn.params.length ? [user] : [])) });
      break;
    }
    case "start_bot": allow("discord"); await require("./bot")(commands); break;
    case "serve": {
      allow("server");
      const fallback = text(await v(n.a));
      if (server) throw new Error("Server already running");
      server = require("./web")({ pages, assets, fallback, json: text, render: (fn, request) => guarded(() => callFunc(fn, fn.fn.params.length ? [request] : [])) });
      break;
    }
    case "open": {
      const url = new URL(text(await v(n.a)));
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("Not a web link");
      const [cmd, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url.href]]
        : [process.platform === "darwin" ? "open" : "xdg-open", [url.href]];
      execFile(cmd, args, (err) => err && console.log("Could not open the link"));
      break;
    }
  }
}

// Pages and bot commands run one at a time, with fresh limits
function guarded(job) {
  const result = chain.then(async () => {
    steps = 0; started = Date.now(); inRequest = true;
    try { return await job(); } finally { inRequest = false; }
  });
  chain = result.catch(() => {});
  return result;
}

async function run(body, scope) {
  for (const n of body) {
    try {
      const signal = await exec(n, scope);
      if (signal) return signal;
    } catch (err) {
      if (!err.message.startsWith("Line ")) err.message = `Line ${n.line}: ${err.message}`;
      throw err;
    }
  }
}

async function safeRun(source) {
  steps = 0;
  started = Date.now();
  try { await run(parse(source), globals); }
  catch (err) {
    const red = (t) => (process.stdout.isTTY ? `\x1b[31m${t}\x1b[0m` : t);
    console.log(red("EOT error: " + err.message));
    const at = err.message.match(/^Line (\d+)/);
    if (at) console.log("  > " + (source.split("\n")[at[1] - 1] || "").trim());
  }
}

async function main() {
  if (arg !== "console") {
    if (fs.existsSync(file)) await safeRun(fs.readFileSync(file, "utf8"));
    else console.log("File not found: " + path.basename(file));
  }
  console.log("EOT ready. Type a command:");
  let block = [], input;
  while ((input = await read()) !== null) {
    if (input.trim() === "clear" && !block.length) { console.clear(); continue; }
    block.push(input);
    let open = 0;
    try { for (const k of lex(block.join("\n"))) if (k.type === "sym") open += k.v === "{" ? 1 : k.v === "}" ? -1 : 0; } catch {}
    if (open > 0) continue;
    await safeRun(block.join("\n"));
    block = [];
  }
}

main();
