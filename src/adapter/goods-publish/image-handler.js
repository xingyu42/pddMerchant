import { mkdirSync, rmSync, createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const ALLOWED_DOMAIN = 'pddpic.com';

function isAllowedUrl(urlStr) {
  try {
    const { hostname } = new URL(urlStr);
    return hostname === ALLOWED_DOMAIN || hostname.endsWith(`.${ALLOWED_DOMAIN}`);
  } catch {
    return false;
  }
}

export async function downloadImagesToTemp(urls) {
  const warnings = [];
  const tmpDir = join(tmpdir(), `pdd-img-${randomUUID().slice(0, 8)}`);
  mkdirSync(tmpDir, { recursive: true });

  const filePaths = [];

  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];

    if (!isAllowedUrl(url)) {
      warnings.push(`image_url_not_allowed:${i}`);
      continue;
    }

    const destPath = join(tmpDir, `${i}.jpg`);
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(destPath));
      filePaths.push(destPath);
    } catch {
      warnings.push(`image_download_failed:${i}`);
    }
  }

  return {
    filePaths,
    tmpDir,
    warnings,
    cleanup() {
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}
