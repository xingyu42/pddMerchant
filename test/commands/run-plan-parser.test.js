import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, it, vi } from 'vitest';
import { Command } from 'commander';
import { withCommand } from '../../src/commands/_runner.js';
import { resolveCommandHandler } from '../../src/commands/lazy-command.js';
import { registerCommands, mergeCommandOptions } from '../../src/commands/registry/index.js';
import { RUN_SCHEDULE_CATEGORIES, loadExecutionPlan } from '../../src/commands/run-plan.js';
import { ExitCodes } from '../../src/infra/errors.js';
import { discoverRegisteredCommands } from '../helpers/registered-commands.js';

const tempDirs = [];

function writeTempPlan(content, filename = 'plan.json') {
  const dir = mkdtempSync(join(tmpdir(), 'pdd-run-plan-'));
  tempDirs.push(dir);
  const filePath = join(dir, filename);
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('unified command registry and spec exposure', () => {
  it('exposes a read-only frozen spec property on withCommand handlers', () => {
    const handler = withCommand({
      name: 'orders.sample',
      needsAuth: true,
      needsMall: 'switch',
      allowAllAccounts: false,
      async run() {
        return { headline: ['ok'] };
      },
    });

    assert.equal(handler.spec.name, 'orders.sample');
    assert.equal(handler.spec.lifecycle, 'merchant');
    assert.equal(handler.spec.needsAuth, true);
    assert.equal(handler.spec.needsMall, 'switch');
    assert.equal(handler.spec.allowAllAccounts, false);
    assert.equal(handler.spec.allowInRun, true);
    assert.equal(handler.spec.runExclusive, true);
    assert.equal(handler.spec.runSharedPage, false);
    assert.equal(typeof handler.spec.run, 'function');
    assert.equal(Object.isFrozen(handler.spec), true);

    const descriptor = Object.getOwnPropertyDescriptor(handler, 'spec');
    assert.equal(descriptor.writable, false);
    assert.equal(descriptor.configurable, false);
    assert.throws(() => { handler.spec = {}; }, TypeError);
  });

  it('validates and normalizes pdd run scheduling flags directly on withCommand specs', () => {
    const defaultRead = withCommand({ name: 'sample.read', needsAuth: true, async run() { return {}; } });
    assert.equal(defaultRead.spec.allowInRun, true);
    assert.equal(defaultRead.spec.runExclusive, false);
    assert.equal(defaultRead.spec.runSharedPage, true);

    const isolatedRead = withCommand({ name: 'sample.isolated', needsAuth: true, runSharedPage: false, async run() { return {}; } });
    assert.equal(isolatedRead.spec.runExclusive, false);
    assert.equal(isolatedRead.spec.runSharedPage, false);

    const exclusiveRead = withCommand({ name: 'sample.exclusive', needsAuth: true, runExclusive: true, async run() { return {}; } });
    assert.equal(exclusiveRead.spec.runExclusive, true);
    assert.equal(exclusiveRead.spec.runSharedPage, false);

    const excluded = withCommand({ name: 'sample.excluded', needsAuth: true, allowInRun: false, async run() { return {}; } });
    assert.equal(excluded.spec.allowInRun, false);
    assert.equal(excluded.spec.runExclusive, false);
    assert.equal(excluded.spec.runSharedPage, false);

    const invalidSpecs = [
      { name: 'bad.local', lifecycle: 'local', allowInRun: true, run() {} },
      { name: 'bad.local.flag', lifecycle: 'local', runExclusive: true, run() {} },
      { name: 'bad.maint', lifecycle: 'maintenance', allowInRun: true, run() {} },
      { name: 'bad.unauth', needsAuth: false, allowInRun: true, run() {} },
      { name: 'bad.conflict', needsAuth: true, runExclusive: true, runSharedPage: true, run() {} },
      { name: 'bad.write.conc', needsAuth: true, allowAllAccounts: false, runExclusive: false, run() {} },
      { name: 'bad.write.share', needsAuth: true, allowAllAccounts: false, runSharedPage: true, run() {} },
      { name: 'bad.excl.flag', needsAuth: true, allowInRun: false, runExclusive: true, run() {} },
      { name: 'bad.type', needsAuth: true, runExclusive: 'yes', run() {} },
    ];
    for (const bad of invalidSpecs) {
      assert.throws(() => withCommand(bad), { code: 'E_CONFIG_INVALID' }, bad.name);
    }
  });

  it('registers the exact command set discovered from domain registrars with specs attached', async () => {
    const captured = new Map();
    const program = new Command();
    registerCommands(program, (cmd, commandName, runFn) => {
      captured.set(commandName, { cmd, runFn });
    });

    const discovered = await discoverRegisteredCommands();
    assert.deepEqual([...captured.keys()].sort(), [...discovered].sort());
    assert.equal(captured.has('run'), true);

    const withoutRun = new Map();
    registerCommands(new Command(), (cmd, commandName, runFn) => {
      withoutRun.set(commandName, { cmd, runFn });
    }, { includeRun: false });
    assert.equal(withoutRun.has('run'), false);
    assert.equal(withoutRun.size, captured.size - 1);

    for (const [name, { runFn }] of captured.entries()) {
      const handler = await resolveCommandHandler(runFn);
      assert.ok(handler?.spec, `${name} handler must expose .spec`);
      assert.equal(typeof handler.spec.run, 'function', `${name} spec.run must be a function`);
      assert.equal(Object.isFrozen(handler.spec), true, `${name} spec must be frozen`);
    }
  });

  it('normalizes global and subcommand options via mergeCommandOptions', async () => {
    const program = new Command();
    program
      .option('--json')
      .option('--no-color')
      .option('--timeout <ms>', 'timeout', (value) => Number(value))
      .option('--mall <id>')
      .option('--headed')
      .option('--verbose')
      .option('--account <slug>')
      .option('--all-accounts');

    let parsedOpts = null;
    program
      .command('orders')
      .command('list')
      .option('--size <n>', 'size', (value) => Number(value), 20)
      .action(function action(_options, cmd) {
        parsedOpts = mergeCommandOptions(cmd);
      });

    await program.parseAsync([
      '--json', '--no-color', '--timeout', '15000', '--mall', '900001',
      '--account', 'shop-a', 'orders', 'list', '--size', '5',
    ], { from: 'user' });

    assert.deepEqual(parsedOpts, {
      size: 5,
      json: true,
      noColor: true,
      timeout: 15000,
      timeoutMs: 15000,
      mall: '900001',
      headed: false,
      verbose: false,
      qr: false,
      account: 'shop-a',
      allAccounts: false,
      consumer: false,
    });
  });
});

describe('execution plan loading and Commander-isolated parsing', () => {
  it('parses shorthand dotted command names with default concurrency and disambiguated duplicate ids', async () => {
    const plan = await loadExecutionPlan({
      commands: ['orders.list', 'diagnose.traffic', 'orders.list'],
    });

    assert.equal(plan.concurrency, 3);
    assert.equal(plan.hasWrites, false);
    assert.deepEqual(
      plan.queries.map(({ index, id, command }) => ({ index, id, command })),
      [
        { index: 0, id: 'orders.list#1', command: 'orders.list' },
        { index: 1, id: 'diagnose.traffic', command: 'diagnose.traffic' },
        { index: 2, id: 'orders.list#2', command: 'orders.list' },
      ],
    );
    assert.equal(plan.queries[0].opts.size, 20);
    assert.equal(plan.queries[0].opts.status, 'all');
    assert.equal(plan.queries[1].opts.days, 30);
    assert.equal(plan.queries[0].spec.name, 'orders.list');
    assert.equal(typeof plan.queries[0].spec.run, 'function');
  });

  it('loads structured JSON plans from file (object form) and stdin (array form) with CLI concurrency precedence', async () => {
    const planFile = writeTempPlan(JSON.stringify({
      concurrency: 3,
      queries: [
        { id: 'pending', command: 'orders.list', args: ['--status', 'pending_ship', '--size', '10'], mall: '900001' },
        { argv: ['goods', 'list', '--low-stock', '5', '--mall', '900002'] },
        { argv: ['promo.roi', '--by', 'sku', '--include-inactive'] },
      ],
    }));

    const fromFile = await loadExecutionPlan({ plan: planFile });
    assert.equal(fromFile.concurrency, 3);
    assert.deepEqual(fromFile.queries.map((q) => q.id), ['pending', 'goods.list', 'promo.roi']);
    assert.equal(fromFile.queries[0].opts.status, 'pending_ship');
    assert.equal(fromFile.queries[0].opts.size, 10);
    assert.equal(fromFile.queries[0].mall, '900001');
    assert.equal(fromFile.queries[0].opts.mall, '900001');
    assert.equal(fromFile.queries[1].opts.lowStock, 5);
    assert.equal(fromFile.queries[1].mall, '900002');
    assert.equal(fromFile.queries[2].opts.by, 'sku');
    assert.equal(fromFile.queries[2].opts.includeInactive, true);

    const cliOverride = await loadExecutionPlan({ plan: planFile, concurrency: 4 });
    assert.equal(cliOverride.concurrency, 4);

    const stdinPlan = await loadExecutionPlan(
      { plan: '-' },
      { stdin: Readable.from(['\uFEFF', JSON.stringify([{ command: 'orders.detail', args: ['--sn', 'ORD-100', '--with-track'] }])]) },
    );
    assert.equal(stdinPlan.concurrency, 3);
    assert.equal(stdinPlan.queries.length, 1);
    assert.equal(stdinPlan.queries[0].id, 'orders.detail');
    assert.equal(stdinPlan.queries[0].opts.sn, 'ORD-100');
    assert.equal(stdinPlan.queries[0].opts.withTrack, true);
  });

  it('isolates stateful accumulator parsers across queries in the same plan', async () => {
    const planFile = writeTempPlan(JSON.stringify([
      { id: 'r1', command: 'goods.receipt', args: ['--goods-id', '101', '--goods-id', '102,101'] },
      { id: 'r2', command: 'goods.receipt', args: ['--goods-id', '203'] },
      { id: 'r3', command: 'goods.receipt' },
    ]));

    const plan = await loadExecutionPlan({ plan: planFile });
    assert.deepEqual(plan.queries[0].opts.goodsId, ['101', '102']);
    assert.deepEqual(plan.queries[1].opts.goodsId, ['203']);
    assert.equal(plan.queries[2].opts.goodsId, undefined);
  });

  it('reuses Commander choices, conflicts, requiredOption, argParsers, and preAction hooks silently as E_USAGE', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    const badQueries = [
      { command: 'orders.detail' },
      { command: 'promo.roi', args: ['--by', 'invalid_dim'] },
      { command: 'goods.reviews', args: ['--all', '--min-length', '5'] },
      { command: 'orders.list', args: ['--size', '0'] },
      { command: 'orders.after-sales', args: ['--until', '2026-01-10'] },
      { command: 'orders.after-sales', args: ['--since', '2026-01-10', '--until', '2026-01-01'] },
      { command: 'orders.after-sales', args: ['--max-track-fetches', '5'] },
      { command: 'orders.after-sales', args: ['--days', '7', '--since', '2026-01-01'] },
      { command: 'orders.list', args: ['unexpected-positional'] },
    ];

    for (const entry of badQueries) {
      await assert.rejects(
        loadExecutionPlan({ plan: '-' }, { stdin: Readable.from([JSON.stringify([entry])]) }),
        (err) => err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
        `expected E_USAGE for ${JSON.stringify(entry)}`,
      );
    }

    assert.equal(stdoutSpy.mock.calls.length, 0);
    assert.equal(stderrSpy.mock.calls.length, 0);
  });

  it('enforces plan bounds, id uniqueness, mall conflict, concurrency bounds, and valid JSON/file inputs', async () => {
    const fifty = Array.from({ length: 50 }, (_, idx) => ({ id: `q${idx}`, command: 'orders.list' }));
    const okFifty = await loadExecutionPlan({ plan: '-' }, { stdin: Readable.from([JSON.stringify(fifty)]) });
    assert.equal(okFifty.queries.length, 50);

    const fiftyOne = Array.from({ length: 51 }, () => ({ command: 'orders.list' }));
    const planFile = writeTempPlan(JSON.stringify([{ command: 'orders.list' }]));

    const invalidInputs = [
      [{ commands: [] }, undefined],
      [{ commands: ['orders.list'], plan: planFile }, undefined],
      [{ plan: '-' }, { stdin: Readable.from(['']) }],
      [{ plan: '-' }, { stdin: Readable.from(['{not-json']) }],
      [{ plan: '-' }, { stdin: Readable.from(['[]']) }],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify({ queries: [] })]) }],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify(fiftyOne)]) }],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify({ concurrency: 0, queries: [{ command: 'orders.list' }] })]) }],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify({ concurrency: 5, queries: [{ command: 'orders.list' }] })]) }],
      [{ commands: ['orders.list'], concurrency: 5 }, undefined],
      [{ commands: ['orders.list'], concurrency: 1.5 }, undefined],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify([{ id: '  ', command: 'orders.list' }])]) }],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify([{ id: 'dup', command: 'orders.list' }, { id: 'dup', command: 'goods.list' }])]) }],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify([{ id: 'orders.list', command: 'goods.list' }, { command: 'orders.list' }])]) }],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify([{ command: 'orders.list', args: ['--mall', '1'], mall: '2' }])]) }],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify([{ command: 'orders.list', argv: ['orders', 'list'] }])]) }],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify([{ argv: ['orders', 'list'], args: ['--size', '1'] }])]) }],
      [{ plan: '-' }, { stdin: Readable.from([JSON.stringify([{ command: 'orders.list', args: [123] }])]) }],
      [{ plan: join(tmpdir(), 'definitely-missing-pdd-plan-xyz.json') }, undefined],
    ];

    for (const [input, io] of invalidInputs) {
      await assert.rejects(
        loadExecutionPlan(input, io),
        (err) => err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
        `expected E_USAGE for ${JSON.stringify(input)}`,
      );
    }
  });
});

describe('eligibility rejection and scheduling policy classification', () => {
  it('rejects top-level --headed, nested run, unknown commands, and forbidden sub-query global flags', async () => {
    await assert.rejects(
      loadExecutionPlan({ commands: ['orders.list'], headed: true }),
      (err) => err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
    );

    const rejectedEntries = [
      { command: 'run' },
      { argv: ['run', 'orders.list'] },
      { command: 'orders.nonexistent' },
      { argv: ['nonexistent', 'cmd'] },
      { argv: ['orders'] },
      { command: 'orders.list', args: ['--account', 'shop-a'] },
      { command: 'orders.list', args: ['--all-accounts'] },
      { command: 'orders.list', args: ['--headed'] },
      { command: 'orders.list', args: ['--json'] },
      { command: 'orders.list', args: ['--timeout', '5000'] },
      { command: 'orders.list', args: ['--consumer-account', 'u1'] },
      { command: 'orders.list', args: ['--verbose'] },
      { command: 'orders.list', args: ['--no-color'] },
      { command: 'orders.list', args: ['--help'] },
      { command: 'orders.list', args: ['-h'] },
    ];

    for (const entry of rejectedEntries) {
      await assert.rejects(
        loadExecutionPlan({ plan: '-' }, { stdin: Readable.from([JSON.stringify([entry])]) }),
        (err) => err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
        `expected E_USAGE for ${JSON.stringify(entry)}`,
      );
    }
  });

  it('rejects goods.publish and every local and maintenance command', async () => {
    const excludedQueries = [
      { command: 'goods.publish', args: ['--url', 'https://mobile.yangkeduo.com/goods.html?goods_id=101'] },
      { argv: ['goods', 'publish', '--url', '101'] },
      { command: 'login' },
      { command: 'doctor' },
      { command: 'account.list' },
      { command: 'account.remove', args: ['--slug', 'shop-a'] },
      { command: 'account.default', args: ['--slug', 'shop-a'] },
      { command: 'goods.cost.list' },
      { command: 'goods.cost.set', args: ['--goods-id', '1', '--purchase-yuan', '1', '--packaging-yuan', '1', '--courier-yuan', '1'] },
      { command: 'goods.cost.remove', args: ['--goods-id', '1'] },
      { command: 'goods.cost.import', args: ['costs.json'] },
      { command: 'daemon.start' },
      { command: 'daemon.stop' },
      { command: 'daemon.restart' },
      { command: 'daemon.status' },
      { command: 'daemon.run' },
      { command: 'daemon.link' },
      { command: 'config.show' },
      { command: 'config.set', args: ['logLevel', 'debug'] },
      { command: 'config.unset', args: ['logLevel'] },
      { command: 'config.validate' },
    ];

    for (const entry of excludedQueries) {
      await assert.rejects(
        loadExecutionPlan({ plan: '-' }, { stdin: Readable.from([JSON.stringify([entry])]) }),
        (err) => err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
        `expected E_USAGE for excluded command ${JSON.stringify(entry)}`,
      );
    }
  });

  it('rejects --all-accounts when any write command is present, but allows read-only plans', async () => {
    const readPlan = await loadExecutionPlan({
      commands: ['orders.list', 'diagnose.shop', 'shops.list'],
      allAccounts: true,
    });
    assert.equal(readPlan.hasWrites, false);
    assert.equal(readPlan.queries.length, 3);

    const writeEntries = [
      { command: 'goods.update.status', args: ['--goods-id', '101', '--status', 'onsale'] },
      { command: 'goods.update.price', args: ['--goods-id', '101', '--sku-id', '10001', '--price-yuan', '19.9', '--single-price-yuan', '29.9'] },
      { command: 'goods.update.stock', args: ['--goods-id', '101', '--quantity', '10'] },
      { command: 'goods.update.title', args: ['--goods-id', '101', '--title', 'New Title'] },
      { command: 'goods.update.batch', args: ['--changes', '[{"goods_id":101,"field":"stock","value":5}]'] },
    ];

    for (const writeEntry of writeEntries) {
      await assert.rejects(
        loadExecutionPlan(
          { plan: '-', allAccounts: true },
          { stdin: Readable.from([JSON.stringify([{ command: 'orders.list' }, writeEntry])]) },
        ),
        (err) => err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
        `expected --all-accounts rejection for ${writeEntry.command}`,
      );
    }
  });

  it('classifies every eligible command into its exact scheduling policy', async () => {
    const entries = [
      { command: 'orders.list' },
      { command: 'orders.detail', args: ['--sn', 'ORD-1'] },
      { command: 'orders.stats' },
      { command: 'orders.after-sales' },
      { command: 'goods.list' },
      { command: 'goods.profit' },
      { command: 'goods.receipt' },
      { command: 'goods.reviews' },
      { command: 'goods.traffic' },
      { command: 'goods.templates' },
      { command: 'promo.roi' },
      { command: 'diagnose.traffic' },
      { command: 'diagnose.customer-service' },
      { command: 'diagnose.reviews' },
      { command: 'diagnose.experience' },
      { command: 'diagnose.after-sales' },
      { command: 'diagnose.shop' },
      { command: 'goods.segment' },
      { command: 'shops.list' },
      { command: 'goods.update.status', args: ['--goods-id', '101', '--status', 'onsale'] },
      { command: 'goods.update.price', args: ['--goods-id', '101', '--sku-id', '10001', '--price-yuan', '19.9', '--single-price-yuan', '29.9'] },
      { command: 'goods.update.stock', args: ['--goods-id', '101', '--quantity', '10'] },
      { command: 'goods.update.title', args: ['--goods-id', '101', '--title', 'Title'] },
      { command: 'goods.update.batch', args: ['--changes', '[{"goods_id":101,"field":"stock","value":5}]'] },
    ];

    const plan = await loadExecutionPlan(
      { plan: '-' },
      { stdin: Readable.from([JSON.stringify(entries)]) },
    );

    assert.equal(plan.hasWrites, true);
    const byCommand = new Map(plan.queries.map((q) => [q.command, q.schedule]));

    const sharedConcurrentReads = [
      'orders.list', 'orders.detail', 'orders.stats', 'orders.after-sales',
      'goods.list', 'goods.receipt', 'goods.reviews', 'goods.templates',
      'goods.profit', 'goods.traffic', 'goods.segment', 'promo.roi',
      'diagnose.shop', 'diagnose.traffic', 'diagnose.customer-service', 'diagnose.reviews', 'diagnose.experience', 'diagnose.after-sales',
    ];
    for (const cmd of sharedConcurrentReads) {
      assert.deepEqual(byCommand.get(cmd), {
        category: RUN_SCHEDULE_CATEGORIES.CONCURRENT_READ,
        exclusive: false,
        mutating: false,
        sharedPage: true,
      }, cmd);
    }

    assert.deepEqual(byCommand.get('shops.list'), {
      category: RUN_SCHEDULE_CATEGORIES.EXCLUSIVE_READ,
      exclusive: true,
      mutating: false,
      sharedPage: false,
    });

    for (const cmd of [
      'goods.update.status', 'goods.update.price', 'goods.update.stock', 'goods.update.title', 'goods.update.batch',
    ]) {
      assert.deepEqual(byCommand.get(cmd), {
        category: RUN_SCHEDULE_CATEGORIES.WRITE,
        exclusive: true,
        mutating: true,
        sharedPage: false,
      }, cmd);
    }
  });

  it('rejects invalid goods.update.price and goods.update.batch payloads during plan preflight', async () => {
    const invalidEntries = [
      { command: 'goods.update.price', args: ['--goods-id', '101', '--sku-id', '10001', '--price-yuan', '29.9', '--single-price-yuan', '30.8'] },
      { command: 'goods.update.price', args: ['--goods-id', '101', '--sku-id', '10001', '--price-yuan', '29.9', '--single-price-yuan', '39.9', '--market-price-yuan', '39.9'] },
      { command: 'goods.update.price', args: ['--goods-id', '101', '--sku-id', '10001', '--price-yuan', '29.999', '--single-price-yuan', '39.9'] },
      { command: 'goods.update.batch', args: ['--changes', '[{"goods_id":101,"field":"price_yuan","value":29.9,"sku_id":"10001","single_price_yuan":30.8}]'] },
      { command: 'goods.update.batch', args: ['--changes', '[{"goods_id":101,"field":"price_yuan","value":29.9,"sku_id":"10001","single_price_yuan":39.9},{"goods_id":101,"field":"price_yuan","value":30,"sku_id":"10001","single_price_yuan":40}]'] },
      { command: 'goods.update.batch', args: ['--changes', '[{"goods_id":101,"field":"price_yuan","value":29.9,"sku_id":"10001","single_price_yuan":39.9,"market_price_yuan":50},{"goods_id":101,"field":"price_yuan","value":30,"sku_id":"10002","single_price_yuan":40}]'] },
    ];

    for (const invalidEntry of invalidEntries) {
      await assert.rejects(
        loadExecutionPlan(
          { plan: '-' },
          { stdin: Readable.from([JSON.stringify([
            { command: 'goods.update.status', args: ['--goods-id', '102', '--status', 'offline', '--confirm'] },
            invalidEntry,
          ])]) },
        ),
        (err) => err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
        `expected preflight E_USAGE for ${invalidEntry.command} ${invalidEntry.args.join(' ')}`,
      );
    }
  });
});
