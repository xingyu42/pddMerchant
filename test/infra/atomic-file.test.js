import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { writeFileAtomic } from '../../src/infra/atomic-file.js';

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'pdd-atomic-file-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('infra/atomic-file', () => {
  it('writes and overwrites target files via same-dir temp file + rename without leaving temp files', async () => {
    const dir = makeTempDir();
    const targetPath = join(dir, 'payload.json');

    assert.equal(await writeFileAtomic(targetPath, '{"step":1}\n'), targetPath);
    assert.equal(readFileSync(targetPath, 'utf8'), '{"step":1}\n');
    assert.deepEqual(readdirSync(dir), ['payload.json']);

    await writeFileAtomic(targetPath, '{"step":2}\n', { mode: 0o600 });
    assert.equal(readFileSync(targetPath, 'utf8'), '{"step":2}\n');
    assert.deepEqual(readdirSync(dir), ['payload.json']);
    if (process.platform !== 'win32') {
      assert.equal(statSync(targetPath).mode & 0o777, 0o600);
    }
  });

  it('cleans up temp files on rename error and never auto-creates missing parent directories', async () => {
    const dir = makeTempDir();
    const dirTarget = join(dir, 'existing-dir');
    mkdirSync(dirTarget);

    await assert.rejects(() => writeFileAtomic(dirTarget, 'content'));
    assert.deepEqual(readdirSync(dir), ['existing-dir']);

    const missingParentTarget = join(dir, 'missing-parent', 'out.json');
    await assert.rejects(() => writeFileAtomic(missingParentTarget, 'content'), { code: 'ENOENT' });
    assert.equal(existsSync(join(dir, 'missing-parent')), false);

    // Ensure regular sibling write unaffected by previous cleanup
    const regular = join(dir, 'sibling.json');
    writeFileSync(regular, 'old', 'utf8');
    await writeFileAtomic(regular, 'new');
    assert.equal(readFileSync(regular, 'utf8'), 'new');
  });
});
