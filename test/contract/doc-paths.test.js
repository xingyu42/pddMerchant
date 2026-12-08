import { it } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

// 引导文档路径守卫：agent 常驻读取的文档里，反引号中的仓库路径必须真实存在，防止指引随重构过时。
// 含占位符（<>）、通配（*）、花括号或 | 的写法跳过。
const projectRoot = new URL('../../', import.meta.url);
const CODE_SPAN = /`([^`\n]+)`/g;
const REPO_PATH = /^(?:src|test|docs|bin|skills|\.trellis|\.agents|\.github)\/[^\s<>*{}|]+$/;
const STEERING_DOCS = ['AGENTS.md', 'CLAUDE.md', 'CODING_STANDARDS.md'];
const CATALOG_PATH = '.trellis/index.md';
const CATALOG_BULLET = /^[-*+]\s+(.+)$/;
const CATALOG_LINK = /^\[[^\]]+\]\(([^)]+)\)$/;
const CATALOG_PAIR = /^`?(.+?\.mdx?)`?\s+[—-]\s+.+$/i;

function referencedPaths(markdown) {
  return [...markdown.matchAll(CODE_SPAN)]
    .map((match) => match[1].replace(/[),.;:]+$/, ''))
    .filter((path) => REPO_PATH.test(path));
}

function catalogPaths(markdown) {
  return markdown
    .split(/\r?\n/)
    .map((line) => CATALOG_BULLET.exec(line.trim())?.[1]?.trim())
    .filter(Boolean)
    .map((entry) => {
      const link = CATALOG_LINK.exec(entry);
      if (link) return link[1].replace(/^<|>$/g, '');
      const pair = CATALOG_PAIR.exec(entry);
      return pair ? pair[1] : null;
    })
    .filter(Boolean);
}

it('steering docs only reference repo paths that exist', () => {
  const missing = STEERING_DOCS.flatMap((doc) => referencedPaths(readFileSync(new URL(doc, projectRoot), 'utf8'))
    .filter((path) => !existsSync(new URL(path, projectRoot)))
    .map((path) => `${doc}: ${path}`));
  assert.deepEqual(missing, [], 'stale paths in steering docs');
});

it('project knowledge catalog (.trellis/index.md) only lists existing files', () => {
  const paths = catalogPaths(readFileSync(new URL(CATALOG_PATH, projectRoot), 'utf8'));
  assert.ok(paths.length > 0, `${CATALOG_PATH} must list at least one entry`);
  const missing = paths.filter((path) => !existsSync(new URL(path, projectRoot)));
  assert.deepEqual(missing, [], `stale paths in ${CATALOG_PATH}`);
});
