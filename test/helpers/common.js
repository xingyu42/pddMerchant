import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

export function makeMemoryStreams() {
  const stdoutChunks = [];
  const stderrChunks = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on('data', (chunk) => stdoutChunks.push(chunk.toString('utf8')));
  stderr.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')));
  return {
    streams: { stdout, stderr },
    readStdout: () => stdoutChunks.join(''),
    readStderr: () => stderrChunks.join(''),
  };
}

export function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function createTempDirRegistry(defaultPrefix = 'pdd-test-') {
  const dirs = [];
  return {
    makeTempDir(prefix = defaultPrefix) {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    makeTempPath(fileName, prefix = defaultPrefix) {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return join(dir, fileName);
    },
    cleanup() {
      while (dirs.length > 0) {
        rmSync(dirs.pop(), { recursive: true, force: true });
      }
    },
  };
}

export function snapshotFile(filePath) {
  if (!existsSync(filePath)) return null;
  const stat = lstatSync(filePath);
  return { mtimeMs: stat.mtimeMs, size: stat.size };
}

export function snapshotDir(dirPath) {
  if (!existsSync(dirPath)) return null;
  return readdirSync(dirPath).sort().map((name) => {
    const stat = lstatSync(join(dirPath, name));
    return { name, mtimeMs: stat.mtimeMs, size: stat.size };
  });
}

export async function invokeJsonCommand(run, opts, { createRuntime, defaultOpts = {}, assertEnvelope = false } = {}) {
  const { streams, readStdout } = makeMemoryStreams();
  const runtime = await createRuntime(streams);
  let envelope;
  try {
    envelope = await run({ json: true, ...defaultOpts, ...opts }, { runtime });
    assert.equal(runtime.outputSink.hasEmitted(), true);
  } finally {
    await runtime.closeAll();
  }
  const lines = readStdout().trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  if (assertEnvelope) assert.deepEqual(parsed, envelope);
  return parsed;
}
