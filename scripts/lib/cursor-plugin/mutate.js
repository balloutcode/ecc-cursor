'use strict';

const acorn = require('acorn');

const OPS = [
  'regex', 'call-drop', 'cond', 'logic', 'wrap', 'msg', 'opt', 'stmt',
  'subst', 'order', 'hasown', 'default', 'eq', 'coerce', 'literal',
];

const DROP = {
  'call-drop': ['replace', 'trim', 'filter', 'endsWith', 'startsWith', 'includes', 'map'],
  order: ['sort', 'reverse'],
  coerce: ['padStart'],
};

const STEMS = ['quote', 'strip', 'escap', 'normali', 'sanitiz', 'encod', 'decod', 'bom', 'clean', 'wrap'];

function same(a, b) {
  return a === b;
}

function walk(node, fn) {
  if (!node || !node.type) return;
  fn(node);
  const keys = Object.keys(node);
  for (let i = 0; i < keys.length; i = i + 1) {
    const v = node[keys[i]];
    if (Array.isArray(v)) {
      for (let j = 0; j < v.length; j = j + 1) walk(v[j], fn);
    } else if (v && v.type) walk(v, fn);
  }
}

function push(edits, op, start, end, text) {
  if (start < 0 || end < start) return;
  edits.push({ op, start, end, text });
}

function slice(src, node) {
  return src.slice(node.start, node.end);
}

function opAt(src, node) {
  const op = node.operator;
  let i = node.left.end;
  for (; i < node.right.start; i = i + 1) {
    if (same(src.slice(i, i + op.length), op)) return [i, i + op.length];
  }
  return [node.left.end, node.left.end];
}

function flipped(op) {
  if (same(op, '===')) return '!==';
  if (same(op, '!==')) return '===';
  if (same(op, '<')) return '<=';
  if (same(op, '<=')) return '<';
  if (same(op, '>')) return '>=';
  if (same(op, '>=')) return '>';
  if (same(op, '&&')) return '||';
  if (same(op, '||')) return '&&';
  return '';
}

function looseEq(op) {
  if (same(op, '===')) return '==';
  if (same(op, '!==')) return '!=';
  return '';
}

function isSep(c) {
  return same(c, ' ') || same(c, ',') || same(c, ';') || same(c, '|') || same(c, '/') || same(c, ':') || same(c, '-') || same(c, '_') || same(c, '.') || same(c, '\t');
}

function hexAt(body, i, stop) {
  if (i >= stop) return 0;
  const c = body[i];
  if (c >= '0' && c <= '9') return 1;
  if (c >= 'a' && c <= 'f') return 1;
  if (c >= 'A' && c <= 'F') return 1;
  return 0;
}

function atomEnd(body, k, stop) {
  if (k >= stop) return stop;
  if (!same(body[k], '\\')) return k + 1;
  if (k + 1 >= stop) return stop;
  if (same(body[k + 1], 'u') && k + 2 < stop && same(body[k + 2], '{')) {
    let n = k + 3;
    if (!hexAt(body, n, stop)) return k + 2;
    while (hexAt(body, n, stop)) n = n + 1;
    if (n < stop && same(body[n], '}')) return n + 1;
    return k + 2;
  }
  if (same(body[k + 1], 'u') && hexAt(body, k + 2, stop) && hexAt(body, k + 3, stop) && hexAt(body, k + 4, stop) && hexAt(body, k + 5, stop) && k + 6 <= stop) {
    return k + 6;
  }
  if (same(body[k + 1], 'x') && hexAt(body, k + 2, stop) && hexAt(body, k + 3, stop) && k + 4 <= stop) {
    return k + 4;
  }
  return Math.min(k + 2, stop);
}

function classEnd(body, j) {
  let k = j + 1;
  if (same(body[k], '^')) k = k + 1;
  if (same(body[k], ']')) k = k + 1;
  for (; k < body.length; k = k + 1) {
    if (same(body[k], '\\')) {
      k = k + 1;
      continue;
    }
    if (same(body[k], ']')) return k;
  }
  return -1;
}

function regexEdits(src, start, end, edits) {
  const raw = src.slice(start, end);
  let slash = -1;
  let cls = 0;
  let first = 0;
  for (let j = 1; j < raw.length; j = j + 1) {
    const c = raw[j];
    if (same(c, '\\')) {
      j = j + 1;
      first = 0;
      continue;
    }
    if (same(c, '[') && !cls) {
      cls = 1;
      first = 1;
      continue;
    }
    if (same(c, ']') && cls) {
      if (first) {
        first = 0;
        continue;
      }
      cls = 0;
      continue;
    }
    if (same(c, '/') && !cls) {
      slash = j;
      break;
    }
    first = 0;
  }
  if (slash < 0) return;
  const body = raw.slice(1, slash);
  const flags = raw.slice(slash + 1);
  function add(nextBody, nextFlags) {
    const next = '/' + nextBody + '/' + nextFlags;
    if (!same(next, raw)) push(edits, 'regex', start, end, next);
  }
  for (let j = 0; j < body.length; j = j + 1) {
    const c = body[j];
    if (same(c, '\\')) {
      j = j + 1;
      continue;
    }
    if (same(c, '[')) {
      const stop = classEnd(body, j);
      if (stop < 0) return;
      let content = j + 1;
      if (same(body[content], '^')) {
        add(body.slice(0, content) + body.slice(content + 1), flags);
        content = content + 1;
      }
      if (same(body[content], ']')) content = content + 1;
      const els = [];
      for (let k = content; k < stop;) {
        const a = atomEnd(body, k, stop);
        if (a <= k) break;
        if (a < stop && same(body[a], '-') && a + 1 < stop && !same(body[a + 1], ']')) {
          const b = atomEnd(body, a + 1, stop);
          if (b > a + 1) {
            els.push([k, b]);
            k = b;
            continue;
          }
        }
        els.push([k, a]);
        k = a;
      }
      for (let e = 0; e < els.length; e = e + 1) {
        add(body.slice(0, els[e][0]) + body.slice(els[e][1]), flags);
      }
      j = stop;
      continue;
    }
    if (same(c, '^') || same(c, '$')) add(body.slice(0, j) + body.slice(j + 1), flags);
    else if (same(c, '+')) add(body.slice(0, j) + '*' + body.slice(j + 1), flags);
    else if (same(c, '*')) add(body.slice(0, j) + '+' + body.slice(j + 1), flags);
  }
  const rn = '\\r?\\n';
  const ws = '[ \\t]*';
  for (let from = 0; from <= body.length; from = from + 1) {
    const at = body.indexOf(rn, from);
    if (at < 0) break;
    add(body.slice(0, at) + '\\n' + body.slice(at + rn.length), flags);
    from = at;
  }
  for (let from = 0; from <= body.length; from = from + 1) {
    const at = body.indexOf(ws, from);
    if (at < 0) break;
    add(body.slice(0, at) + body.slice(at + ws.length), flags);
    from = at;
  }
  for (let f = 0; f < flags.length; f = f + 1) add(body, flags.slice(0, f) + flags.slice(f + 1));
}

function memberName(node) {
  if (!node || !same(node.type, 'MemberExpression') || node.computed) return '';
  if (!same(node.property.type, 'Identifier')) return '';
  return node.property.name;
}

function dropCall(src, node, edits, op, names) {
  if (!same(node.type, 'CallExpression')) return;
  const name = memberName(node.callee);
  if (!name) return;
  let hit = 0;
  for (let i = 0; i < names.length; i = i + 1) if (same(names[i], name)) hit = 1;
  if (!hit) return;
  push(edits, op, node.callee.object.end, node.end, '');
}

function isWrapName(name) {
  const lower = name.toLowerCase();
  for (let i = 0; i < STEMS.length; i = i + 1) {
    if (lower.indexOf(STEMS[i]) >= 0) return name;
  }
  return '';
}

function fnName(node) {
  if (!node || !node.id || !same(node.id.type, 'Identifier')) return '';
  return node.id.name;
}

function condWrap(src, node, edits) {
  const text = slice(src, node);
  push(edits, 'cond', node.start, node.end, 'true');
  push(edits, 'cond', node.start, node.end, 'false');
  push(edits, 'cond', node.start, node.end, '!(' + text + ')');
}

function stripTail(body) {
  let end = body.length;
  for (; end > 0; end = end - 1) {
    const c = body[end - 1];
    if (!same(c, ' ') && !same(c, '\t')) break;
  }
  if (!same(body[end - 1], ')')) return '';
  let d = 0;
  let k = end - 1;
  for (; k >= 0; k = k - 1) {
    if (same(body[k], ')')) d = d + 1;
    else if (same(body[k], '(')) {
      d = d - 1;
      if (same(d, 0)) break;
    }
  }
  if (k < 0) return '';
  let cut = k;
  for (; cut > 0 && same(body[cut - 1], ' '); cut = cut - 1) {}
  return body.slice(0, cut);
}

function msgOn(src, start, end, edits) {
  const raw = src.slice(start, end);
  const q = raw[0];
  if (!same(q, "'") && !same(q, '"') && !same(q, '`')) return;
  const close = same(q, '`') ? '`' : q;
  const body = raw.slice(1, raw.length - 1);
  const colon = body.indexOf(': ');
  if (colon >= 0) push(edits, 'msg', start, end, close + body.slice(colon + 2) + close);
  const stripped = stripTail(body);
  if (stripped && !same(stripped, body)) push(edits, 'msg', start, end, close + stripped + close);
  if (!same(raw, "'x'")) push(edits, 'msg', start, end, "'x'");
}

function identChar(c) {
  if (c >= 'a' && c <= 'z') return 1;
  if (c >= 'A' && c <= 'Z') return 1;
  if (c >= '0' && c <= '9') return 1;
  if (same(c, '_') || same(c, '$')) return 1;
  return 0;
}

function regexKeyword(name) {
  if (same(name, 'return') || same(name, 'typeof') || same(name, 'void')) return 1;
  if (same(name, 'delete') || same(name, 'throw') || same(name, 'case')) return 1;
  if (same(name, 'else') || same(name, 'in') || same(name, 'instanceof')) return 1;
  if (same(name, 'new') || same(name, 'do') || same(name, 'yield')) return 1;
  if (same(name, 'await') || same(name, 'of')) return 1;
  return 0;
}

function identStart(c) {
  if (c >= 'a' && c <= 'z') return 1;
  if (c >= 'A' && c <= 'Z') return 1;
  if (same(c, '_') || same(c, '$')) return 1;
  return 0;
}

function declKeyword(name) {
  if (same(name, 'let') || same(name, 'const') || same(name, 'var')) return 1;
  return 0;
}

function ofSeparator(name, member, forHead, forSemi, value, decl) {
  if (!same(name, 'of') || member) return 0;
  if (!same(forHead, 1) || forSemi || !value || decl) return 0;
  return 1;
}

function identValue(name, member, ofSep) {
  if (member) return 1;
  if (same(name, 'of') && !ofSep) return 1;
  return regexKeyword(name) ? 0 : 1;
}

function skipRegex(src, i) {
  let cls = 0;
  while (i < src.length) {
    if (same(src[i], '\\')) {
      i = i + 2;
      continue;
    }
    if (same(src[i], '[') && !cls) {
      cls = 1;
      i = i + 1;
      continue;
    }
    if (same(src[i], ']') && cls) {
      cls = 0;
      i = i + 1;
      continue;
    }
    if (same(src[i], '/') && !cls) {
      i = i + 1;
      break;
    }
    if (same(src[i], '\n')) break;
    i = i + 1;
  }
  while (i < src.length && ((src[i] >= 'a' && src[i] <= 'z') || (src[i] >= 'A' && src[i] <= 'Z'))) i = i + 1;
  return i;
}

function substEnd(src, dollar) {
  if (!same(src[dollar], '$') || !same(src[dollar + 1], '{')) return -1;
  let i = dollar + 2;
  let depth = 1;
  let value = 0;
  let ident = '';
  let member = 0;
  let pendingFor = 0;
  let forHead = 0;
  let forSemi = 0;
  let decl = 0;
  while (i < src.length && depth > 0) {
    const c = src[i];
    if (same(c, ' ') || same(c, '\t') || same(c, '\n') || same(c, '\r')) {
      if (ident) {
        const ofSep = ofSeparator(ident, member, forHead, forSemi, value, decl);
        value = identValue(ident, member, ofSep);
        decl = (!member && declKeyword(ident)) ? 1 : 0;
        if (!member && same(ident, 'for')) pendingFor = 1;
        else if (!(pendingFor && same(ident, 'await'))) pendingFor = 0;
        member = 0;
        ident = '';
      }
      i = i + 1;
      continue;
    }
    if (ident && !identChar(c)) {
      const ofSep = ofSeparator(ident, member, forHead, forSemi, value, decl);
      value = identValue(ident, member, ofSep);
      decl = (!member && declKeyword(ident)) ? 1 : 0;
      if (!member && same(ident, 'for')) pendingFor = 1;
      else if (!(pendingFor && same(ident, 'await'))) pendingFor = 0;
      member = 0;
      ident = '';
    }
    if (same(c, '/') && same(src[i + 1], '/')) {
      i = i + 2;
      while (i < src.length && !same(src[i], '\n')) i = i + 1;
      continue;
    }
    if (same(c, '/') && same(src[i + 1], '*')) {
      i = i + 2;
      while (i + 1 < src.length && !(same(src[i], '*') && same(src[i + 1], '/'))) i = i + 1;
      if (i + 1 < src.length) i = i + 2;
      else i = src.length;
      continue;
    }
    if (same(c, '\\')) {
      i = i + 2;
      decl = 0;
      value = 0;
      continue;
    }
    if (same(c, "'") || same(c, '"')) {
      const q = c;
      i = i + 1;
      while (i < src.length && !same(src[i], q)) {
        if (same(src[i], '\\')) i = i + 2;
        else i = i + 1;
      }
      i = i + 1;
      decl = 0;
      value = 1;
      continue;
    }
    if (same(c, '`')) {
      i = i + 1;
      while (i < src.length && !same(src[i], '`')) {
        if (same(src[i], '\\')) {
          i = i + 2;
          continue;
        }
        if (same(src[i], '$') && same(src[i + 1], '{')) {
          const end = substEnd(src, i);
          if (end < 0) return -1;
          i = end;
          continue;
        }
        i = i + 1;
      }
      i = i + 1;
      decl = 0;
      value = 1;
      continue;
    }
    if (same(c, '/') && !value) {
      i = skipRegex(src, i + 1);
      decl = 0;
      value = 1;
      continue;
    }
    if (identChar(c) && !(c >= '0' && c <= '9' && !ident)) {
      ident = ident + c;
      i = i + 1;
      continue;
    }
    if (c >= '0' && c <= '9') {
      value = 1;
      member = 0;
      pendingFor = 0;
      decl = 0;
      i = i + 1;
      continue;
    }
    if (same(c, '.') || same(c, '#')) {
      member = 1;
      pendingFor = 0;
      decl = 0;
      value = 0;
    } else if (same(c, '(')) {
      if (pendingFor) {
        forHead = forHead + 1;
        if (same(forHead, 1)) forSemi = 0;
      } else if (forHead) forHead = forHead + 1;
      pendingFor = 0;
      member = 0;
      decl = 0;
      value = 0;
    } else if (same(c, '{')) {
      depth = depth + 1;
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 0;
    } else if (same(c, '}')) {
      depth = depth - 1;
      if (same(depth, 0)) return i + 1;
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 1;
    } else if (same(c, ')')) {
      if (forHead) {
        forHead = forHead - 1;
        if (!forHead) forSemi = 0;
      }
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 1;
    } else if (same(c, ']')) {
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 1;
    } else if ((same(c, '+') || same(c, '-')) && same(src[i + 1], c)) {
      member = 0;
      pendingFor = 0;
      decl = 0;
      i = i + 1;
    } else if (same(c, ';')) {
      if (forHead) forSemi = 1;
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 0;
    } else {
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 0;
    }
    i = i + 1;
  }
  return -1;
}

function keyName(node) {
  if (!node) return '';
  if (same(node.type, 'Identifier')) return node.name;
  if (same(node.type, 'Literal') && same(typeof node.value, 'string')) return node.value;
  return '';
}

function simpleNode(node) {
  if (same(node.type, 'Identifier')) return 1;
  if (same(node.type, 'Literal') && !node.regex) return 1;
  return 0;
}

function bracket(src, node) {
  const text = slice(src, node);
  if (simpleNode(node)) return text;
  return '(' + text + ')';
}

function hasOwnShape(node) {
  if (!same(node.type, 'CallExpression')) return 0;
  const call = node.callee;
  if (!same(memberName(call), 'call')) return 0;
  const hop = call.object;
  if (!same(memberName(hop), 'hasOwnProperty')) return 0;
  const proto = hop.object;
  if (!same(memberName(proto), 'prototype')) return 0;
  const obj = proto.object;
  return obj && same(obj.type, 'Identifier') && same(obj.name, 'Object');
}

function inParam(spans, node) {
  for (let i = 0; i < spans.length; i = i + 1) {
    if (node.start >= spans[i][0] && node.end <= spans[i][1]) return 1;
  }
  return 0;
}

function collect(src, ast, edits) {
  const spans = [];
  const wraps = new Set();
  walk(ast, (node) => {
    if (same(node.type, 'FunctionDeclaration') || same(node.type, 'FunctionExpression') || same(node.type, 'ArrowFunctionExpression')) {
      if (node.params.length) spans.push([node.params[0].start, node.params[node.params.length - 1].end]);
      const name = fnName(node);
      if (name && isWrapName(name)) wraps.add(name);
    }
    if (same(node.type, 'VariableDeclarator') && node.id && same(node.id.type, 'Identifier') && node.init) {
      const init = node.init.type;
      if ((same(init, 'FunctionExpression') || same(init, 'ArrowFunctionExpression')) && isWrapName(node.id.name)) {
        wraps.add(node.id.name);
      }
    }
  });
  walk(ast, (node) => {
    if (same(node.type, 'Literal') && node.regex) regexEdits(src, node.start, node.end, edits);
    dropCall(src, node, edits, 'call-drop', DROP['call-drop']);
    dropCall(src, node, edits, 'order', DROP.order);
    dropCall(src, node, edits, 'coerce', DROP.coerce);
    if (same(node.type, 'LogicalExpression')) {
      const left = slice(src, node.left);
      const right = slice(src, node.right);
      const op = opAt(src, node);
      const flip = flipped(node.operator);
      if (flip) push(edits, 'cond', op[0], op[1], flip);
      if (same(node.operator, '&&') || same(node.operator, '||')) {
        push(edits, 'cond', node.start, node.end, left);
        push(edits, 'cond', node.start, node.end, right);
      }
      if (same(node.operator, '||') || same(node.operator, '??')) push(edits, 'logic', node.start, node.end, left);
    }
    if (same(node.type, 'BinaryExpression')) {
      const flip = flipped(node.operator);
      const loose = looseEq(node.operator);
      const op = opAt(src, node);
      if (flip) push(edits, 'cond', op[0], op[1], flip);
      if (loose) push(edits, 'eq', op[0], op[1], loose);
      if (same(node.operator, 'in')) {
        const key = bracket(src, node.left);
        push(edits, 'hasown', node.start, node.end, slice(src, node.right) + '[' + key + ']');
        if (same(node.left.type, 'Identifier')) {
          push(edits, 'hasown', node.left.start, node.left.end, '(' + node.left.name + " || '')");
        }
        if (same(node.right.type, 'Identifier')) {
          push(edits, 'hasown', node.right.start, node.right.end, '(' + node.right.name + " || '')");
        }
      }
    }
    if (same(node.type, 'UnaryExpression') && same(node.operator, '!')) {
      push(edits, 'cond', node.start, node.start + node.operator.length, '');
      push(edits, 'cond', node.start, node.start, '!');
    }
    if (same(node.type, 'IfStatement') || same(node.type, 'WhileStatement') || same(node.type, 'DoWhileStatement') || (same(node.type, 'ForStatement') && node.test)) {
      condWrap(src, node.test, edits);
    }
    if (same(node.type, 'ConditionalExpression')) {
      condWrap(src, node.test, edits);
      push(edits, 'logic', node.start, node.end, slice(src, node.consequent));
      push(edits, 'logic', node.start, node.end, slice(src, node.alternate));
    }
    if (same(node.type, 'CallExpression') && same(node.callee.type, 'Identifier') && wraps.has(node.callee.name) && same(node.arguments.length, 1)) {
      push(edits, 'wrap', node.start, node.end, slice(src, node.arguments[0]));
    }
    if (same(node.type, 'CallExpression') && same(node.callee.type, 'Identifier') && same(node.callee.name, 'String') && same(node.arguments.length, 1)) {
      push(edits, 'coerce', node.start, node.end, slice(src, node.arguments[0]));
    }
    if (same(node.type, 'CallExpression') && same(node.callee.type, 'Identifier') && same(node.callee.name, 'fail')) {
      for (let i = 0; i < node.arguments.length; i = i + 1) {
        const arg = node.arguments[i];
        if (same(arg.type, 'Literal') || same(arg.type, 'TemplateLiteral')) msgOn(src, arg.start, arg.end, edits);
      }
    }
    if (same(node.type, 'ThrowStatement') && node.argument && same(node.argument.type, 'NewExpression')) {
      const callee = node.argument.callee;
      if (callee && same(callee.type, 'Identifier') && same(callee.name, 'Error')) {
        const args = node.argument.arguments;
        for (let i = 0; i < args.length; i = i + 1) {
          if (same(args[i].type, 'Literal') || same(args[i].type, 'TemplateLiteral')) {
            msgOn(src, args[i].start, args[i].end, edits);
          }
        }
      }
    }
    if (same(node.type, 'ObjectExpression')) {
      const props = node.properties;
      for (let i = 0; i < props.length; i = i + 1) {
        const prop = props[i];
        if (!same(prop.type, 'Property') || prop.method || !same(prop.kind, 'init')) continue;
        if (prop.shorthand && same(prop.key.type, 'Identifier')) {
          push(edits, 'default', prop.key.start, prop.key.end, prop.key.name + ': null');
        } else if (!prop.shorthand) {
          const rawVal = slice(src, prop.value);
          if (!same(rawVal, 'null')) push(edits, 'default', prop.value.start, prop.value.end, 'null');
          if (same(keyName(prop.key), 'details') && (same(prop.value.type, 'Literal') || same(prop.value.type, 'TemplateLiteral'))) {
            msgOn(src, prop.value.start, prop.value.end, edits);
          }
        }
      }
    }
    if (same(node.type, 'CallExpression') && node.arguments.length) {
      const last = node.arguments[node.arguments.length - 1];
      if (same(last.type, 'ObjectExpression')) {
        const props = last.properties;
        for (let i = 0; i < props.length; i = i + 1) {
          const parts = [];
          for (let j = 0; j < props.length; j = j + 1) {
            if (same(j, i)) continue;
            parts.push(slice(src, props[j]));
          }
          push(edits, 'opt', last.start, last.end, parts.length ? '{ ' + parts.join(', ') + ' }' : '{}');
        }
      }
    }
    if (same(node.type, 'AssignmentPattern') && inParam(spans, node)) {
      const rawVal = slice(src, node.right);
      push(edits, 'default', node.left.end, node.right.end, '');
      if (!same(rawVal, 'null')) push(edits, 'default', node.right.start, node.right.end, 'null');
      if (!same(rawVal, '() => {}')) push(edits, 'default', node.right.start, node.right.end, '() => {}');
    }
    if (same(node.type, 'ContinueStatement')) push(edits, 'stmt', node.start, node.end, '');
    if (same(node.type, 'ThrowStatement')) push(edits, 'stmt', node.start, node.end, '');
    if (same(node.type, 'ReturnStatement') && node.argument) {
      push(edits, 'stmt', node.start, node.argument.end, 'return');
    }
    if (same(node.type, 'UpdateExpression') && same(node.operator, '++')) {
      const n = node.operator.length;
      if (node.prefix) push(edits, 'stmt', node.start, node.start + n, '');
      else push(edits, 'stmt', node.end - n, node.end, '');
    }
    if (same(node.type, 'AssignmentExpression') && same(node.operator, '+=')) {
      if (same(slice(src, node.right), '1')) push(edits, 'stmt', node.right.start, node.right.end, '2');
    }
    if (same(node.type, 'TemplateLiteral')) {
      for (let i = 0; i < node.expressions.length; i = i + 1) {
        const dollar = node.quasis[i].end;
        const subEnd = substEnd(src, dollar);
        if (subEnd < 0) continue;
        const left = src[dollar - 1];
        const right = src[subEnd];
        if (isSep(left)) push(edits, 'subst', dollar - 1, subEnd, '');
        if (isSep(right)) push(edits, 'subst', dollar, subEnd + 1, '');
        if (!isSep(left) && !isSep(right)) push(edits, 'subst', dollar, subEnd, '');
      }
    }
    if (hasOwnShape(node) && same(node.arguments.length, 2)) {
      const left = slice(src, node.arguments[0]);
      const right = bracket(src, node.arguments[1]);
      push(edits, 'hasown', node.start, node.end, left + '[' + right + ']');
      if (same(node.arguments[0].type, 'Identifier')) {
        const id = node.arguments[0];
        push(edits, 'hasown', id.start, id.end, '(' + id.name + " || '')");
      }
      if (same(node.arguments[1].type, 'Identifier')) {
        const id = node.arguments[1];
        push(edits, 'hasown', id.start, id.end, '(' + id.name + " || '')");
      }
    }
    if (same(node.type, 'Literal') && same(typeof node.value, 'number')) {
      push(edits, 'literal', node.start, node.end, String(node.value + 1));
    }
    if (same(node.type, 'Literal') && (same(node.raw, 'true') || same(node.raw, 'false'))) {
      push(edits, 'literal', node.start, node.end, same(node.raw, 'true') ? 'false' : 'true');
    }
  });
}

function makeLoc(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i = i + 1) {
    if (same(src.charCodeAt(i), 10)) starts.push(i + 1);
  }
  return function loc(index) {
    let line = 1;
    for (; line < starts.length && starts[line] <= index; line = line + 1) {}
    return { line, col: index - starts[line - 1] + 1 };
  };
}

function relaxOptional(src) {
  const chars = src.split('');
  let i = 0;
  let value = 0;
  let ident = '';
  let member = 0;
  let pendingFor = 0;
  let forHead = 0;
  let forSemi = 0;
  let decl = 0;
  let inTemplate = false;
  let braceDepth = 0;
  const exprBraces = [];
  while (i < src.length) {
    if (inTemplate) {
      if (same(src[i], '\\')) {
        i = i + 2;
        continue;
      }
      if (same(src[i], '`')) {
        inTemplate = false;
        i = i + 1;
        value = 1;
        continue;
      }
      if (same(src[i], '$') && same(src[i + 1], '{')) {
        exprBraces.push(braceDepth);
        inTemplate = false;
        i = i + 2;
        value = 0;
        ident = '';
        continue;
      }
      i = i + 1;
      continue;
    }
    const c = src[i];
    if (same(c, ' ') || same(c, '\t') || same(c, '\n') || same(c, '\r')) {
      if (ident) {
        const ofSep = ofSeparator(ident, member, forHead, forSemi, value, decl);
        value = identValue(ident, member, ofSep);
        decl = (!member && declKeyword(ident)) ? 1 : 0;
        if (!member && same(ident, 'for')) pendingFor = 1;
        else if (!(pendingFor && same(ident, 'await'))) pendingFor = 0;
        member = 0;
        ident = '';
      }
      i = i + 1;
      continue;
    }
    if (ident && !identChar(c)) {
      const ofSep = ofSeparator(ident, member, forHead, forSemi, value, decl);
      value = identValue(ident, member, ofSep);
      decl = (!member && declKeyword(ident)) ? 1 : 0;
      if (!member && same(ident, 'for')) pendingFor = 1;
      else if (!(pendingFor && same(ident, 'await'))) pendingFor = 0;
      member = 0;
      ident = '';
    }
    if (same(c, '/') && same(src[i + 1], '/')) {
      i = i + 2;
      while (i < src.length && !same(src[i], '\n')) i = i + 1;
      continue;
    }
    if (same(c, '/') && same(src[i + 1], '*')) {
      i = i + 2;
      while (i + 1 < src.length && !(same(src[i], '*') && same(src[i + 1], '/'))) i = i + 1;
      if (i + 1 < src.length) i = i + 2;
      else i = src.length;
      continue;
    }
    if (same(c, '\\')) {
      i = i + 2;
      decl = 0;
      value = 0;
      continue;
    }
    if (same(c, "'") || same(c, '"')) {
      const q = c;
      i = i + 1;
      while (i < src.length && !same(src[i], q)) {
        if (same(src[i], '\\')) i = i + 2;
        else i = i + 1;
      }
      i = i + 1;
      decl = 0;
      value = 1;
      continue;
    }
    if (same(c, '`')) {
      inTemplate = true;
      i = i + 1;
      continue;
    }
    if (same(c, '/') && !value) {
      i = skipRegex(src, i + 1);
      decl = 0;
      value = 1;
      continue;
    }
    if (identChar(c) && !(c >= '0' && c <= '9' && !ident)) {
      ident = ident + c;
      i = i + 1;
      continue;
    }
    if (c >= '0' && c <= '9') {
      value = 1;
      member = 0;
      pendingFor = 0;
      decl = 0;
      i = i + 1;
      continue;
    }
    if (same(c, '?') && same(src[i + 1], '.') && identStart(src[i + 2])) chars[i] = ' ';
    if (same(c, '.') || same(c, '#')) {
      member = 1;
      pendingFor = 0;
      decl = 0;
      value = 0;
    } else if (same(c, '(')) {
      if (pendingFor) {
        forHead = forHead + 1;
        if (same(forHead, 1)) forSemi = 0;
      } else if (forHead) forHead = forHead + 1;
      pendingFor = 0;
      member = 0;
      decl = 0;
      value = 0;
    } else if (same(c, '{')) {
      braceDepth = braceDepth + 1;
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 0;
    } else if (same(c, '}')) {
      if (exprBraces.length > 0 && same(braceDepth, exprBraces[exprBraces.length - 1])) {
        exprBraces.pop();
        inTemplate = true;
      } else {
        braceDepth = braceDepth - 1;
      }
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 1;
    } else if (same(c, ')')) {
      if (forHead) {
        forHead = forHead - 1;
        if (!forHead) forSemi = 0;
      }
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 1;
    } else if (same(c, ']')) {
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 1;
    } else if ((same(c, '+') || same(c, '-')) && same(src[i + 1], c)) {
      member = 0;
      pendingFor = 0;
      decl = 0;
      i = i + 1;
    } else if (same(c, ';')) {
      if (forHead) forSemi = 1;
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 0;
    } else {
      member = 0;
      pendingFor = 0;
      decl = 0;
      value = 0;
    }
    i = i + 1;
  }
  return chars.join('');
}

function generateMutants(source, opts) {
  const options = opts ? opts : {};
  const file = options.file ? options.file : '';
  const lineSet = new Set(options.lines ? options.lines : []);
  const only = options.only ? new Set(options.only) : null;
  const src = String(source);
  let ast;
  try {
    ast = acorn.parse(src, { ecmaVersion: 'latest' });
  } catch (err) {
    if (!err || !same(err.name, 'SyntaxError')) throw new Error('mutate: parse error');
    try {
      ast = acorn.parse(relaxOptional(src), { ecmaVersion: 'latest' });
    } catch (err2) {
      throw new Error('mutate: parse error');
    }
  }
  const edits = [];
  collect(src, ast, edits);
  const loc = makeLoc(src);
  const fresh = [];
  const dup = new Set();
  for (let i = 0; i < edits.length; i = i + 1) {
    const e = edits[i];
    if (only && !only.has(e.op)) continue;
    const at = loc(e.start);
    if (!lineSet.has(at.line)) continue;
    const next = src.slice(0, e.start) + e.text + src.slice(e.end);
    if (same(next, src)) continue;
    const key = e.op + '\0' + e.start + '\0' + e.end + '\0' + e.text;
    if (dup.has(key)) continue;
    dup.add(key);
    fresh.push({
      op: e.op,
      start: e.start,
      end: e.end,
      text: e.text,
      line: at.line,
      col: at.col,
      original: src.slice(e.start, e.end),
      mutatedSource: next,
    });
  }
  fresh.sort((a, b) => a.line - b.line || a.col - b.col || OPS.indexOf(a.op) - OPS.indexOf(b.op) || a.start - b.start || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  const groups = new Map();
  for (let i = 0; i < fresh.length; i = i + 1) {
    const key = fresh[i].op + ':' + file + ':' + fresh[i].line + ':' + fresh[i].col;
    const list = groups.get(key);
    if (list) list.push(fresh[i]);
    else groups.set(key, [fresh[i]]);
  }
  const tagged = [];
  for (let i = 0; i < fresh.length; i = i + 1) {
    const e = fresh[i];
    const key = e.op + ':' + file + ':' + e.line + ':' + e.col;
    const list = groups.get(key);
    let id = key;
    if (list.length > 1) id = key + ':' + String(list.indexOf(e) + 1);
    tagged.push({
      id,
      op: e.op,
      file,
      line: e.line,
      col: e.col,
      original: e.original,
      replacement: e.text,
      mutatedSource: e.mutatedSource,
    });
  }
  const bySrc = new Map();
  const ordered = [];
  for (let i = 0; i < tagged.length; i = i + 1) {
    const m = tagged[i];
    const prev = bySrc.get(m.mutatedSource);
    if (!prev) {
      const row = {
        id: m.id,
        op: m.op,
        file: m.file,
        line: m.line,
        col: m.col,
        original: m.original,
        replacement: m.replacement,
        mutatedSource: m.mutatedSource,
        ids: [m.id],
        collapsed: 0,
      };
      bySrc.set(m.mutatedSource, row);
      ordered.push(row);
    } else {
      prev.ids.push(m.id);
      prev.collapsed = prev.ids.length - 1;
    }
  }
  return ordered;
}

module.exports = { generateMutants, OPS, collect, same, push, hexAt, atomEnd, opAt, classEnd };
