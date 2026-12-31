// Client -> server HTTP links, derived from the JS/JSX syntax tree.
// Parser: rolldown/parseAst (oxc), shipped with rolldown, a dependency of vite in web/.
import { parseAst } from "rolldown/parseAst";

const DYN = "\u0000"; // one dynamic path segment
const UNK = "\u0001"; // text that cannot be resolved

export function parseJs(src, file) {
  return parseAst(src, { lang: /\.jsx$/.test(file) ? "jsx" : "js" }, file);
}

function children(n) {
  const out = [];
  for (const k in n) {
    if (k === "type" || k === "start" || k === "end") continue;
    const v = n[k];
    if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") out.push(c); }
    else if (v && typeof v.type === "string") out.push(v);
  }
  return out;
}
export function walk(n, fn, parent = null) {
  if (!n || typeof n.type !== "string") return;
  fn(n, parent);
  for (const c of children(n)) walk(c, fn, n);
}

// Evaluate an expression to a list of alternative strings; dynamic parts become DYN.
function evalExpr(n, scope, depth = 0) {
  if (!n || depth > 12) return [UNK];
  switch (n.type) {
    case "Literal":
      if (typeof n.value === "string") return [n.value];
      if (n.value === null) return [""];
      return [DYN];
    case "TemplateLiteral": {
      let alts = [n.quasis[0].value.cooked ?? UNK];
      n.expressions.forEach((e, i) => {
        const vals = evalExpr(e, scope, depth + 1).map(asSegment);
        const tail = n.quasis[i + 1].value.cooked ?? UNK;
        alts = alts.flatMap((a) => vals.map((v) => a + v + tail)).slice(0, 8);
      });
      return alts;
    }
    case "BinaryExpression":
      if (n.operator !== "+") return [UNK];
      return evalExpr(n.left, scope, depth + 1).flatMap((a) => evalExpr(n.right, scope, depth + 1).map((b) => a + b)).slice(0, 8);
    case "ConditionalExpression":
      return [...evalExpr(n.consequent, scope, depth + 1), ...evalExpr(n.alternate, scope, depth + 1)].slice(0, 8);
    case "LogicalExpression":
      return [...evalExpr(n.left, scope, depth + 1), ...evalExpr(n.right, scope, depth + 1)].slice(0, 8);
    case "ParenthesizedExpression":
      return evalExpr(n.expression, scope, depth + 1);
    case "Identifier": {
      if (n.name === "undefined") return [""];
      const d = scope.get(n.name);
      if (d && d !== n && !d.__busy) {
        d.__busy = true;
        const v = Array.isArray(d) ? d.flatMap((x) => evalExpr(x, scope, depth + 1)) : evalExpr(d, scope, depth + 1);
        d.__busy = false;
        return v.slice(0, 8);
      }
      return [DYN];
    }
    case "CallExpression": {
      const c = n.callee;
      const name = c.type === "Identifier" ? c.name : c.type === "MemberExpression" && !c.computed && c.property.type === "Identifier" ? c.property.name : "";
      if (name === "encodeURIComponent" || name === "encodeURI" || name === "String") {
        const v = evalExpr(n.arguments[0], scope, depth + 1);
        return v.every((x) => !x.includes(UNK) && !x.includes("/") && !x.includes("?")) && v.some((x) => x !== DYN) ? v : v.map((x) => (x.includes("/") ? UNK : DYN));
      }
      if (name === "toString" && n.arguments.length === 0) return [UNK]; // query builder: handled by caller
      return [DYN];
    }
    default:
      return [DYN];
  }
}
// A dynamic value used as an expression inside a template or concatenation is one segment
// unless it is unknown text.
const asSegment = (v) => (v.includes(UNK) ? UNK : v);

function isQueryBuilder(n) {
  return n && n.type === "CallExpression" && n.callee.type === "MemberExpression" && !n.callee.computed
    && n.callee.property.type === "Identifier" && n.callee.property.name === "toString";
}

// Turn evaluated strings into path patterns. Returns {pattern} or {unresolved: reason}.
export function toPattern(s) {
  let i = s.indexOf("/api/");
  if (i < 0) return null;
  if (i > 0 && !/[/=]/.test(s[i - 1]) && s[i - 1] !== DYN) return null;
  s = s.slice(i);
  const q = s.indexOf("?");
  if (q >= 0) s = s.slice(0, q);
  const h = s.indexOf("#");
  if (h >= 0) s = s.slice(0, h);
  if (s.includes(UNK)) return { unresolved: "dynamic text inside the path" };
  if (/\/\//.test(s.replace(/\/$/, ""))) return { unresolved: "empty path segment (a value may be empty)" };
  const segs = s.split("/").filter((x) => x !== "");
  const out = [];
  for (const seg of segs) {
    if (!seg.includes(DYN)) { out.push(seg); continue; }
    if (seg === DYN) { out.push("*"); continue; }
    // dynamic text glued to literal text inside one segment, e.g. "/api/x/file" + id + ".json"
    return { unresolved: "dynamic text inside a path segment: " + seg.split(DYN).join("{}") };
  }
  // a trailing DYN glued: "/api/x/" + id -> last segment is DYN, fine.
  return { pattern: "/" + out.join("/") };
}

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

function methodFromOptions(opts) {
  if (!opts) return "GET";
  if (opts.type === "ObjectExpression") {
    let m = "GET";
    for (const p of opts.properties) {
      if (p.type === "SpreadElement") { const inner = methodFromOptions(p.argument); if (inner !== "GET") m = inner; continue; }
      const key = p.key && (p.key.name || p.key.value);
      if (key === "method") {
        if (p.value.type === "Literal" && typeof p.value.value === "string") m = p.value.value.toUpperCase();
        else return null;
      }
    }
    return m;
  }
  return null;
}

// Collect functions in a file that send HTTP requests, with the argument index of the URL
// and how the method is decided.
function requestFns(ast) {
  const fns = new Map(); // name -> {urlArg, method: string|null|"opts"}
  const fnsOf = [];
  walk(ast, (n) => {
    if (n.type === "FunctionDeclaration" && n.id) fnsOf.push([n.id.name, n]);
    if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init && /Function/.test(n.init.type)) fnsOf.push([n.id.name, n.init]);
  });
  for (const [name, fn] of fnsOf) {
    if (name === "fetch") continue;
    const params = fn.params.map((p) => (p.type === "Identifier" ? p.name : p.type === "AssignmentPattern" && p.left.type === "Identifier" ? p.left.name : null));
    walk(fn.body, (n) => {
      if (n.type !== "CallExpression") return;
      const c = n.callee;
      const callee = c.type === "Identifier" ? c.name : null;
      if (callee !== "fetch" && callee !== "api") return;
      const a0 = n.arguments[0];
      if (!a0 || a0.type !== "Identifier") return;
      const idx = params.indexOf(a0.name);
      if (idx < 0) return;
      const opts = n.arguments[1];
      let method;
      if (!opts) method = "GET";
      else if (opts.type === "Identifier" && params.includes(opts.name)) method = "opts";
      else if (opts.type === "ObjectExpression" && opts.properties.some((p) => p.type === "SpreadElement" && p.argument.type === "Identifier" && params.includes(p.argument.name))) method = "opts";
      else method = methodFromOptions(opts);
      if (!fns.has(name)) fns.set(name, { urlArg: idx, method });
    });
  }
  return fns;
}

function scopeOf(ast) {
  const scope = new Map();
  const dup = new Set();
  walk(ast, (n) => {
    if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init) {
      if (scope.has(n.id.name)) dup.add(n.id.name);
      scope.set(n.id.name, n.init);
    }
  });
  for (const d of dup) scope.delete(d);
  // A name that is also a function parameter or destructured binding is not a constant.
  const bound = (p) => {
    if (!p) return;
    if (p.type === "Identifier") { if (!scope.has(p.name) || scope.get(p.name) !== p) params.add(p.name); }
    else if (p.type === "AssignmentPattern") bound(p.left);
    else if (p.type === "RestElement") bound(p.argument);
    else if (p.type === "ObjectPattern") for (const q of p.properties) bound(q.type === "RestElement" ? q.argument : q.value);
    else if (p.type === "ArrayPattern") for (const q of p.elements) bound(q);
  };
  const params = new Set();
  walk(ast, (n) => {
    if (/Function/.test(n.type)) n.params.forEach(bound);
    if (n.type === "VariableDeclarator" && n.id.type !== "Identifier") bound(n.id);
    if (n.type === "CatchClause" && n.param) bound(n.param);
  });
  for (const p of params) scope.delete(p);
  return scope;
}

// All client calls in one file: [{file, line, method, pattern}] and unresolved entries.
export function exportedConstants(src, file) {
  const ast = parseJs(src, file);
  const out = new Map();
  for (const n of ast.body) {
    if (n.type !== "ExportNamedDeclaration" || !n.declaration || n.declaration.type !== "VariableDeclaration") continue;
    for (const d of n.declaration.declarations) if (d.id.type === "Identifier" && d.init) out.set(d.id.name, d.init);
  }
  return out;
}

export function clientCalls(src, file, sharedFns = new Map(), sharedConsts = new Map()) {
  const ast = parseJs(src, file);
  const scope = scopeOf(ast);
  for (const [k, v] of sharedConsts) if (!scope.has(k)) scope.set(k, v);
  // for (const p of [..paths]) api(p): the loop variable stands for the array elements.
  walk(ast, (n) => {
    if (n.type !== "ForOfStatement" || n.left.type !== "VariableDeclaration") return;
    const arr = n.right.type === "ArrayExpression" ? n.right : n.right.type === "Identifier" ? scope.get(n.right.name) : null;
    if (!arr || Array.isArray(arr) || arr.type !== "ArrayExpression") return;
    const id = n.left.declarations[0] && n.left.declarations[0].id;
    if (id && id.type === "Identifier" && !scope.has(id.name)) scope.set(id.name, arr.elements.filter(Boolean));
  });
  const fns = new Map([...sharedFns, ...requestFns(ast)]);
  const calls = [];
  const unresolved = [];
  const lineOf = (pos) => src.slice(0, pos).split("\n").length;
  const consumed = new Set();
  const markTree = (n) => walk(n, (x) => consumed.add(x));
  // The request helper's own fetch(path, opts) forwards its parameters; its callers are analysed instead.
  const forwarded = new Set();
  walk(ast, (n) => {
    if (!/Function/.test(n.type) || !n.id && false) return;
    const params = n.params.map((p) => (p.type === "Identifier" ? p.name : p.type === "AssignmentPattern" && p.left.type === "Identifier" ? p.left.name : null));
    walk(n.body, (c) => {
      if (c.type === "CallExpression" && c.callee.type === "Identifier" && ["fetch", "api"].includes(c.callee.name)
        && c.arguments[0] && c.arguments[0].type === "Identifier" && params.includes(c.arguments[0].name)) forwarded.add(c);
    });
  });
  walk(ast, (n) => {
    if (n.type !== "CallExpression") return;
    const c = n.callee;
    const name = c.type === "Identifier" ? c.name : null;
    let urlArg = -1, method = null;
    if (name === "fetch" || name === "api") { urlArg = 0; method = methodFromOptions(n.arguments[1]); }
    else if (name && fns.has(name)) {
      const f = fns.get(name);
      urlArg = f.urlArg;
      method = f.method === "opts" ? methodFromOptions(n.arguments[urlArg + 1]) : f.method;
    }
    if (urlArg < 0 || forwarded.has(n)) return;
    const arg = n.arguments[urlArg];
    if (!arg) return;
    markTree(arg);
    let vals = evalExpr(arg, scope);
    // `x || null` guards: an empty alternative means "no id"; keep the real alternatives.
    if (vals.some((v) => v !== "" && !v.includes("//"))) vals = vals.filter((v) => !v.includes("//") && !(v.endsWith("/") && v.includes("/api/") && vals.some((w) => w.startsWith(v) && w.length > v.length)));
    for (const v of vals) {
      const p = toPattern(v);
      if (!p) continue;
      const line = lineOf(n.start);
      if (p.unresolved) { unresolved.push({ file, line, reason: p.unresolved, text: v.split(DYN).join("{}").split(UNK).join("{?}") }); continue; }
      if (!method || !METHODS.has(method)) { unresolved.push({ file, line, reason: "HTTP method not a literal", text: p.pattern }); continue; }
      calls.push({ file, line, method, pattern: p.pattern });
    }
  });
  // Links and images that load an /api/ URL are GET requests.
  walk(ast, (n) => {
    if (n.type !== "JSXAttribute" || !n.name || !["href", "src"].includes(n.name.name) || !n.value) return;
    const expr = n.value.type === "JSXExpressionContainer" ? n.value.expression : n.value;
    markTree(expr);
    for (const v of evalExpr(expr, scope)) {
      const p = toPattern(v);
      if (!p) continue;
      if (p.unresolved) unresolved.push({ file, line: lineOf(n.start), reason: p.unresolved, text: v });
      else calls.push({ file, line: lineOf(n.start), method: "GET", pattern: p.pattern });
    }
  });
  // /api/ strings that are not request URLs (href, src, displayed text, constants) are ignored,
  // except constants that are later passed to a request: those are resolved through the scope.
  return { calls, unresolved, fns: requestFns(ast), ast };
}

// routes: [{method, path, file}]
export function matchRoute(routes, method, pattern) {
  const cs = pattern.split("/").filter(Boolean);
  const cands = [];
  for (const r of routes) {
    if (r.method !== method && r.method !== "ALL") continue;
    const rs = r.path.split("/").filter(Boolean);
    if (rs.length !== cs.length) continue;
    let score = 0, ok = true;
    for (let i = 0; i < rs.length; i++) {
      const rp = rs[i].startsWith(":");
      const cp = cs[i] === "*";
      if (!rp && !cp) { if (rs[i] !== cs[i]) { ok = false; break; } score += 4; }
      else if (rp && cp) score += 2;
      else if (rp && !cp) score += 1; // literal client segment into :param
      else score += 0; // dynamic client segment into a static route segment
    }
    if (ok) cands.push({ r, score });
  }
  if (!cands.length) return { none: true };
  cands.sort((a, b) => b.score - a.score);
  const best = cands.filter((c) => c.score === cands[0].score);
  const paths = [...new Set(best.map((c) => c.r.path))];
  if (paths.length > 1) return { ambiguous: paths };
  return { route: best[0].r, routes: best.map((c) => c.r) };
}

// "/api/logs" + params, where params is a parameter of the enclosing function: decide only if
// every call of that function in the repo passes "" or a string starting with "?".
export function queryParamEvidence(ast, src, paramName, allAsts) {
  let fnName = null;
  walk(ast, (n) => {
    if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init) {
      const f = n.init.type === "CallExpression" && n.init.arguments[0] && /Function/.test(n.init.arguments[0].type) ? n.init.arguments[0] : n.init;
      if (/Function/.test(f.type) && f.params.some((p) => (p.type === "Identifier" ? p.name : p.left && p.left.name) === paramName)) fnName = n.id.name;
    }
    if (n.type === "FunctionDeclaration" && n.id && n.params.some((p) => p.name === paramName)) fnName = n.id.name;
  });
  if (!fnName) return false;
  let seen = 0;
  for (const a of allAsts) {
    let bad = false;
    walk(a, (n) => {
      if (n.type !== "CallExpression" || n.callee.type !== "Identifier" || n.callee.name !== fnName) return;
      seen++;
      const arg = n.arguments[0];
      if (!arg) return; // default ""
      if (arg.type === "Literal" && (arg.value === "" )) return;
      if (arg.type === "Literal" && typeof arg.value === "string" && arg.value.startsWith("?")) return;
      if (arg.type === "TemplateLiteral" && arg.quasis[0].value.cooked.startsWith("?")) return;
      if (arg.type === "BinaryExpression" && arg.left.type === "Literal" && String(arg.left.value).startsWith("?")) return;
      bad = true;
    });
    if (bad) return false;
  }
  return seen > 0;
}

// Resolve a dynamic path segment that is a parameter of the enclosing function by collecting the
// string literals every caller passes for it, following JSX callback props and simple wrappers.
// Returns a sorted list of literal values, or null if any path is not a literal (then: unresolved).
export function parameterLiterals(ast, src, line, paramName) {
  const lineOf = (p) => src.slice(0, p).split("\n").length;
  const pname = (p) => !p ? null : p.type === "Identifier" ? p.name : p.type === "AssignmentPattern" ? pname(p.left) : null;
  const funcs = [];
  walk(ast, (n) => { if (/Function/.test(n.type)) funcs.push(n); });
  const contains = (n, line) => lineOf(n.start) <= line && lineOf(n.end) >= line;
  const enclosing = (line) => funcs.filter((f) => contains(f, line)).sort((a, b) => b.start - a.start)[0] || null;
  const fn = funcs.filter((f) => contains(f, line) && f.params.some((p) => pname(p) === paramName)).sort((a, b) => b.start - a.start)[0];
  if (!fn) return null;
  const values = new Set();
  let failed = false;
  const literals = (e) => {
    if (!e) return null;
    if (e.type === "Literal" && typeof e.value === "string") return [e.value];
    if (e.type === "ConditionalExpression") { const a = literals(e.consequent), b = literals(e.alternate); return a && b ? [...a, ...b] : null; }
    if (e.type === "ParenthesizedExpression") return literals(e.expression);
    return null;
  };
  const componentOf = (name) => {
    let found = null;
    walk(ast, (n) => {
      if (n.type === "FunctionDeclaration" && n.id && n.id.name === name) found = n;
      if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.id.name === name && n.init && /Function/.test(n.init.type)) found = n.init;
    });
    return found;
  };
  const seen = new Set();
  // target: {fn, index} parameter position; or {fn, prop} callback prop of a component function
  const collect = (target, depth) => {
    if (depth > 6) { failed = true; return; }
    const key = target.fn.start + ":" + (target.prop ?? "#" + target.index);
    if (seen.has(key)) return;
    seen.add(key);
    let name = target.fn.id && target.fn.id.name;
    if (!name) walk(ast, (n) => { if (n.type === "VariableDeclarator" && n.init === target.fn && n.id.type === "Identifier") name = n.id.name; });
    let count = 0;
    if (target.prop === undefined && name) {
      walk(ast, (n) => {
        if (n.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === name) {
          // A call inside another component that receives a callback prop of the same name targets the prop.
          const owner = funcs.filter((f) => f.start <= n.start && f.end >= n.end && f !== target.fn && f.params.some((p) => p.type === "ObjectPattern" && p.properties.some((q) => q.key && (q.key.name || q.key.value) === name))).length;
         
          if (owner) return;
          // The body of a wrapper passed as a JSX callback prop is analysed through that prop.
          let pp = parents.get(n), inAttr = false;
          while (pp) {
            if (/Function/.test(pp.type)) {
              const holder = parents.get(pp);
              if (holder && holder.type === "JSXExpressionContainer" && parents.get(holder) && parents.get(holder).type === "JSXAttribute") inAttr = true;
              break;
            }
            pp = parents.get(pp);
          }
         
          if (inAttr && !literals(n.arguments[target.index])) return;
          count++;
          const vals = literals(n.arguments[target.index]);
          if (!vals) failed = true; else vals.forEach((v) => values.add(v));
        }
      });
    }
    if (target.prop !== undefined) {
      const prop = target.prop;
      walk(target.fn.body, (n) => {
        if (n.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === prop) {
          count++;
          const vals = literals(n.arguments[target.index]);
          if (!vals) {
            // wrapper parameter forwarded: (action, stepId) => onAction(run, action, stepId)
            const a = n.arguments[target.index];
            if (a && a.type === "Identifier") {
              const inner = enclosing(lineOf(a.start));
              const pi = inner ? inner.params.map(pname).indexOf(a.name) : -1;
              if (inner && pi >= 0 && inner !== target.fn) {
                const holder = parents.get(inner);
                // Wrapper passed as a JSX callback prop: its child calls are read by the forwarding step below.
                if (holder && holder.type === "JSXExpressionContainer") return;
                collect({ fn: inner, index: pi }, depth + 1); return;
              }
            }
            failed = true;
          } else vals.forEach((v) => values.add(v));
        }
        // prop forwarded to a child component: onAction={onAction} or onAction={(a, s) => onAction(...)}
        if (n.type === "JSXAttribute" && n.name && n.name.name === prop && n.value && n.value.type === "JSXExpressionContainer") {
          const ex = n.value.expression;
          const jsx = n.parent;
        }
      });
      // forwarding via JSX attributes named prop inside this component
      const fwd = [];
      walk(target.fn.body, (n) => {
        if (n.type === "JSXAttribute" && n.name && n.name.name === prop && n.value && n.value.type === "JSXExpressionContainer") fwd.push(n.value.expression);
      });
      for (const ex of fwd) {
        count++;
        if (ex.type === "Identifier" && ex.name === prop) {
          const comp = componentNameOfAttr(ex);
          const c = comp && componentOf(comp);
          if (c) collect({ fn: c, prop, index: target.index }, depth + 1); else failed = true;
        } else if (/Function/.test(ex.type)) {
          // (action, stepId) => onAction(run, action, stepId): values are the wrapper's own callers, handled by calls of prop inside child;
          // map child prop calls to wrapper params
          const comp = componentNameOfAttr(ex);
          const c = comp && componentOf(comp);
          if (!c) { failed = true; continue; }
          walk(c.body, (n) => {
            if (n.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === prop) {
              const a = n.arguments[0];
              const vals = literals(a);
              if (vals) { vals.forEach((v) => values.add(v)); return; }
              if (a && a.type === "Identifier") {
                const pi = ex.params.map(pname).indexOf(a.name);
                const passed = pi >= 0 ? ex.body.type === "CallExpression" ? ex.body.arguments.findIndex((x) => x.type === "Identifier" && x.name === a.name) : -1 : -1;
                if (passed >= 0) { collect({ fn: target.fn, prop, index: passed }, depth + 1); return; }
              }
              failed = true;
            }
          });
        } else failed = true;
      }
    }
    // function passed as JSX prop
    if (target.prop === undefined && name) {
      walk(ast, (n) => {
        if (n.type !== "JSXAttribute" || !n.value || n.value.type !== "JSXExpressionContainer") return;
        const ex = n.value.expression;
        if (ex.type === "Identifier" && ex.name === name) {
          count++;
          const comp = jsxName(n);
          const c = comp && componentOf(comp);
          if (!c) { failed = true; return; }
          collect({ fn: c, prop: n.name.name, index: target.index }, depth + 1);
        }
      });
    }
   
    if (!count) failed = true;
  };
  const parents = new Map();
  walk(ast, (n) => { for (const k in n) { const v = n[k]; if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === "string" && parents.set(c, n)); else if (v && typeof v.type === "string") parents.set(v, n); } });
  function jsxName(attr) {
    const el = parents.get(attr);
    const nm = el && el.name;
    return nm && nm.type === "JSXIdentifier" ? nm.name : null;
  }
  function componentNameOfAttr(expr) {
    // expr is attribute value; find attribute then element
    let attr = null;
    for (const [child, par] of parents) if (child === expr && par.type === "JSXExpressionContainer") attr = parents.get(par);
    return attr ? jsxName(attr) : null;
  }
  collect({ fn, index: fn.params.map(pname).indexOf(paramName) }, 0);
 
  if (failed || !values.size) return null;
  return [...values].sort();
}
