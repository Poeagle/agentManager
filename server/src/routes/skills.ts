import { privateKnowledgeAllowedForTab } from '../services/platform-ai/channel-tabs.js';
import { isProjectKnowledge, resolveKnowledgeScope, type KnowledgeScopeName } from '../services/shared-knowledge.js';
import { deniedFeature, featureLimits } from '../services/feature-permissions.js';
import { FastifyPluginAsync, type FastifyReply } from 'fastify';
import { readdir, readFile, writeFile, mkdir, rm, mkdtemp, rename, stat } from 'fs/promises';
import { join, resolve, dirname } from 'path';
import { createHash } from 'node:crypto';
import { homedir } from 'os';
import { existsSync } from 'fs';
import {readArchiveTask} from '../services/archive-reader.js';
import {MAX_SKILL_TOTAL_BYTES} from '../services/skill-package.js';
import { getDb } from '../db/index.js';
import { stillAuthorizedRead, userOwnsProject, userProjectIds } from '../auth.js';
import { requirePermission } from '../services/rbac.js';
import { getSession } from '../services/session-manager.js';
import { shellSingleQuote } from '../services/agents/shell.js';
import { privateResourcePath } from '../services/shared-resources/path-guard.js';
import { authenticatedPlatformTab } from '../services/agent-docs.js';
import { knowledgeReadCounts, recordKnowledgeRead, type KnowledgeUsageScope } from '../services/knowledge-usage.js';
import { tabId, workspaceProjects } from './agent-docs-inputs.js';
import { notifyOwnedPersonalSkillChange, removePersonalKnowledgeAccess } from '../services/personal-knowledge-access.js';
import {
  deletePersonalSkill, isSkillFilePath, isValidSkillName, listPlatformSkills,
  MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, parseSkillFrontmatter, personalSkillDirectory, platformSkillLoaderCommand,
  platformSkillSources, platformSkillSummary, readPlatformSkill,
} from '../services/platform-skills.js';

/* ================================================================
   Skill manager — enumerate / create / delete SKILL.md-format skills
   for a PROJECT.

   A "skill" is a sub-directory containing a SKILL.md file
   (frontmatter: name/description). Scoped per project:

     • 本项目  <project>/.claude/skills   — read/write (CRUD)
     • 本项目  <project>/.agents/skills   — read/write (Codex / universal agents)
     • 本项目  <project>/skills           — read/write (OpenClaw)
     • 全局    ~/.claude/skills           — read-only reference
     • 全局    ~/.codex/skills            — read-only reference
     • 全局    ~/.codex/skills/.system    — read-only reference

   Only the project location is writable; the global ones are listed
   for reference (skills inherited into every project) but can't be
   created/deleted from here.

   Browsing/editing the FILES inside a skill is handled by the shared
   FileExplorer component via the generic /api/files endpoints — this
   route only deals with whole-skill listing and lifecycle.
   ================================================================ */

interface SkillLocation {
  key: string;                 // 'claude:project'
  tool: 'claude' | 'codex' | 'openclaw';
  toolLabel: string;           // 'Claude Code'
  scope: 'project' | 'user' | 'system';
  label: string;               // shown as the directory group label
  dir: string;                 // absolute path to the skills directory
  readOnly: boolean;           // global stores: can't create/delete whole skills here
  excludeDirs?: string[];      // sub-dir names to skip (e.g. Codex's '.system')
}

/** Single source of truth for where skills live, relative to a project. */
function getLocations(projectPath: string): SkillLocation[] {
  const home = homedir();
  return [
    {
      key: 'claude:project', tool: 'claude', toolLabel: 'Claude Code', scope: 'project',
      label: '本项目 · .claude/skills', dir: join(projectPath, '.claude', 'skills'), readOnly: false,
    },
    {
      key: 'codex:project', tool: 'codex', toolLabel: 'Codex / 通用 Agents', scope: 'project',
      label: '本项目 · .agents/skills', dir: join(projectPath, '.agents', 'skills'), readOnly: false,
    },
    {
      key: 'openclaw:project', tool: 'openclaw', toolLabel: 'OpenClaw', scope: 'project',
      label: '本项目 · skills', dir: join(projectPath, 'skills'), readOnly: false,
    },
    {
      key: 'claude:user', tool: 'claude', toolLabel: 'Claude Code', scope: 'user',
      label: '全局 · ~/.claude/skills', dir: join(home, '.claude', 'skills'), readOnly: true,
    },
    {
      key: 'codex:user', tool: 'codex', toolLabel: 'Codex', scope: 'user',
      label: '全局 · ~/.codex/skills', dir: join(home, '.codex', 'skills'), readOnly: true,
      excludeDirs: ['.system'],
    },
    {
      key: 'codex:system', tool: 'codex', toolLabel: 'Codex', scope: 'system',
      label: '全局 · ~/.codex/skills/.system', dir: join(home, '.codex', 'skills', '.system'), readOnly: true,
    },
  ];
}

function findLocation(projectPath: string, tool: string, scope: string): SkillLocation | undefined {
  return getLocations(projectPath).find(l => l.tool === tool && l.scope === scope && !privateResourcePath(l.dir));
}

/** Resolve { path } from a project id, enforcing ownership. */
function resolveProjectPath(userId: string, projectId: string | undefined):
  | { ok: true; path: string }
  | { ok: false; code: number; error: string } {
  if (!projectId) return { ok: false, code: 400, error: 'project_id is required' };
  if (!userOwnsProject(userId, projectId)) return { ok: false, code: 404, error: 'Project not found' };
  const p = getDb().prepare('SELECT path FROM projects WHERE id = ?').get(projectId) as { path: string } | undefined;
  if (!p?.path || privateResourcePath(p.path)) return { ok: false, code: 404, error: 'Project path not found' };
  return { ok: true, path: p.path };
}

const CLAWHUB_BASE_URL = 'https://clawhub.ai';
const SKILLS_SH_BASE_URL = 'https://skills.sh';
const MARKETPLACE_TIMEOUT_MS = 15_000;
const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;

type MarketplaceProvider = 'clawhub' | 'skills.sh';
interface MarketplaceSkill {
  id: string;
  provider: MarketplaceProvider;
  providerLabel: string;
  skillId?: string;
  slug: string;
  name: string;
  description: string;
  author: string | null;
  downloads: number;
  installs: number | null;
  version: string | null;
  url: string;
  featured: boolean;
  official: boolean;
  installed: boolean;
}

interface MarketplaceProviderStatus {
  id: MarketplaceProvider;
  label: string;
  enabled: boolean;
  ok: boolean;
  message?: string;
}

interface SkillPackageFile {
  path: string;
  contents: Uint8Array;
}

interface ClawHubSearchEntry {
  id?: string;
  source?: 'clawhub' | 'skills-sh';
  slug?: string;
  ownerHandle?: string | null;
  displayName?: string;
  summary?: string | null;
  version?: string | null;
  downloads?: number;
  official?: boolean;
  featured?: boolean;
  canonicalUrl?: string;
  owner?: { handle?: string | null } | null;
  install?: { kind?: string; reference?: string; sourceUrl?: string | null };
  trust?: { installability?: string; sourceFreshness?: string };
}

interface ClawHubPopularEntry {
  slug?: string;
  displayName?: string;
  summary?: string | null;
  description?: string | null;
  stats?: { downloads?: number; installs?: number };
  latestVersion?: { version?: string } | null;
}

interface SkillsShEntry {
  id?: string;
  slug?: string;
  name?: string;
  description?: string | null;
  source?: string;
  installs?: number;
  url?: string;
  isDuplicate?: boolean;
}

class MarketplaceError extends Error {
  constructor(message: string, readonly statusCode = 502) {
    super(message);
  }
}

function skillsShToken(): string | null {
  return process.env.SKILLS_SH_TOKEN?.trim()
    || process.env.VERCEL_OIDC_TOKEN?.trim()
    || null;
}

function safeRemoteError(provider: string, error: unknown): MarketplaceError {
  if (error instanceof MarketplaceError) return error;
  const message = error instanceof Error && error.name === 'TimeoutError'
    ? `${provider} request timed out`
    : `${provider} is temporarily unavailable`;
  return new MarketplaceError(message);
}

async function fetchRemote(url: URL, token?: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        Accept: 'application/json, application/zip',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(MARKETPLACE_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch (error) {
    throw safeRemoteError(url.hostname, error);
  }
  if (!response.ok) {
    throw new MarketplaceError(`${url.hostname} returned ${response.status}`);
  }
  return response;
}

async function fetchRemoteJson<T>(url: URL, maxBytes: number, token?: string): Promise<T> {
  const response = await fetchRemote(url, token);
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new MarketplaceError('Marketplace response is too large');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new MarketplaceError('Marketplace response is too large');
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new MarketplaceError('Marketplace returned invalid JSON');
  }
}

async function fetchRemoteBytes(url: URL, maxBytes: number): Promise<Uint8Array> {
  const response = await fetchRemote(url);
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new MarketplaceError('Skill archive is too large', 422);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new MarketplaceError('Skill archive is too large', 422);
  return bytes;
}

function validateSkillFilePath(path: string): string {
  if (!isSkillFilePath(path)) throw new MarketplaceError('Skill package contains an unsafe file path', 422);
  return path;
}

/** Expand a marketplace ZIP while bounding file count and decompressed size. */
export async function unpackSkillArchive(archive: Uint8Array): Promise<SkillPackageFile[]> {
  if (archive.byteLength > MAX_ARCHIVE_BYTES) throw new MarketplaceError('Skill archive is too large', 422);
  const result=await readArchiveTask({kind:'skill',content:archive});
  if('error' in result)throw new MarketplaceError(result.error,422);
  if(result.kind!=='skill')throw new MarketplaceError('Skill archive is invalid',422);
  const expanded=result.files;
  const files = Object.entries(expanded).map(([path, contents]) => ({
    path: validateSkillFilePath(path),
    contents,
  }));
  if (!files.some((file) => file.path === 'SKILL.md')) {
    throw new MarketplaceError('Skill package does not contain a root SKILL.md', 422);
  }
  return files;
}

function validateSkillFiles(files: SkillPackageFile[]): SkillPackageFile[] {
  if (files.length === 0 || files.length > MAX_SKILL_FILES) {
    throw new MarketplaceError('Skill package has an invalid number of files', 422);
  }
  let totalBytes = 0;
  const seen = new Set<string>();
  for (const file of files) {
    file.path = validateSkillFilePath(file.path);
    if (seen.has(file.path)) throw new MarketplaceError('Skill package contains duplicate file paths', 422);
    seen.add(file.path);
    if (file.contents.byteLength > MAX_SKILL_FILE_BYTES) {
      throw new MarketplaceError('A skill file is too large', 422);
    }
    totalBytes += file.contents.byteLength;
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
      throw new MarketplaceError('Skill package is too large', 422);
    }
  }
  if (!seen.has('SKILL.md')) throw new MarketplaceError('Skill package does not contain a root SKILL.md', 422);
  return files;
}

const activeInstalls = new Set<string>();

async function writeSkillPackage(dir: string, target: string, files: SkillPackageFile[]) {
  validateSkillFiles(files);
  const temporary = await mkdtemp(join(dir, '.market-install-'));
  try {
    for (const file of files) {
      const output = join(temporary, file.path);
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      await writeFile(output, file.contents, { mode: 0o600, flag: 'wx' });
    }
    if (existsSync(target)) throw new MarketplaceError('This skill is already in your library', 409);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function marketplacePackageId(provider: MarketplaceProvider, identifier: string) {
  return provider.replace('.', '-') + '-' + createHash('sha256').update(identifier).digest('hex');
}

async function installedSkillIds(userId: string) {
  const directory = await personalSkillDirectory(userId);
  if (!directory) return new Set<string>();
  return new Set((await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && existsSync(join(directory, entry.name, 'SKILL.md'))).map(entry => entry.name));
}

function clawHubPageUrl(entry: ClawHubSearchEntry, slug: string): string {
  if (entry.canonicalUrl?.startsWith('/')) return `${CLAWHUB_BASE_URL}${entry.canonicalUrl}`;
  if (entry.ownerHandle) return `${CLAWHUB_BASE_URL}/${encodeURIComponent(entry.ownerHandle)}/skills/${encodeURIComponent(slug)}`;
  return `${CLAWHUB_BASE_URL}/skills/${encodeURIComponent(slug)}`;
}

async function searchClawHub(query: string, installed: Set<string>): Promise<MarketplaceSkill[]> {
  if (query) {
    const url = new URL('/api/v1/search', CLAWHUB_BASE_URL);
    url.searchParams.set('q', query);
    url.searchParams.set('limit', '24');
    const data = await fetchRemoteJson<{ results?: ClawHubSearchEntry[] }>(url, MAX_SEARCH_RESPONSE_BYTES);
    return (Array.isArray(data.results) ? data.results : [])
      .filter((entry) => entry.source !== 'skills-sh' && entry.install?.kind !== 'skills-sh')
      .filter((entry) => entry.trust?.installability !== 'blocked')
      .filter((entry) => entry.trust?.sourceFreshness !== 'observed-only')
      .flatMap((entry): MarketplaceSkill[] => {
        const slug = entry.slug?.trim();
        if (!isValidSkillName(slug)) return [];
        const author = entry.ownerHandle || entry.owner?.handle || null;
        return [{
          id: entry.id || `clawhub:${author || ''}/${slug}`,
          provider: 'clawhub',
          providerLabel: 'ClawHub',
          slug,
          name: entry.displayName?.trim() || slug,
          description: entry.summary?.trim() || '',
          author,
          downloads: Number.isFinite(entry.downloads) ? Math.max(0, entry.downloads!) : 0,
          installs: null,
          version: entry.version || null,
          url: clawHubPageUrl(entry, slug),
          featured: entry.featured === true,
          official: entry.official === true,
          installed: installed.has(marketplacePackageId('clawhub', slug)),
        }];
      });
  }

  const url = new URL('/api/v1/skills', CLAWHUB_BASE_URL);
  url.searchParams.set('limit', '18');
  url.searchParams.set('sort', 'downloads');
  const data = await fetchRemoteJson<{ items?: ClawHubPopularEntry[] }>(url, MAX_SEARCH_RESPONSE_BYTES);
  return (Array.isArray(data.items) ? data.items : []).flatMap((entry): MarketplaceSkill[] => {
    const slug = entry.slug?.trim();
    if (!isValidSkillName(slug)) return [];
    return [{
      id: `clawhub:${slug}`,
      provider: 'clawhub',
      providerLabel: 'ClawHub',
      slug,
      name: entry.displayName?.trim() || slug,
      description: entry.summary?.trim() || entry.description?.trim() || '',
      author: null,
      downloads: Number.isFinite(entry.stats?.downloads) ? Math.max(0, entry.stats!.downloads!) : 0,
      installs: Number.isFinite(entry.stats?.installs) ? Math.max(0, entry.stats!.installs!) : null,
      version: entry.latestVersion?.version || null,
      url: `${CLAWHUB_BASE_URL}/skills/${encodeURIComponent(slug)}`,
      featured: false,
      official: false,
      installed: installed.has(marketplacePackageId('clawhub', slug)),
    }];
  });
}

async function searchSkillsSh(query: string, installed: Set<string>, token: string): Promise<MarketplaceSkill[]> {
  const url = query
    ? new URL('/api/v1/skills/search', SKILLS_SH_BASE_URL)
    : new URL('/api/v1/skills', SKILLS_SH_BASE_URL);
  if (query) {
    url.searchParams.set('q', query);
    url.searchParams.set('limit', '24');
  } else {
    url.searchParams.set('view', 'all-time');
    url.searchParams.set('page', '0');
    url.searchParams.set('per_page', '18');
  }
  const data = await fetchRemoteJson<{ results?: SkillsShEntry[]; skills?: SkillsShEntry[]; items?: SkillsShEntry[] }>(
    url,
    MAX_SEARCH_RESPONSE_BYTES,
    token,
  );
  const entries = data.results || data.skills || data.items || [];
  return entries.filter((entry) => !entry.isDuplicate).flatMap((entry): MarketplaceSkill[] => {
    const slug = entry.slug?.trim();
    const skillId = entry.id?.trim();
    if (!isValidSkillName(slug) || !skillId || skillId.length > 300) return [];
    return [{
      id: `skills.sh:${skillId}`,
      provider: 'skills.sh',
      providerLabel: 'skills.sh',
      skillId,
      slug,
      name: entry.name?.trim() || slug,
      description: entry.description?.trim() || '',
      author: entry.source?.trim() || null,
      downloads: Number.isFinite(entry.installs) ? Math.max(0, entry.installs!) : 0,
      installs: Number.isFinite(entry.installs) ? Math.max(0, entry.installs!) : null,
      version: null,
      url: entry.url?.startsWith('https://skills.sh/') ? entry.url : `${SKILLS_SH_BASE_URL}/${skillId}`,
      featured: false,
      official: false,
      installed: installed.has(marketplacePackageId('skills.sh', skillId)),
    }];
  });
}

async function downloadClawHubSkill(slug: string, ownerHandle?: string): Promise<SkillPackageFile[]> {
  const installUrl = new URL(`/api/v1/skills/${encodeURIComponent(slug)}/install`, CLAWHUB_BASE_URL);
  if (ownerHandle) installUrl.searchParams.set('ownerHandle', ownerHandle);
  const resolution = await fetchRemoteJson<{
    ok?: boolean;
    message?: string;
    installKind?: string;
    archive?: { version?: string };
  }>(installUrl, MAX_SEARCH_RESPONSE_BYTES);
  if (!resolution.ok || resolution.installKind !== 'archive' || !resolution.archive?.version) {
    throw new MarketplaceError(resolution.message || 'This ClawHub skill is not available as an installable archive', 422);
  }

  const downloadUrl = new URL('/api/v1/download', CLAWHUB_BASE_URL);
  downloadUrl.searchParams.set('slug', slug);
  if (ownerHandle) downloadUrl.searchParams.set('ownerHandle', ownerHandle);
  downloadUrl.searchParams.set('version', resolution.archive.version);
  const archive = await fetchRemoteBytes(downloadUrl, MAX_ARCHIVE_BYTES);
  return unpackSkillArchive(archive);
}

async function downloadSkillsShSkill(skillId: string, token: string): Promise<SkillPackageFile[]> {
  if (!skillId || skillId.length > 300) throw new MarketplaceError('Invalid skills.sh skill id', 400);
  const detailUrl = new URL(`/api/v1/skills/${encodeURIComponent(skillId)}`, SKILLS_SH_BASE_URL);
  const detail = await fetchRemoteJson<{ files?: { path?: string; contents?: string }[] | null }>(
    detailUrl,
    MAX_SKILL_RESPONSE_BYTES,
    token,
  );
  if (!Array.isArray(detail.files)) throw new MarketplaceError('This skills.sh entry has no installable file snapshot', 422);
  const files = detail.files.flatMap((file): SkillPackageFile[] => {
    if (typeof file.path !== 'string' || typeof file.contents !== 'string') return [];
    return [{ path: file.path, contents: new TextEncoder().encode(file.contents) }];
  });
  return validateSkillFiles(files);
}

/** Resolve a skill dir inside a location, rejecting any path traversal. */
function resolveSkillDir(loc: SkillLocation, name: string): string | null {
  if (!isValidSkillName(name)) return null;
  const target = resolve(loc.dir, name);
  // Must be a direct child of the location dir — defends against traversal.
  if (dirname(target) !== resolve(loc.dir)) return null;
  return target;
}

async function countFiles(dir: string): Promise<number> {
  let count = 0;
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (e.name === '__pycache__') continue;
    if (e.isDirectory()) count += await countFiles(join(dir, e.name));
    else count += 1;
  }
  return count;
}

async function listSkillsIn(loc: SkillLocation) {
  const out: { name: string; dirName: string; description: string; fileCount: number; path: string; updated_at?: string }[] = [];
  let entries;
  try { entries = await readdir(loc.dir, { withFileTypes: true }); } catch { return out; }
  async function inspect(e:import('node:fs').Dirent) {
    if (!e.isDirectory() || loc.excludeDirs?.includes(e.name)) return;
    const skillDir = join(loc.dir, e.name);
    const skillMd = join(skillDir, 'SKILL.md');
    const metadata=await stat(skillMd).catch(()=>null);
    if(!metadata)return;
    const files=countFiles(skillDir);
    let name = e.name;
    let description = '';
    let updatedAt: string | undefined;
    try {
      const source=await readFile(skillMd,'utf-8');
      const fm = parseSkillFrontmatter(source);
      updatedAt = metadata.mtime.toISOString();
      if (fm.name) name = fm.name;
      if (fm.description) description = fm.description;
    } catch {}
    return { name, dirName: e.name, description, fileCount: await files, path: skillDir, updated_at: updatedAt };
  }
  for (let offset=0;offset<entries.length;offset+=8) {
    const batch=await Promise.all(entries.slice(offset,offset+8).map(inspect));
    for (const item of batch) if (item) out.push(item);
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}



function skillUsageScope(source: string, userId: string, projectId?: string | null): KnowledgeUsageScope | undefined {
  if (source === 'personal') return { scope: source, userId };
  if (source === 'builtin') return { scope: source };
  return resolveKnowledgeScope(source as KnowledgeScopeName, projectId, userId);
}

async function skillCatalogWithReadCounts(userId: string, projectId?: string | null, privateContext?: { allowed?: boolean; tabId?: string }) {
  const skills = await listPlatformSkills(userId, projectId, undefined, privateContext);
  const groups = new Map<string, typeof skills>();
  for (const skill of skills) {
    const key = `${skill.source}:${skill.owner_id ?? userId}`;
    const group = groups.get(key) ?? [];
    group.push(skill);
    groups.set(key, group);
  }
  const countBySource = new Map(Array.from(groups, ([key, group]) => {
    const { source, owner_id } = group[0];
    const scope = skillUsageScope(source, owner_id ?? userId, projectId);
    return [key, scope && knowledgeReadCounts(scope, group.map(skill => skill.id))] as const;
  }));
  return skills.map(skill => ({
    ...skill, agent_read_count: countBySource.get(`${skill.source}:${skill.owner_id ?? userId}`)?.('skill', skill.id) ?? 0,
  }));
}

async function sendPlatformSkill(reply: FastifyReply, userId: string,
  params: { source: string; id: string }, query: { file?: string; download?: string; owner_id?: string },
  options: { projectId?: string | null; includeFilePath?: boolean; agentRead?: boolean; privateAllowed?: boolean; tabId?: string }) {
  reply.header('Cache-Control', 'private, no-store');
  if (query.file !== undefined && typeof query.file !== 'string') return reply.code(400).send({ error: '无效的 Skill 文件' });
  if (query.owner_id !== undefined && !tabId.safeParse(query.owner_id).success) return reply.code(400).send({ error: '无效的所有者标识' });
  const result = await readPlatformSkill(userId, params.source, params.id, {
    ...options, file: query.file, download: query.download === '1', ownerId: query.owner_id,
  });
  if (options.agentRead && query.file === 'SKILL.md' && result
    && (Buffer.isBuffer(result) || ('content' in result && result.content !== null))) {
    const scope = skillUsageScope(params.source, query.owner_id ?? userId, options.projectId);
    if (scope) {
      const agent_read_count = recordKnowledgeRead(scope, 'skill', params.id);
      if (!Buffer.isBuffer(result)) return { ...result, agent_read_count };
    }
  }
  if (options.agentRead && result && 'content' in result && result.content === null) {
    const { source, id } = params;
    const selection = new URLSearchParams({ file: result.file, download: '1' });
    const copyArgs = [source, id, './skill-copy'];
    if (isProjectKnowledge(source) && options.projectId) {
      selection.set('project_id', options.projectId);
      copyArgs.push('--project-id=' + options.projectId);
    }
    if (query.owner_id) {
      selection.set('owner_id', query.owner_id);
      copyArgs.push('--owner-id=' + query.owner_id);
    }
    return { ...result, download: {
      path: `/api/skills/tab/${encodeURIComponent(source)}/${encodeURIComponent(id)}?${selection}`,
      max_bytes: MAX_SKILL_FILE_BYTES,
      copy_command: `${platformSkillLoaderCommand} copy ${copyArgs.map(shellSingleQuote).join(' ')}`,
    } };
  }
  return sendSkillPackageResult(reply, result, query.file);
}

export function sendSkillPackageResult(reply: FastifyReply, result: Awaited<ReturnType<typeof readPlatformSkill>>, file?: string) {
  if (result === undefined) return reply.code(404).send({ error: '找不到 Skill 或文件' });
  if (result === null) return reply.code(413).send({ error: 'Skill 文件超过下载大小上限' });
  if (!Buffer.isBuffer(result)) return result;
  const filename = encodeURIComponent(file!.split('/').at(-1)!).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  return reply.header('Content-Disposition', `attachment; filename*=UTF-8''${filename}`)
    .header('X-Content-Type-Options', 'nosniff').type('application/octet-stream').send(result);
}

function skillContext(req: import('fastify').FastifyRequest) {
  const tab = authenticatedPlatformTab(req.headers.authorization, getSession);
  return tab ? { userId: tab.created_by_user_id!, projectId: tab.project_id, tabId: tab.id, privateAllowed: privateKnowledgeAllowedForTab(tab) } : undefined;
}

export const skillsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { file?: string } }>('/integrations/agent-docs', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    return sendPlatformSkill(reply, req.user!.id, { source: 'builtin', id: 'agent-docs' }, { file: req.query.file }, { includeFilePath: true });
  });

  app.get('/skills/tab', async (req, reply) => {
    const context = skillContext(req);
    if (!context) return reply.code(401).send({ error: 'Skill 会话身份无效' });
    if (deniedFeature(featureLimits(context.userId),['skills','agent_docs'],'read')) return reply.code(403).send({error:'没有 Skill 读取权限'});
    reply.header('Cache-Control', 'private, no-store');
    return { skills: await skillCatalogWithReadCounts(context.userId, context.projectId, { allowed: context.privateAllowed, tabId: context.tabId }) };
  });

  app.get<{ Params: { source: string; id: string }; Querystring: { file?: string; download?: string; project_id?: string; owner_id?: string } }>(
    '/skills/tab/:source/:id', async (req, reply) => {
      const context = skillContext(req);
      if (!context) return reply.code(401).send({ error: 'Skill 会话身份无效' });
      if (deniedFeature(featureLimits(context.userId),['skills','agent_docs'],'read')) return reply.code(403).send({error:'没有 Skill 读取权限'});
      const userId = context.userId;
      const { project_id } = req.query;
      if (project_id !== undefined) {
        if (!isProjectKnowledge(req.params.source) || !tabId.safeParse(project_id).success) {
          return reply.code(400).send({ error: 'project_id 只用于读取项目 Skill' });
        }
        if (!userProjectIds(userId).has(project_id)) return reply.code(404).send({ error: '找不到项目' });
      }
      return sendPlatformSkill(reply, userId, req.params, req.query, { projectId: project_id ?? context.projectId, agentRead: req.method === 'GET',
        privateAllowed: context.privateAllowed, tabId: context.tabId });
    },
  );

  app.get('/skills/library', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    reply.header('Cache-Control', 'private, no-store');
    return { skills: await skillCatalogWithReadCounts(req.user!.id) };
  });

  app.get<{ Params: { source: string; id: string }; Querystring: { file?: string; download?: string; owner_id?: string } }>(
    '/skills/library/:source/:id', async (req, reply) => {
      if (!requirePermission(req, reply, 'agent_api')) return;
      return sendPlatformSkill(reply, req.user!.id, req.params, req.query, { includeFilePath: true });
    },
  );

  app.delete<{ Params: { id: string } }>('/skills/library/personal/:id', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'write')) return;
    if (!await deletePersonalSkill(req.user!.id, req.params.id)) return reply.code(404).send({ error: '找不到 Skill' });
    removePersonalKnowledgeAccess(req.user!.id, { scope: 'personal', kind: 'skill', itemId: req.params.id });
    notifyOwnedPersonalSkillChange(req.user!.id, req.params.id, { operation: 'purge' });
    return { ok: true };
  });

  async function readGroup(loc:SkillLocation){
    return {key:loc.key,tool:loc.tool,toolLabel:loc.toolLabel,scope:loc.scope,
      label:loc.label,dir:loc.dir,readOnly:loc.readOnly,skills:await listSkillsIn(loc)};
  }

  app.get('/skills/workspace',async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    if(req.apiKeyGrants)return reply.code(403).send({error:'仅支持网页会话'});
    if(!requirePermission(req,reply,'agent_api','read'))return;
    const query=req.query as Record<string,unknown>;
    const ids=workspaceProjects.safeParse(query.project_ids);
    if(!ids.success || Object.keys(query).length!==1)return reply.code(400).send({error:'项目列表无效'});
    const userId=req.user!.id;
    // User and system directories are shared within this request only.
    let global:Promise<Awaited<ReturnType<typeof readGroup>>[]>|undefined;
    const projects=await Promise.all(ids.data.map(async project_id=>{
      const project=resolveProjectPath(userId,project_id);
      if(!project.ok)return {project_id,error:project.code};
      const locations=getLocations(project.path).filter(loc=>!privateResourcePath(loc.dir));
      global??=Promise.all(locations.filter(loc=>loc.scope!=='project').map(readGroup));
      const groups=await Promise.all(locations.filter(loc=>loc.scope==='project').map(readGroup));
      return {project_id,path:project.path,groups};
    }));
    const shared=await global;
    if(!stillAuthorizedRead(req))return reply.code(403).send({error:'读取权限已变化'});
    const rows=projects.map(({project_id,path,groups,error})=>{
      if(!groups)return {project_id,error};
      const current=resolveProjectPath(userId,project_id);
      return current.ok && current.path===path ? {project_id,data:{groups}} : {project_id,error:404};
    });
    return {projects:rows,global:rows.some(row=>row.data)?shared:[]};
  });

  // List a project's skills grouped by location (project + global references).
  app.get<{ Querystring: { project_id?: string } }>('/skills', async (req, reply) => {
    const r = resolveProjectPath(req.user!.id, req.query.project_id);
    if (!r.ok) return reply.status(r.code).send({ error: r.error });

    const groups=await Promise.all(getLocations(r.path).filter(loc=>!privateResourcePath(loc.dir)).map(readGroup));
    return { groups };
  });

  // Search supported public skill registries. ClawHub works without credentials;
  // skills.sh joins the aggregate when SKILLS_SH_TOKEN/VERCEL_OIDC_TOKEN is set.
  app.get<{ Querystring: { project_id?: string; q?: string } }>('/skills/marketplace/search', async (req, reply) => {
    const r = resolveProjectPath(req.user!.id, req.query.project_id);
    if (!r.ok) return reply.status(r.code).send({ error: r.error });
    const query = (req.query.q || '').trim();
    if (query.length === 1) return reply.status(400).send({ error: 'Search query must contain at least 2 characters' });
    if (query.length > 100) return reply.status(400).send({ error: 'Search query is too long' });

    if (!requirePermission(req, reply, 'agent_api')) return;
    reply.header('Cache-Control', 'private, no-store');
    const installed = await installedSkillIds(req.user!.id);
    const token = skillsShToken();
    const clawHubPromise = searchClawHub(query, installed);
    const skillsShPromise = token ? searchSkillsSh(query, installed, token) : null;
    const [clawHub, skillsSh] = await Promise.all([
      clawHubPromise.then((skills) => ({ ok: true as const, skills })).catch((error: unknown) => ({ ok: false as const, error: safeRemoteError('ClawHub', error) })),
      skillsShPromise
        ? skillsShPromise.then((skills) => ({ ok: true as const, skills })).catch((error: unknown) => ({ ok: false as const, error: safeRemoteError('skills.sh', error) }))
        : Promise.resolve(null),
    ]);

    const providers: MarketplaceProviderStatus[] = [
      {
        id: 'clawhub', label: 'ClawHub', enabled: true, ok: clawHub.ok,
        ...(!clawHub.ok ? { message: clawHub.error.message } : {}),
      },
      {
        id: 'skills.sh', label: 'skills.sh', enabled: !!token, ok: skillsSh?.ok === true,
        ...(!token ? { message: '配置 SKILLS_SH_TOKEN 后启用' } : skillsSh && !skillsSh.ok ? { message: skillsSh.error.message } : {}),
      },
    ];
    const skills = [
      ...(clawHub.ok ? clawHub.skills : []),
      ...(skillsSh?.ok ? skillsSh.skills : []),
    ];
    if (!providers.some((provider) => provider.ok)) {
      return reply.status(502).send({ error: 'Skill marketplaces are temporarily unavailable', providers });
    }
    if (!query) skills.sort((a, b) => b.downloads - a.downloads);
    return {
      query,
      skills: skills.slice(0, 36),
      providers,
    };
  });

  app.post<{ Body: { project_id?: string; provider?: string; slug?: string; ownerHandle?: string; skillId?: string } }>(
    '/skills/marketplace/install',
    async (req, reply) => {
      if (!requirePermission(req, reply, 'agent_api', 'write')) return;
      const body = req.body ?? {};
      const r = resolveProjectPath(req.user!.id, body.project_id);
      if (!r.ok) return reply.status(r.code).send({ error: r.error });
      const { provider, slug, ownerHandle, skillId } = body;
      if (!isValidSkillName(slug)) return reply.code(400).send({ error: 'Invalid skill name' });
      if (ownerHandle !== undefined && !isValidSkillName(ownerHandle)) {
        return reply.code(400).send({ error: 'Invalid marketplace owner' });
      }
      if (provider !== 'clawhub' && provider !== 'skills.sh') {
        return reply.code(400).send({ error: 'Unknown skill marketplace' });
      }
      if (provider === 'skills.sh' && (typeof skillId !== 'string' || !skillId.trim() || skillId.length > 300)) {
        return reply.code(400).send({ error: 'Invalid skills.sh skill id' });
      }
      const id = marketplacePackageId(provider, provider === 'clawhub' ? slug : skillId!);
      const directory = await personalSkillDirectory(req.user!.id, true);
      if (!directory) return reply.code(500).send({ error: '个人 Skill 库不可用' });
      const target = join(directory, id);
      if (existsSync(target) || activeInstalls.has(target)) {
        return reply.code(409).send({ error: '此 Skill 已下载或正在下载' });
      }
      activeInstalls.add(target);
      try {
        const token = provider === 'skills.sh' ? skillsShToken() : null;
        if (provider === 'skills.sh' && !token) throw new MarketplaceError('skills.sh is not configured on this server', 503);
        const files = provider === 'clawhub' ? await downloadClawHubSkill(slug, ownerHandle)
          : await downloadSkillsShSkill(skillId!, token!);
        const manifest = files.find(file => file.path === 'SKILL.md')!;
        const skill = platformSkillSummary(id, 'personal', manifest.contents);
        await writeSkillPackage(directory, target, files);
        notifyOwnedPersonalSkillChange(req.user!.id, id, { title: skill.name, operation: 'write' });
        const metadata = await stat(join(target, 'SKILL.md')).catch(() => undefined);
        return { ok: true, skill: { ...skill, ...(metadata && { updated_at: metadata.mtime.toISOString() }) } };
      } catch (error) {
        const safe = error instanceof MarketplaceError ? error : safeRemoteError(provider, error);
        req.log.warn({ provider, slug, err: error }, 'Skill marketplace install failed');
        return reply.status(safe.statusCode).send({ error: safe.message });
      } finally {
        activeInstalls.delete(target);
      }
    },
  );

  // Create a new skill (scaffolds <dir>/<name>/SKILL.md). Files inside are
  // then edited via the FileExplorer / /api/files endpoints. Project scope only.
  app.post<{ Params: { tool: string; scope: string }; Body: { project_id?: string; name: string; description?: string; content?: string } }>(
    '/skills/:tool/:scope',
    async (req, reply) => {
      const body = (req.body || {}) as { project_id?: string; name: string; description?: string; content?: string };
      const r = resolveProjectPath(req.user!.id, body.project_id);
      if (!r.ok) return reply.status(r.code).send({ error: r.error });

      const loc = findLocation(r.path, req.params.tool, req.params.scope);
      if (!loc) return reply.status(404).send({ error: 'Unknown skill location' });
      if (loc.readOnly) return reply.status(403).send({ error: 'This skill location is read-only' });

      const { name, description, content } = body;
      if (!isValidSkillName(name)) {
        return reply.status(400).send({ error: 'Invalid skill name — use letters, digits, dot, underscore or hyphen' });
      }
      const skillDir = resolveSkillDir(loc, name)!;
      if (existsSync(skillDir)) return reply.status(409).send({ error: 'A skill with this name already exists' });

      const skillBody = content && content.trim()
        ? content
        : `---\nname: ${name}\ndescription: ${description?.trim() || 'TODO: describe when this skill should be used.'}\n---\n\n# ${name}\n\nTODO: write the skill instructions here.\n`;
      await mkdir(skillDir, { recursive: true });
      await writeFile(join(skillDir, 'SKILL.md'), skillBody, 'utf-8');
      return { ok: true, tool: loc.tool, scope: loc.scope, dirName: name, path: skillDir };
    },
  );

  // Delete a skill (removes the whole skill directory). Project scope only.
  app.delete<{ Params: { tool: string; scope: string; name: string }; Querystring: { project_id?: string } }>(
    '/skills/:tool/:scope/:name',
    async (req, reply) => {
      const r = resolveProjectPath(req.user!.id, req.query.project_id);
      if (!r.ok) return reply.status(r.code).send({ error: r.error });

      const loc = findLocation(r.path, req.params.tool, req.params.scope);
      if (!loc) return reply.status(404).send({ error: 'Unknown skill location' });
      if (loc.readOnly) return reply.status(403).send({ error: 'This skill location is read-only' });
      const skillDir = resolveSkillDir(loc, req.params.name);
      if (!skillDir) return reply.status(400).send({ error: 'Invalid skill name' });
      if (!existsSync(skillDir)) return reply.status(404).send({ error: 'Skill not found' });

      await rm(skillDir, { recursive: true, force: true });
      return { ok: true };
    },
  );
};
