import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const RESOLVE_EXTENSIONS = ['.js', '.mjs', '.cjs'];
const STATIC_CYCLE_KINDS = new Set(['static', 're-export']);
const MODULE_CYCLE_KINDS = new Set(['static', 're-export', 'dynamic']);

// Tokens that can immediately precede a regex literal rather than division.
const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'default', 'in', 'instanceof', 'typeof', 'void',
  'delete', 'new', 'do', 'else', 'yield', 'await', 'of', 'export',
]);
const REGEX_PREV_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~',
  '+', '-', '*', '%', '<', '>', '=>', '==', '!=', '===', '!==',
  '<=', '>=', '&&', '||', '??', '+=', '-=', '*=', '/=', '%=', '<<', '>>', '>>>',
]);
const THREE_CHAR_PUNCT = new Set(['===', '!==', '>>>']);
const TWO_CHAR_PUNCT = new Set([
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '+=', '-=', '*=', '/=', '%=', '<<', '>>', '?.',
]);
const META_URL_PARTS = ['import', '.', 'meta', '.', 'url'];

// Allowed target layers per source layer (grounded in .trellis/spec/architecture/dependency-flow.md).
const ALLOWED_LAYERS = {
  bin: ['bin', 'commands-registry', 'infra'],
  runtime: ['runtime', 'services', 'services-views', 'adapter', 'infra'],
  daemon: ['daemon', 'runtime', 'services', 'services-views', 'infra'],
  console: ['console'],
  'commands-registry': ['commands-registry', 'commands', 'services-views', 'infra'],
  'commands-runner': ['commands-runner', 'commands', 'runtime', 'adapter', 'services', 'infra'],
  commands: ['commands', 'commands-runner', 'runtime', 'services', 'services-views', 'infra'],
  'services-views': ['services-views', 'infra'],
  services: ['services', 'services-views', 'adapter', 'infra'],
  adapter: ['adapter', 'infra'],
  infra: ['infra'],
};

// Explicit narrow exceptions (exact from/fromLayer, exact to/toLayer, and exact edge kind).
const LAYER_EXCEPTIONS = [
  {
    from: 'src/adapter/daemon-process.js',
    to: 'bin/pdd.js',
    kind: 'meta-url',
    reason: 'Spawns detached `pdd daemon run` subprocess via entry script path',
  },
  {
    from: 'src/daemon/routes.js',
    to: 'src/console/public',
    kind: 'meta-url',
    reason: 'Serves static console frontend assets from disk',
  },
  {
    from: 'src/daemon/routes.js',
    to: 'src/console/vendor',
    kind: 'meta-url',
    reason: 'Serves vendored Preact/htm ES modules from disk',
  },
  {
    from: 'src/commands/domain-registry.js',
    toLayer: 'commands-registry',
    kind: 'static',
    reason: 'Shared domain registrar aggregator split out of registry/index.js to avoid run-plan.js ESM cycle',
  },
  {
    from: 'src/commands/daemon.js',
    to: 'src/daemon/run.js',
    kind: 'static',
    reason: 'Only `pdd daemon` handler invokes the daemon lifecycle runner',
  },
  {
    from: 'src/runtime/daemon-runtime.js',
    to: 'src/daemon/routes.js',
    kind: 'static',
    reason: 'Only daemon runtime composition mounts daemon HTTP routes',
  },
  {
    from: 'bin/pdd.js',
    to: 'src/commands/lazy-command.js',
    kind: 'dynamic',
    reason: 'Entry script lazy-loads command handlers via lazyCommand helper',
  },
  {
    from: 'bin/pdd.js',
    to: 'src/commands/runtime-options.js',
    kind: 'dynamic',
    reason: 'Entry script maps global CLI options to runtime overrides',
  },
  {
    fromLayer: 'services-views',
    to: 'src/services/operating-report.js',
    kind: 'static',
    reason: 'Report views share declarative report definition helpers from operating-report.js',
  },
];

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v';
}

function unescapeSimpleString(raw) {
  return raw.replace(/\\(['"`\\])/g, '$1');
}

function canStartRegex(tokens) {
  if (tokens.length === 0) return true;
  const prev = tokens[tokens.length - 1];
  if (prev.type === 'ident') return REGEX_PREV_KEYWORDS.has(prev.value);
  if (prev.type === 'punct') return REGEX_PREV_PUNCT.has(prev.value);
  return false;
}

function skipLineComment(source, pos) {
  let cursor = pos + 2;
  while (cursor < source.length && source[cursor] !== '\n') cursor++;
  return cursor;
}

function skipBlockComment(source, pos, line) {
  let cursor = pos + 2;
  let nextLine = line;
  while (cursor < source.length && !(source[cursor] === '*' && source[cursor + 1] === '/')) {
    if (source[cursor] === '\n') nextLine++;
    cursor++;
  }
  return { pos: cursor + 2, line: nextLine };
}

function readQuotedString(source, pos, line) {
  const quote = source[pos];
  const start = pos + 1;
  let cursor = start;
  let nextLine = line;
  while (cursor < source.length && source[cursor] !== quote) {
    if (source[cursor] === '\\') {
      if (source[cursor + 1] === '\n') nextLine++;
      cursor += 2;
      continue;
    }
    if (source[cursor] === '\n') nextLine++;
    cursor++;
  }
  const value = unescapeSimpleString(source.slice(start, cursor));
  return { token: { type: 'string', value, line }, pos: cursor + 1, line: nextLine };
}

function readTemplateChunk(source, pos, line, stack) {
  const start = pos;
  let cursor = pos;
  let nextLine = line;
  while (cursor < source.length) {
    const ch = source[cursor];
    if (ch === '\\') {
      if (source[cursor + 1] === '\n') nextLine++;
      cursor += 2;
      continue;
    }
    if (ch === '`') {
      return { closed: true, value: source.slice(start, cursor), pos: cursor + 1, line: nextLine };
    }
    if (ch === '$' && source[cursor + 1] === '{') {
      stack.push(0);
      return { closed: false, value: source.slice(start, cursor), pos: cursor + 2, line: nextLine };
    }
    if (ch === '\n') nextLine++;
    cursor++;
  }
  return { closed: true, value: source.slice(start, cursor), pos: cursor, line: nextLine };
}

function readRegexLiteral(source, pos, line) {
  let cursor = pos + 1;
  let nextLine = line;
  let inClass = false;
  while (cursor < source.length) {
    const ch = source[cursor];
    if (ch === '\\') {
      cursor += 2;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      cursor++;
      while (cursor < source.length && isIdentPart(source[cursor])) cursor++;
      break;
    } else if (ch === '\n') {
      nextLine++;
      break;
    }
    cursor++;
  }
  return { token: { type: 'regex', value: '', line }, pos: cursor, line: nextLine };
}

function readWordOrNumber(source, pos, line) {
  const ch = source[pos];
  const isIdent = isIdentStart(ch);
  let cursor = pos + 1;
  while (cursor < source.length && (isIdent ? isIdentPart(source[cursor]) : isIdentPart(source[cursor]) || source[cursor] === '.')) {
    cursor++;
  }
  const type = isIdent ? 'ident' : 'number';
  return { token: { type, value: source.slice(pos, cursor), line }, pos: cursor };
}

function readPunctuation(source, pos, line) {
  const three = source.slice(pos, pos + 3);
  if (THREE_CHAR_PUNCT.has(three)) return { token: { type: 'punct', value: three, line }, pos: pos + 3 };
  const two = source.slice(pos, pos + 2);
  if (TWO_CHAR_PUNCT.has(two)) return { token: { type: 'punct', value: two, line }, pos: pos + 2 };
  return { token: { type: 'punct', value: source[pos], line }, pos: pos + 1 };
}

function readNextToken(source, state) {
  const ch = source[state.pos];
  if (ch === '\'' || ch === '"') return readQuotedString(source, state.pos, state.line);
  if (ch === '`') {
    const chunk = readTemplateChunk(source, state.pos + 1, state.line, state.templateBraces);
    const type = chunk.closed ? 'template' : 'template_head';
    return { token: { type, value: chunk.value, line: state.line }, pos: chunk.pos, line: chunk.line };
  }
  if (ch === '/' && canStartRegex(state.tokens)) return readRegexLiteral(source, state.pos, state.line);
  if (ch === '{') {
    if (state.templateBraces.length > 0) state.templateBraces[state.templateBraces.length - 1]++;
    return { token: { type: 'punct', value: '{', line: state.line }, pos: state.pos + 1 };
  }
  if (ch === '}' && state.templateBraces.length > 0) {
    const top = state.templateBraces.length - 1;
    if (state.templateBraces[top] === 0) {
      state.templateBraces.pop();
      const chunk = readTemplateChunk(source, state.pos + 1, state.line, state.templateBraces);
      const type = chunk.closed ? 'template_tail' : 'template_mid';
      return { token: { type, value: chunk.value, line: state.line }, pos: chunk.pos, line: chunk.line };
    }
    state.templateBraces[top]--;
    return { token: { type: 'punct', value: '}', line: state.line }, pos: state.pos + 1 };
  }
  if (isIdentStart(ch) || (ch >= '0' && ch <= '9')) return readWordOrNumber(source, state.pos, state.line);
  return readPunctuation(source, state.pos, state.line);
}

// Lightweight JS lexer skipping comments, strings, static template text, and regex literals
// while recursively lexing `${...}` interpolations so nested dynamic `import()` is preserved.
function tokenizeJs(source) {
  const state = { tokens: [], templateBraces: [], pos: 0, line: 1 };
  while (state.pos < source.length) {
    const ch = source[state.pos];
    const next = source[state.pos + 1];
    if (isWhitespace(ch)) {
      state.pos++;
      continue;
    }
    if (ch === '\n') {
      state.line++;
      state.pos++;
      continue;
    }
    if (ch === '/' && next === '/') {
      state.pos = skipLineComment(source, state.pos);
      continue;
    }
    if (ch === '/' && next === '*') {
      const skipped = skipBlockComment(source, state.pos, state.line);
      state.pos = skipped.pos;
      state.line = skipped.line;
      continue;
    }
    const result = readNextToken(source, state);
    state.tokens.push(result.token);
    state.pos = result.pos;
    if (result.line !== undefined) state.line = result.line;
  }
  return state.tokens;
}

function isPropertyAccess(tokens, idx) {
  if (idx === 0) return false;
  const prev = tokens[idx - 1];
  return prev.type === 'punct' && (prev.value === '.' || prev.value === '?.');
}

function readStaticLiteral(token) {
  if (!token) return null;
  return token.type === 'string' || token.type === 'template' ? token.value : null;
}

function readClosingBraceFrom(tokens, closeIdx) {
  if (tokens[closeIdx + 1]?.type !== 'ident' || tokens[closeIdx + 1].value !== 'from') return null;
  const spec = readStaticLiteral(tokens[closeIdx + 2]);
  return spec === null ? null : { spec, nextIdx: closeIdx + 2 };
}

function scanFromSpecifier(tokens, startIdx, stopOnOpenParen) {
  let braceDepth = 0;
  for (let idx = startIdx; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    const isStopPunct = tok.type === 'punct'
      && (tok.value === ';' || (braceDepth === 0 && (tok.value === ':' || tok.value === '=' || (stopOnOpenParen && tok.value === '('))));
    if (isStopPunct) return null;
    if (tok.type === 'punct' && tok.value === '{') {
      braceDepth++;
      continue;
    }
    if (tok.type === 'punct' && tok.value === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (stopOnOpenParen && braceDepth === 0) return readClosingBraceFrom(tokens, idx);
      continue;
    }
    if (braceDepth === 0 && tok.type === 'ident' && tok.value === 'from') {
      const spec = readStaticLiteral(tokens[idx + 1]);
      return spec === null ? null : { spec, nextIdx: idx + 1 };
    }
  }
  return null;
}

function isMethodDeclaration(tokens, openParenIdx) {
  let depth = 0;
  for (let idx = openParenIdx; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok.type !== 'punct') continue;
    if (tok.value === '(') depth++;
    else if (tok.value === ')') {
      depth--;
      if (depth === 0) {
        const after = tokens[idx + 1];
        return after?.type === 'punct' && after.value === '{';
      }
    }
  }
  return false;
}

function extractImportAt(tokens, idx) {
  const tok = tokens[idx];
  const next = tokens[idx + 1];
  if (!next || (next.type === 'punct' && next.value === '.')) return null;

  if (next.type === 'punct' && next.value === '(') {
    if (isMethodDeclaration(tokens, idx + 1)) return null;
    const lit = readStaticLiteral(tokens[idx + 2]);
    const afterArg = tokens[idx + 3];
    const isSimple = lit !== null && afterArg?.type === 'punct' && (afterArg.value === ')' || afterArg.value === ',');
    return isSimple
      ? { spec: lit, kind: 'dynamic', line: tok.line }
      : { spec: null, kind: 'dynamic-expr', line: tok.line };
  }

  if (next.type === 'punct' && (next.value === ':' || next.value === ',' || next.value === '}' || next.value === '=')) {
    return null;
  }

  const bareLit = readStaticLiteral(next);
  if (bareLit !== null) return { spec: bareLit, kind: 'static', line: tok.line };

  const validStarter = next.type === 'ident' || (next.type === 'punct' && (next.value === '{' || next.value === '*'));
  if (!validStarter) return null;

  const found = scanFromSpecifier(tokens, idx + 1, false);
  return found ? { spec: found.spec, kind: 'static', line: tok.line, nextIdx: found.nextIdx } : null;
}

function extractReExportAt(tokens, idx) {
  const next = tokens[idx + 1];
  if (!next || next.type !== 'punct' || (next.value !== '{' && next.value !== '*')) return null;
  const found = scanFromSpecifier(tokens, idx + 1, true);
  return found ? { spec: found.spec, kind: 're-export', line: tokens[idx].line, nextIdx: found.nextIdx } : null;
}

function extractMetaUrlAt(tokens, idx) {
  if (tokens[idx + 1]?.type !== 'ident' || tokens[idx + 1].value !== 'URL') return null;
  if (tokens[idx + 2]?.type !== 'punct' || tokens[idx + 2].value !== '(') return null;
  const firstLit = readStaticLiteral(tokens[idx + 3]);
  const comma = tokens[idx + 4];
  const isMetaUrl = META_URL_PARTS.every((part, offset) => {
    const partTok = tokens[idx + 5 + offset];
    const expectedType = offset % 2 === 1 ? 'punct' : 'ident';
    return partTok?.type === expectedType && partTok.value === part;
  });
  if (firstLit === null || comma?.type !== 'punct' || comma.value !== ',' || !isMetaUrl) return null;
  return { spec: firstLit, kind: 'meta-url', line: tokens[idx].line };
}

function extractImports(source) {
  const tokens = tokenizeJs(source);
  const out = [];
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok.type !== 'ident') continue;
    let match = null;
    if (tok.value === 'import' && !isPropertyAccess(tokens, idx)) match = extractImportAt(tokens, idx);
    else if (tok.value === 'export' && !isPropertyAccess(tokens, idx)) match = extractReExportAt(tokens, idx);
    else if (tok.value === 'new') match = extractMetaUrlAt(tokens, idx);
    if (!match) continue;
    out.push({ spec: match.spec, kind: match.kind, line: match.line });
    if (match.nextIdx !== undefined) idx = match.nextIdx;
  }
  return out;
}

function walkCodeFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkCodeFiles(full));
    else if (entry.isFile() && CODE_EXTENSIONS.has(extname(entry.name))) out.push(full);
  }
  return out.sort();
}

function toPosixRel(rootDir, absPath) {
  return relative(rootDir, absPath).split(sep).join('/');
}

function resolveRelativeSpec(fromFile, spec) {
  const cleanSpec = spec.split(/[?#]/)[0];
  const candidate = resolve(dirname(fromFile), cleanSpec);
  if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  for (const ext of RESOLVE_EXTENSIONS) {
    if (existsSync(candidate + ext) && statSync(candidate + ext).isFile()) return candidate + ext;
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    const indexFile = join(candidate, `index${ext}`);
    if (existsSync(indexFile) && statSync(indexFile).isFile()) return indexFile;
  }
  return candidate;
}

function buildImportGraph(rootDir, roots = ['bin', 'src']) {
  const files = roots.flatMap((dir) => walkCodeFiles(join(rootDir, dir))).sort();
  const edges = [];
  const dynamicExpressions = [];
  for (const file of files) {
    const fromRel = toPosixRel(rootDir, file);
    for (const item of extractImports(readFileSync(file, 'utf8'))) {
      if (item.kind === 'dynamic-expr') {
        dynamicExpressions.push({ from: fromRel, line: item.line });
        continue;
      }
      if (!item.spec.startsWith('.')) continue;
      const toRel = toPosixRel(rootDir, resolveRelativeSpec(file, item.spec));
      edges.push({ from: fromRel, to: toRel, spec: item.spec, kind: item.kind, line: item.line });
    }
  }
  return { files: files.map((file) => toPosixRel(rootDir, file)), edges, dynamicExpressions };
}

function buildAdjacency(nodes, edges, includeKinds) {
  const adj = new Map();
  for (const node of nodes) adj.set(node, []);
  for (const edge of edges) {
    if (!includeKinds.has(edge.kind)) continue;
    if (!adj.has(edge.from)) adj.set(edge.from, []);
    adj.get(edge.from).push(edge.to);
  }
  return adj;
}

function popSccIfRoot(frameNode, state, adj, cycles) {
  if (state.lowlink.get(frameNode) !== state.index.get(frameNode)) return;
  const component = [];
  let popped;
  do {
    popped = state.stack.pop();
    state.onStack.delete(popped);
    component.push(popped);
  } while (popped !== frameNode);
  if (component.length > 1) cycles.push(component.sort());
  else if ((adj.get(frameNode) ?? []).includes(frameNode)) cycles.push([frameNode]);
}

function pushTarjanNode(node, state, callStack) {
  state.index.set(node, state.nextIndex);
  state.lowlink.set(node, state.nextIndex);
  state.nextIndex++;
  state.stack.push(node);
  state.onStack.add(node);
  callStack.push({ node, neighborIdx: 0 });
}

function visitNeighbor(frame, nextNode, state, callStack) {
  if (!state.index.has(nextNode)) {
    pushTarjanNode(nextNode, state, callStack);
  } else if (state.onStack.has(nextNode)) {
    state.lowlink.set(frame.node, Math.min(state.lowlink.get(frame.node), state.index.get(nextNode)));
  }
}

// Iterative Tarjan SCC to avoid call-stack overflow on large dependency graphs.
function findCycles(nodes, edges, includeKinds) {
  const adj = buildAdjacency(nodes, edges, includeKinds);
  const state = { nextIndex: 0, index: new Map(), lowlink: new Map(), onStack: new Set(), stack: [] };
  const cycles = [];

  for (const start of adj.keys()) {
    if (state.index.has(start)) continue;
    const callStack = [];
    pushTarjanNode(start, state, callStack);
    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const neighbors = adj.get(frame.node) ?? [];
      if (frame.neighborIdx < neighbors.length) {
        visitNeighbor(frame, neighbors[frame.neighborIdx++], state, callStack);
        continue;
      }
      callStack.pop();
      if (callStack.length > 0) {
        const parent = callStack[callStack.length - 1].node;
        state.lowlink.set(parent, Math.min(state.lowlink.get(parent), state.lowlink.get(frame.node)));
      }
      popSccIfRoot(frame.node, state, adj, cycles);
    }
  }
  return cycles.sort((left, right) => left[0].localeCompare(right[0]));
}

function classifyLayer(relPath) {
  if (relPath.startsWith('bin/')) return 'bin';
  if (relPath.startsWith('src/console/')) return 'console';
  if (relPath.startsWith('src/runtime/')) return 'runtime';
  if (relPath.startsWith('src/daemon/')) return 'daemon';
  if (relPath.startsWith('src/commands/registry/')) return 'commands-registry';
  if (relPath.startsWith('src/commands/runner/')) return 'commands-runner';
  if (relPath.startsWith('src/commands/')) return 'commands';
  if (relPath.startsWith('src/services/views/')) return 'services-views';
  if (relPath.startsWith('src/services/')) return 'services';
  if (relPath.startsWith('src/adapter/')) return 'adapter';
  if (relPath.startsWith('src/infra/')) return 'infra';
  return 'other';
}

function checkLayerViolations(graph) {
  const violations = [];
  for (const edge of graph.edges) {
    // Allow non-JS manifest edge (bin/pdd.js reading package.json version).
    if (edge.to === 'package.json') continue;
    const fromLayer = classifyLayer(edge.from);
    const toLayer = classifyLayer(edge.to);
    if (fromLayer === 'commands-runner' && edge.to === 'src/commands/_runner.js') {
      violations.push({ ...edge, fromLayer, toLayer, rule: 'runner-no-facade-backedge' });
      continue;
    }
    const matchedException = LAYER_EXCEPTIONS.some(
      (ex) => (ex.fromLayer !== undefined ? ex.fromLayer === fromLayer : ex.from === edge.from)
        && ex.kind === edge.kind
        && ((ex.to !== undefined && ex.to === edge.to) || (ex.toLayer !== undefined && ex.toLayer === toLayer)),
    );
    if (matchedException) continue;
    const allowed = ALLOWED_LAYERS[fromLayer];
    if (!allowed || !allowed.includes(toLayer)) {
      violations.push({ ...edge, fromLayer, toLayer, rule: `layer:${fromLayer}->${toLayer}` });
    }
  }
  return violations;
}

export function runLayeringAudit(rootDir) {
  const startedAt = performance.now();
  const graph = buildImportGraph(rootDir);
  const violations = checkLayerViolations(graph);
  const staticCycles = findCycles(graph.files, graph.edges, STATIC_CYCLE_KINDS);
  const moduleCycles = findCycles(graph.files, graph.edges, MODULE_CYCLE_KINDS);
  const elapsedMs = Number((performance.now() - startedAt).toFixed(2));
  return { graph, violations, staticCycles, moduleCycles, elapsedMs };
}
