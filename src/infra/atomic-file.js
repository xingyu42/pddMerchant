import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/**
 * Atomically write `content` to `targetPath` via a same-directory temporary file and `rename`.
 * Callers remain responsible for parent directory creation when required.
 */
export async function writeFileAtomic(targetPath, content, { encoding = 'utf8', mode } = {}) {
  const dir = dirname(targetPath);
  const tempPath = join(dir, `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  let renamed = false;

  try {
    const writeOptions = mode !== undefined ? { encoding, mode } : encoding;
    await writeFile(tempPath, content, writeOptions);
    await rename(tempPath, targetPath);
    renamed = true;
    return targetPath;
  } finally {
    if (!renamed) {
      await rm(tempPath, { force: true }).catch(() => {});
    }
  }
}
