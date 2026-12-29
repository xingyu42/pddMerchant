import { it } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const projectRoot = new URL('../../', import.meta.url);
const CODE_SPAN = /`([^`\n]+)`/g;
const REPO_PATH = /^(?:src|test|docs|bin|skills|\.agents|\.github)\/[^\s<>*{}|]+$/;
const STEERING_DOCS = ['AGENTS.md', 'CLAUDE.md', 'CODING_STANDARDS.md'];
function referencedPaths(markdown) {
  return [...markdown.matchAll(CODE_SPAN)]
    .map((match) => match[1].replace(/[),.;:]+$/, ''))
    .filter((path) => REPO_PATH.test(path));
}

it('steering docs only reference repo paths that exist', () => {
  const missing = STEERING_DOCS.flatMap((doc) => referencedPaths(readFileSync(new URL(doc, projectRoot), 'utf8'))
    .filter((path) => !existsSync(new URL(path, projectRoot)))
    .map((path) => `${doc}: ${path}`));
  assert.deepEqual(missing, [], 'stale paths in steering docs');
});
