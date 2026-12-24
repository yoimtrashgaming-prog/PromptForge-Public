// Which names a module declares, and which it uses without declaring.
//
// Built on the copy of acorn that ships inside Node, so nothing is installed.
// Reaching it needs --expose-internals; withParser() restarts the script once
// with that flag.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const FLAG = '--expose-internals';

/** The parser, or null when this Node does not carry it. Restarts once to get the flag. */
export function withParser() {
  if (!process.execArgv.includes(FLAG)) {
    const run = spawnSync(process.execPath, [FLAG, '--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit' });
    process.exit(run.status ?? 1);
  }
  try {
    const acorn = createRequire(import.meta.url)('internal/deps/acorn/acorn/dist/acorn');
    return (source) => acorn.parse(source, {
      ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true,
    });
  } catch {
    return null;
  }
}

/** Every name a destructuring pattern binds. */
export function patternNames(p, out = []) {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p.name);
  else if (p.type === 'ObjectPattern') p.properties.forEach((q) => patternNames(q.type === 'RestElement' ? q.argument : q.value, out));
  else if (p.type === 'ArrayPattern') p.elements.forEach((q) => patternNames(q, out));
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
  else if (p.type === 'RestElement') patternNames(p.argument, out);
  return out;
}

const isNode = (v) => v && typeof v === 'object' && typeof v.type === 'string';
const isFunction = (n) => /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(n.type);

function children(node) {
  const out = [];
  for (const key of Object.keys(node)) {
    if (key === 'loc') continue;
    const v = node[key];
    if (Array.isArray(v)) v.forEach((x) => { if (isNode(x)) out.push(x); });
    else if (isNode(v)) out.push(v);
  }
  return out;
}

/** `var` names in a function body, at any depth short of a nested function. */
function varNames(node, out = []) {
  for (const c of children(node)) {
    if (isFunction(c) || /^Class/.test(c.type)) continue;
    if (c.type === 'VariableDeclaration' && c.kind === 'var') c.declarations.forEach((d) => patternNames(d.id, out));
    varNames(c, out);
  }
  return out;
}

/** let/const/class/function/import declared directly in a list of statements. */
function lexicalNames(body, out = []) {
  for (let s of body) {
    if (/^Export(Named|Default)Declaration$/.test(s.type) && s.declaration) s = s.declaration;
    if (s.type === 'VariableDeclaration' && s.kind !== 'var') s.declarations.forEach((d) => patternNames(d.id, out));
    else if (/^(FunctionDeclaration|ClassDeclaration)$/.test(s.type) && s.id) out.push(s.id.name);
    else if (s.type === 'ImportDeclaration') s.specifiers.forEach((x) => out.push(x.local.name));
  }
  return out;
}

/**
 * @returns {{ refs: Array<{name, node, write, parent, top, inTypeof, inFunction}>, exports: Set<string>, imports: Array }}
 *   `refs` holds every use that resolves to a top-level name (top: true) or to
 *   nothing in the file (top: false). Uses of local names are left out.
 */
export function analyze(ast) {
  const refs = [];
  let depth = 0; // how many functions deep: 0 runs while the file loads
  const root = { names: new Set([...varNames(ast), ...lexicalNames(ast.body)]), up: null, root: true };
  const scope = (names, up) => ({ names: new Set(names), up });

  const use = (node, s, extra) => {
    for (let at = s; at; at = at.up) {
      if (!at.names.has(node.name)) continue;
      if (at.root) refs.push({ name: node.name, node, top: true, write: false, inFunction: depth > 0, ...extra });
      return;
    }
    refs.push({ name: node.name, node, top: false, write: false, inFunction: depth > 0, ...extra });
  };

  // A pattern: names bind (declaration) or are written (assignment); defaults
  // and computed keys are ordinary expressions either way.
  const pattern = (p, s, write, parent) => {
    if (!p) return;
    if (p.type === 'Identifier') { if (write) use(p, s, { write: true, parent }); }
    else if (p.type === 'MemberExpression') visit(p, s, parent);
    else if (p.type === 'ObjectPattern') {
      for (const q of p.properties) {
        if (q.type === 'RestElement') pattern(q.argument, s, write, p);
        else { if (q.computed) visit(q.key, s, q); pattern(q.value, s, write, p); }
      }
    } else if (p.type === 'ArrayPattern') p.elements.forEach((q) => pattern(q, s, write, p));
    else if (p.type === 'AssignmentPattern') { pattern(p.left, s, write, p); visit(p.right, s, p); }
    else if (p.type === 'RestElement') pattern(p.argument, s, write, p);
  };

  const visitFunction = (n, s) => {
    const names = ['arguments'];
    if (n.type === 'ArrowFunctionExpression') names.pop();
    if (n.type === 'FunctionExpression' && n.id) names.push(n.id.name);
    n.params.forEach((p) => patternNames(p, names));
    const inner = scope(names, s);
    n.params.forEach((p) => pattern(p, inner, false, n));
    if (n.body.type !== 'BlockStatement') return visit(n.body, inner, n);
    const body = scope([...varNames(n.body), ...lexicalNames(n.body.body)], inner);
    n.body.body.forEach((c) => visit(c, body, n.body));
  };

  const visit = (n, s, parent) => {
    if (!n) return;
    if (isFunction(n)) { depth += 1; visitFunction(n, s); depth -= 1; return; }
    switch (n.type) {
      case 'Identifier': return use(n, s, { parent, inTypeof: parent?.type === 'UnaryExpression' && parent.operator === 'typeof' });
      case 'ImportDeclaration': case 'ExportAllDeclaration': case 'MetaProperty':
      case 'BreakStatement': case 'ContinueStatement': return;
      case 'ExportNamedDeclaration':
        if (n.declaration) return visit(n.declaration, s, n);
        if (!n.source) n.specifiers.forEach((x) => use(x.local, s, { parent: x }));
        return;
      case 'LabeledStatement': return visit(n.body, s, n);
      case 'MemberExpression':
        visit(n.object, s, n);
        if (n.computed) visit(n.property, s, n);
        return;
      case 'Property': case 'MethodDefinition': case 'PropertyDefinition':
        if (n.computed) visit(n.key, s, n);
        return visit(n.value, s, n);
      case 'VariableDeclaration':
        for (const d of n.declarations) { pattern(d.id, s, false, d); visit(d.init, s, d); }
        return;
      case 'AssignmentExpression':
        if (n.left.type === 'Identifier') use(n.left, s, { write: true, parent: n });
        else pattern(n.left, s, true, n);
        return visit(n.right, s, n);
      case 'UpdateExpression':
        if (n.argument.type === 'Identifier') return use(n.argument, s, { write: true, parent: n });
        return visit(n.argument, s, n);
      case 'BlockStatement': case 'StaticBlock': {
        const inner = scope(lexicalNames(n.body), s);
        return n.body.forEach((c) => visit(c, inner, n));
      }
      case 'SwitchStatement': {
        visit(n.discriminant, s, n);
        const inner = scope(lexicalNames(n.cases.flatMap((c) => c.consequent)), s);
        return n.cases.forEach((c) => { visit(c.test, inner, c); c.consequent.forEach((x) => visit(x, inner, c)); });
      }
      case 'ForStatement': {
        const inner = scope(n.init?.type === 'VariableDeclaration' ? lexicalNames([n.init]) : [], s);
        return [n.init, n.test, n.update, n.body].forEach((c) => visit(c, inner, n));
      }
      case 'ForInStatement': case 'ForOfStatement': {
        const declared = n.left.type === 'VariableDeclaration';
        const inner = scope(declared ? lexicalNames([n.left]) : [], s);
        if (declared) visit(n.left, inner, n); else pattern(n.left, s, true, n);
        visit(n.right, inner, n);
        return visit(n.body, inner, n);
      }
      case 'CatchClause': {
        const inner = scope(patternNames(n.param), s);
        pattern(n.param, inner, false, n);
        return visit(n.body, inner, n);
      }
      case 'ClassDeclaration': case 'ClassExpression': {
        visit(n.superClass, s, n);
        const inner = scope(n.id ? [n.id.name] : [], s);
        return n.body.body.forEach((c) => visit(c, inner, n.body));
      }
      default: return children(n).forEach((c) => visit(c, s, n));
    }
  };
  ast.body.forEach((n) => visit(n, root, ast));

  const imports = [];
  const exports = new Set();
  const exportAll = [];
  for (const n of ast.body) {
    if (n.type === 'ImportDeclaration') {
      for (const x of n.specifiers) {
        imports.push({
          from: n.source.value, node: n, local: x.local.name,
          name: x.type === 'ImportDefaultSpecifier' ? 'default' : x.type === 'ImportNamespaceSpecifier' ? '*' : (x.imported.name ?? x.imported.value),
        });
      }
    } else if (n.type === 'ExportDefaultDeclaration') exports.add('default');
    else if (n.type === 'ExportAllDeclaration') { if (n.exported) exports.add(n.exported.name); else exportAll.push(n.source.value); }
    else if (n.type === 'ExportNamedDeclaration') {
      if (n.declaration) lexicalNames([n.declaration]).concat(n.declaration.kind === 'var' ? varNames(n) : []).forEach((x) => exports.add(x));
      for (const x of n.specifiers) {
        exports.add(x.exported.name ?? x.exported.value);
        if (n.source) imports.push({ from: n.source.value, node: n, local: null, name: x.local.name ?? x.local.value });
      }
    }
  }
  return { refs, imports, exports, exportAll, names: root.names };
}
