import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import { normalizeJsonFilePath, readBoundedJsonFile } from '../../src/infra/json-file.js';

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'pdd-json-file-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('infra/json-file', () => {
  it('validates and trims non-empty .json file paths', () => {
    assert.deepEqual(normalizeJsonFilePath('  nested/data.JSON  '), {
      ok: true,
      reason: null,
      path: 'nested/data.JSON',
    });

    for (const missing of [undefined, null, '', '   ', 123]) {
      assert.deepEqual(normalizeJsonFilePath(missing), {
        ok: false,
        reason: 'missing_path',
        path: null,
      });
    }

    for (const badExt of ['file.txt', 'noext', '.json', 'dir/.json', 'file.json/', 'file.json\\']) {
      assert.deepEqual(normalizeJsonFilePath(badExt), {
        ok: false,
        reason: 'invalid_extension',
        path: null,
      });
    }
  });

  it('reads bounded UTF-8 JSON relative to cwd, strips BOM, and enforces maxBytes', async () => {
    const dir = makeTempDir();
    const okPath = join(dir, 'ok.json');
    writeFileSync(okPath, '\uFEFF{"a":1,"b":"ok"}', 'utf8');
    assert.deepEqual(await readBoundedJsonFile(' ok.json ', { cwd: dir }), { a: 1, b: 'ok' });

    const exactPath = join(dir, 'exact.json');
    const prefix = '{"v":"';
    const suffix = '"}';
    writeFileSync(exactPath, `${prefix}${'x'.repeat(128 - prefix.length - suffix.length)}${suffix}`, 'utf8');
    const exact = await readBoundedJsonFile('exact.json', { cwd: dir, maxBytes: 128 });
    assert.equal(exact.v.length, 128 - prefix.length - suffix.length);

    const tooBigPath = join(dir, 'big.json');
    writeFileSync(tooBigPath, `${prefix}${'x'.repeat(129 - prefix.length - suffix.length)}${suffix}`, 'utf8');
    await assert.rejects(
      readBoundedJsonFile('big.json', { cwd: dir, maxBytes: 128 }),
      (err) => err instanceof PddCliError
        && err.code === 'E_USAGE'
        && err.detail?.reason === 'file_too_large'
        && !JSON.stringify(err).includes(dir),
    );
  });

  it('maps missing files, directories, invalid UTF-8, and malformed JSON via mapError without leaking paths', async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, 'folder.json'));
    writeFileSync(join(dir, 'bad-utf8.json'), Buffer.from([0xff, 0xfe, 0x7b]));
    writeFileSync(join(dir, 'bad-json.json'), '{bad-secret');

    const mapError = (reason, meta) => new Error(`${reason}:${meta?.code ?? ''}`);

    await assert.rejects(
      readBoundedJsonFile('missing-secret.json', { cwd: dir, mapError }),
      (err) => err.message === 'io_error:ENOENT',
    );
    await assert.rejects(
      readBoundedJsonFile('folder.json', { cwd: dir, mapError }),
      (err) => err.message === 'not_regular_file:',
    );
    await assert.rejects(
      readBoundedJsonFile('bad-utf8.json', { cwd: dir, mapError }),
      (err) => err.message === 'invalid_utf8:',
    );
    await assert.rejects(
      readBoundedJsonFile('bad-json.json', { cwd: dir, mapError }),
      (err) => err.message === 'invalid_json:',
    );

    await assert.rejects(
      readBoundedJsonFile('missing-secret.json', { cwd: dir }),
      (err) => err instanceof PddCliError
        && err.code === 'E_USAGE'
        && err.exitCode === ExitCodes.USAGE
        && !JSON.stringify(err).includes('missing-secret'),
    );
  });
});
