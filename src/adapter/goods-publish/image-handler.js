import { mkdirSync, rmSync, createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { throwIfAborted } from '../../infra/abort.js';

const ALLOWED_DOMAIN = 'pddpic.com';

function isAllowedUrl(urlStr) {
  try {
    const { hostname } = new URL(urlStr);
    return hostname === ALLOWED_DOMAIN || hostname.endsWith(`.${ALLOWED_DOMAIN}`);
  } catch {
    return false;
  }
}

function isAbortError(err, signal) {
  return Boolean(signal?.aborted) || err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
}

function cleanupDir(tmpDir) {
  rmSync(tmpDir, { recursive: true, force: true });
}

export async function downloadImagesToTemp(urls, { signal } = {}) {
  throwIfAborted(signal);
  const warnings = [];
  const tmpDir = join(tmpdir(), `pdd-img-${randomUUID().slice(0, 8)}`);
  mkdirSync(tmpDir, { recursive: true });

  const filePaths = [];

  try {
    for (let i = 0; i < urls.length; i++) {
      throwIfAborted(signal);
      const url = urls[i];

      if (!isAllowedUrl(url)) {
        warnings.push(`image_url_not_allowed:${i}`);
        continue;
      }

      const destPath = join(tmpDir, `${i}.jpg`);
      try {
        const response = await fetch(url, { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await pipeline(Readable.fromWeb(response.body), createWriteStream(destPath), { signal });
        throwIfAborted(signal);
        filePaths.push(destPath);
      } catch (err) {
        if (isAbortError(err, signal)) {
          throwIfAborted(signal);
          throw err;
        }
        warnings.push(`image_download_failed:${i}`);
      }
    }
  } catch (err) {
    cleanupDir(tmpDir);
    throw err;
  }

  return {
    filePaths,
    tmpDir,
    warnings,
    cleanup() {
      cleanupDir(tmpDir);
    },
  };
}
