import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'vitest';
import { runLayeringAudit } from './helpers/import-graph.js';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const tempDirs = [];

function createTempRepo(files) {
  const root = mkdtempSync(join(tmpdir(), 'pdd-layering-'));
  tempDirs.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(root, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
  }
  return root;
}

function formatViolations(violations) {
  return violations.map((item) => `${item.from}:${item.line} [${item.kind}] -> ${item.to} (${item.rule})`).join('\n');
}

function formatCycles(cycles) {
  return cycles.map((cycle) => cycle.join(' <-> ')).join('\n');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('ESM layering guard (live repo)', () => {
  const audit = runLayeringAudit(REPO_ROOT);

  it('scans a non-vacuous set of source files and relative edges', () => {
    assert.ok(audit.graph.files.length >= 100, `expected >=100 files, got ${audit.graph.files.length}`);
    assert.ok(audit.graph.edges.length >= 300, `expected >=300 relative edges, got ${audit.graph.edges.length}`);
  });

  it('has no disallowed cross-layer edges or runner facade back-edges', () => {
    assert.deepEqual(audit.violations, [], `Layer violations:\n${formatViolations(audit.violations)}`);
  });

  it('has no static, re-export, or dynamic ESM SCC cycles', () => {
    assert.deepEqual(audit.staticCycles, [], `Static/re-export cycles:\n${formatCycles(audit.staticCycles)}`);
    assert.deepEqual(audit.moduleCycles, [], `Module cycles:\n${formatCycles(audit.moduleCycles)}`);
  });

  it('has no unresolved dynamic import() expressions', () => {
    const found = audit.graph.dynamicExpressions.map((item) => `${item.from}:${item.line}`).join('\n');
    assert.deepEqual(audit.graph.dynamicExpressions, [], `Unresolved dynamic import():\n${found}`);
  });
});

describe('ESM layering guard (synthetic detection)', () => {
  it('catches reverse static imports and runner facade back-edges', () => {
    const root = createTempRepo({
      'src/infra/bad.js': "import '../adapter/x.js';\n",
      'src/adapter/x.js': "import { run } from '../services/s.js';\nexport { run };\n",
      'src/services/s.js': "import cmd from '../commands/c.js';\nexport const run = () => cmd;\n",
      'src/commands/c.js': "import '../adapter/x.js';\nexport default 1;\n",
      'src/commands/_runner.js': 'export const withCommand = () => {};\n',
      'src/commands/runner/back.js': "import { withCommand } from '../_runner.js';\nexport { withCommand };\n",
    });
    const audit = runLayeringAudit(root);
    assert.deepEqual(
      audit.violations.map((item) => item.rule).sort(),
      [
        'layer:adapter->services',
        'layer:commands->adapter',
        'layer:infra->adapter',
        'layer:services->commands',
        'runner-no-facade-backedge',
      ],
    );
  });

  it('catches reverse re-exports (named multi-line, star, and namespace)', () => {
    const root = createTempRepo({
      'src/adapter/target.js': 'export const a = 1;\nexport const b = 2;\n',
      'src/infra/named.js': "export {\n  a,\n  b as c,\n} from '../adapter/target.js';\n",
      'src/infra/star.js': "export * from '../adapter/target.js';\n",
      'src/infra/ns.js': "export * as target from '../adapter/target.js';\n",
    });
    const audit = runLayeringAudit(root);
    assert.equal(audit.violations.length, 3);
    assert.ok(audit.violations.every((item) => item.kind === 're-export' && item.rule === 'layer:infra->adapter'));
  });

  it('catches reverse dynamic imports and flags non-literal import expressions', () => {
    const root = createTempRepo({
      'src/adapter/target.js': 'export const value = 1;\n',
      'src/infra/space.js': "export const load = () => import ('../adapter/target.js');\n",
      'src/infra/multiline.js': "export const load = () => import(\n  /* comment */\n  '../adapter/target.js'\n);\n",
      'src/infra/template.js': "export const load = async () => `x:${await import('../adapter/target.js')}`;\n",
      'src/infra/with-attr.js': "export const load = () => import('../adapter/target.js', { with: { type: 'json' } });\n",
      'src/infra/in-block.js': "export function load(ok) { if (ok) { import('../adapter/target.js'); } }\n",
      'src/infra/in-cond.js': "export function load() { if (import('../adapter/target.js')) { return true; } return false; }\n",
      'src/infra/expr.js': 'export const load = (name) => import(`./plugins/${name}.js`);\n',
    });
    const audit = runLayeringAudit(root);
    assert.equal(audit.violations.length, 6);
    assert.ok(audit.violations.every((item) => item.kind === 'dynamic' && item.rule === 'layer:infra->adapter'));
    assert.deepEqual(audit.graph.dynamicExpressions, [{ from: 'src/infra/expr.js', line: 1 }]);
  });

  it('enforces exact file-level exceptions for commands, runtime, bin, and views', () => {
    const root = createTempRepo({
      'src/daemon/run.js': 'export const runDaemon = () => {};\n',
      'src/daemon/routes.js': 'export const routesForMode = () => [];\n',
      'src/services/operating-report.js': 'export const defineReport = () => ({});\n',
      'src/services/auth.js': 'export const checkAuth = () => {};\n',
      'src/commands/lazy-command.js': 'export const lazyCommand = (fn) => fn;\n',
      'src/commands/login.js': "import '../daemon/routes.js';\nexport const run = () => {};\n",
      'src/commands/daemon.js': "import '../daemon/run.js';\nexport const start = () => {};\n",
      'src/runtime/daemon-runtime.js': "import '../daemon/routes.js';\nexport const create = () => {};\n",
      'src/runtime/command-runtime.js': "import '../daemon/run.js';\nexport const create = () => {};\n",
      'src/services/views/ok.js': "import '../operating-report.js';\nexport const ok = true;\n",
      'src/services/views/promo.js': "import '../auth.js';\nexport const bad = true;\n",
      'bin/pdd.js': "export const load = () => [import('../src/commands/lazy-command.js'), import('../src/commands/login.js')];\n",
    });
    const audit = runLayeringAudit(root);
    assert.deepEqual(
      audit.violations.map((item) => `${item.from}->${item.to} (${item.rule})`).sort(),
      [
        'bin/pdd.js->src/commands/login.js (layer:bin->commands)',
        'src/commands/login.js->src/daemon/routes.js (layer:commands->daemon)',
        'src/runtime/command-runtime.js->src/daemon/run.js (layer:runtime->daemon)',
        'src/services/views/promo.js->src/services/auth.js (layer:services-views->services)',
      ],
    );
  });

  it('detects 2-file, 3-file, and dynamic ESM SCC cycles', () => {
    const root = createTempRepo({
      'src/infra/a.js': "import { b } from './b.js';\nexport const a = b;\n",
      'src/infra/b.js': "export { a } from './a.js';\nexport const b = 1;\n",
      'src/services/x.js': "import './y.js';\n",
      'src/services/y.js': "export * from './z.js';\n",
      'src/services/z.js': "import './x.js';\n",
      'src/adapter/p.js': "export const load = () => import('./q.js');\n",
      'src/adapter/q.js': "import './p.js';\n",
    });
    const audit = runLayeringAudit(root);
    assert.deepEqual(audit.staticCycles, [
      ['src/infra/a.js', 'src/infra/b.js'],
      ['src/services/x.js', 'src/services/y.js', 'src/services/z.js'],
    ]);
    assert.deepEqual(audit.moduleCycles, [
      ['src/adapter/p.js', 'src/adapter/q.js'],
      ['src/infra/a.js', 'src/infra/b.js'],
      ['src/services/x.js', 'src/services/y.js', 'src/services/z.js'],
    ]);
  });

  it('ignores fake imports in comments, strings, templates, regexes, keys, and property calls', () => {
    const root = createTempRepo({
      'src/infra/clean.js': [
        "// import '../adapter/ghost.js';",
        "/* export * from '../adapter/ghost.js'; import('../adapter/ghost.js'); */",
        "const single = \"import '../adapter/ghost.js'\";",
        "const dbl = 'import(\"../adapter/ghost.js\")';",
        "const tpl = `import { x } from '../adapter/ghost.js'`;",
        "const re = /import\\s+'..\\/adapter\\/ghost.js'/g;",
        'const ratio = 10 / 2;',
        "const obj = { import: 1, from: '../adapter/ghost.js' };",
        "const call = (loader) => loader.import('../adapter/ghost.js') && loader?.import('../adapter/ghost.js');",
        'const reader = { import(data) { return data; } };',
        'class Box { async import(item) { return item; } }',
        'export { single, dbl, tpl, re, ratio, obj, call, reader, Box };',
      ].join('\n'),
    });
    const audit = runLayeringAudit(root);
    assert.deepEqual(audit.graph.edges, []);
    assert.deepEqual(audit.graph.dynamicExpressions, []);
    assert.deepEqual(audit.violations, []);
    assert.deepEqual(audit.moduleCycles, []);
  });
});
