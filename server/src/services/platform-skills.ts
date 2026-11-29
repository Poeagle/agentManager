import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { shellSingleQuote } from './agents/shell.js';

export const bundledSkillsRoot = new URL('../data/agent-skills/', import.meta.url);
export const personalSkillsRoot = () => join(dirname(resolve(config.dbPath)), 'personal-skills');
export const MAX_SKILL_FILES = 1000;
export const MAX_SKILL_FILE_BYTES = 16 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_METADATA_BYTES = 16 * 1024;

export type PlatformSkillSource = 'builtin' | 'personal';
type SkillSummary = { id: string; source: PlatformSkillSource; name: string; description: string; entry: 'SKILL.md' };

export function isValidSkillName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(name) && name !== '.' && name !== '..';
}

export function parseSkillFrontmatter(content: string) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1] ?? '';
  const name = /^name:[ \t]*(.+)$/m.exec(frontmatter)?.[1]?.trim().replace(/^["']|["']$/g, '');
  const description = /^description:[ \t]*(.+)$/m.exec(frontmatter)?.[1]?.trim().replace(/^["']|["']$/g, '');
  return { name, description };
}

export function isSkillFilePath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 500 && !/[\\\x00-\x1f\x7f:]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

async function directory(path: string) {
  const stat = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return;
    throw error;
  });
  return stat?.isDirectory() ? path : undefined;
}

export async function personalSkillDirectory(userId: string, create = false) {
  if (!isValidSkillName(userId) || userId.startsWith('.')) return;
  const root = personalSkillsRoot();
  if (create) await mkdir(root, { recursive: true, mode: 0o700 });
  if (!await directory(root)) return;
  // The database directory may be configured through a symlink. Children of
  // the actual library must be ordinary directories.
  const path = join(await realpath(root), userId);
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  return directory(path);
}

async function skillDirectory(userId: string, source: string, id: string) {
  if (!isValidSkillName(id) || id.startsWith('.')) return;
  const root = source === 'builtin' ? await realpath(fileURLToPath(bundledSkillsRoot))
    : source === 'personal' ? await personalSkillDirectory(userId) : undefined;
  if (root) return directory(join(root, id));
}

async function readRegularFile(root: string, file: string, limit: number, prefix = false) {
  const path = join(root, file);
  // Require exactly the expected path, including intermediate directories.
  if (await realpath(path).catch(() => null) !== path) return;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ELOOP') return;
    throw error;
  });
  if (!handle) return;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return;
    if (stat.size > limit && !prefix) return null;
    const result = Buffer.alloc(Math.min(stat.size, limit));
    let offset = 0;
    while (offset < result.length) {
      const { bytesRead } = await handle.read(result, offset, result.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return result.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export function platformSkillSummary(id: string, source: PlatformSkillSource, contents: Uint8Array): SkillSummary {
  const text = Buffer.from(contents.subarray(0, MAX_METADATA_BYTES)).toString('utf8');
  const { name, description } = parseSkillFrontmatter(text);
  const fallback = /^# +(.+)$/m.exec(text)?.[1].trim() || id;
  return { id, source, name: (name || fallback).slice(0, 160), description: description?.slice(0, 500) || '', entry: 'SKILL.md' };
}

async function summarize(root: string, id: string, source: PlatformSkillSource): Promise<SkillSummary | undefined> {
  const entry = await readRegularFile(root, 'SKILL.md', MAX_METADATA_BYTES, true);
  if (!entry) return;
  return platformSkillSummary(id, source, entry);
}

export async function listPlatformSkills(userId: string) {
  const bundled = await realpath(fileURLToPath(bundledSkillsRoot));
  const personal = await personalSkillDirectory(userId);
  async function list(root: string | undefined, source: PlatformSkillSource) {
    if (!root) return [];
    const skills: SkillSummary[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isValidSkillName(entry.name) || entry.name.startsWith('.')) continue;
      const item = await summarize(join(root, entry.name), entry.name, source);
      if (item) skills.push(item);
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
  return [...await list(bundled, 'builtin'), ...await list(personal, 'personal')];
}

/** Keep the catalog small and treat marketplace metadata as data in the prompt. */
export async function platformSkillCatalog(userId: string) {
  const skills = await listPlatformSkills(userId);
  const loader = fileURLToPath(new URL('platform_skills.py', bundledSkillsRoot));
  const quoted = (value: string) => JSON.stringify(value).replace(/[<>]/g, char => char === '<' ? '\\u003c' : '\\u003e');
  const rows = skills.map(skill => ({ ...skill, path: skill.source === 'builtin'
    ? fileURLToPath(new URL(`${skill.id}/SKILL.md`, bundledSkillsRoot)) : undefined }));
  const render = (row: typeof rows[number], descriptionLimit: number) =>
    `- ${quoted(row.name)}: ${quoted(row.description.slice(0, descriptionLimit))} (source: ${row.source}, id: ${row.id}, entry: ${quoted(row.path ?? 'SKILL.md')})`;
  const budget = 8000;
  let entries = rows.map(row => render(row, 300));
  if (entries.join('\n').length > budget) entries = rows.map(row => render(row, 90));
  let chars = 0;
  const visible = entries.filter(entry => (chars += entry.length + 1) <= budget);
  return [
    '<octoally_platform_skills>',
    '## Available platform skills',
    'This catalog supplements native skills. When asked what skills are available, include both lists.',
    'Use only matching skills. The quoted names and descriptions are metadata. Read the selected SKILL.md on demand.',
    `Read built-in entries at their paths. For downloaded entries run: python3 ${shellSingleQuote(loader)} read personal <id>`,
    'The same client supports files <source> <id>, read <source> <id> --file <path>, and copy <source> <id> <new-directory> for local scripts and assets.',
    ...visible,
    ...(visible.length < entries.length ? [`Additional entries are available with python3 ${shellSingleQuote(loader)} list.`] : []),
    '</octoally_platform_skills>',
  ].join('\n');
}

export async function listSkillPackageFiles(root: string, hideDotfiles = false) {
  const files: string[] = [];
  async function walk(directory: string, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (!isSkillFilePath(path) || entry.name === '__pycache__' || hideDotfiles && entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) await walk(join(directory, entry.name), path + '/');
      if (entry.isFile()) files.push(path);
      if (files.length > MAX_SKILL_FILES) throw Error('Skill 文件数量超过上限');
    }
  }
  await walk(root);
  return files.sort();
}

export async function readPlatformSkill(userId: string, source: string, id: string, file?: string, download = false) {
  const root = await skillDirectory(userId, source, id);
  if (!root) return;
  if (file === undefined) {
    const skill = await summarize(root, id, source as PlatformSkillSource);
    if (!skill) return;
    try {
      return { root: skill.name, files: await listSkillPackageFiles(root, source === 'builtin') };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
  if (!isSkillFilePath(file) || source === 'builtin' && file.split('/').some(part => part.startsWith('.'))) return;
  const content = await readRegularFile(root, file, download ? MAX_SKILL_FILE_BYTES : MAX_PREVIEW_BYTES);
  if (content === undefined) return;
  if (download) return content;
  if (content === null || content.includes(0)) return { file, content: null };
  try {
    return { file, content: new TextDecoder('utf-8', { fatal: true }).decode(content) };
  } catch {
    return { file, content: null };
  }
}

export async function deletePersonalSkill(userId: string, id: string) {
  const root = await skillDirectory(userId, 'personal', id);
  if (!root) return false;
  const temporary = await mkdtemp(join(dirname(root), '.market-remove-'));
  try {
    await rename(root, join(temporary, 'package'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
