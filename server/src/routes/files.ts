import { FastifyPluginAsync, type FastifyRequest } from 'fastify';
import { opendir,readdir, stat, lstat, open, readFile, writeFile, rm, rename, cp, realpath, mkdir, type FileHandle } from 'fs/promises';
import { createHash } from 'node:crypto';
import { type Stats, constants, createReadStream, realpathSync } from 'fs';
import { Readable } from 'node:stream';
import { join, resolve, extname, dirname, basename, relative, isAbsolute, sep } from 'path';
import { execFile } from 'child_process';
import { userOwnsFilesystemPath, userOwnsProject, userHasProjectLevel, userProjectIds, userCanUseSessionTool,userCanReadArchivedOwnedSession } from '../auth.js';
import { getSession } from '../services/session-manager.js';
import { tabArtifactDirectory,tabFileAlias, tabFileAliasOwners, tabStorageRoot, tabUserFile, tabUserFileLocation } from '../services/tab-storage.js';
import { getDb } from '../db/index.js';
import { isProjectAttachment, isProjectUploadPath, projectUploadDirectory } from '../services/attachment-storage.js';
import { privateResourceLookup, privateResourcePath } from '../services/shared-resources/path-guard.js';
import { createDirectoryExport } from '../services/file-export-process.js';
import { DocumentPreviewError, previewOfficeDocumentDetailed, OFFICE_EXTENSIONS, SPREADSHEET_EXTENSIONS } from '../services/document-preview.js';
import { BinaryUploadError, binaryUploadLength, binaryUploadParser, saveBinaryUpload } from '../services/file-upload.js';
import { readFullPreviewText, readTextLineWindow, TextPreviewError } from '../services/text-file-preview.js';
import {requirePermission} from '../services/rbac.js';

const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon', avif: 'image/avif' };

const MEDIA_TYPES:Record<string,string>={mp4:'video/mp4',webm:'video/webm',ogv:'video/ogg',mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',m4a:'audio/mp4',flac:'audio/flac'};
const FONT_TYPES:Record<string,string>={woff:'font/woff',woff2:'font/woff2',ttf:'font/ttf',otf:'font/otf'};
function filePreviewType(extension: string): string {
  if(MEDIA_TYPES[extension])return MEDIA_TYPES[extension].startsWith('video/')?'video':'audio';
  if (extension === 'pdf') return 'pdf';
  if (IMAGE_TYPES[extension]) return 'image';
  if (SPREADSHEET_EXTENSIONS.has(extension)) return 'spreadsheet';
  if (['ppt', 'pptx', 'odp'].includes(extension)) return 'presentation';
  if (OFFICE_EXTENSIONS.has(extension)) return 'word';
  if (['csv', 'tsv'].includes(extension)) return 'csv';
  return 'text';
}

// Covers in-place saves and rename-over saves without opening or hashing file contents.
function fileVersion(info: Stats) {
  return createHash('sha256')
    .update([info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':'))
    .digest('base64url');
}

interface FileEntry {
  name: string;
  type: 'file' | 'directory';
  size: number;
  extension: string;
  modified_at: string;
}

function attachmentHeader(fileName: string) {
  const fallback = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

interface ProjectFileScope { root: string; realRoot: string }

function withinDirectory(path: string, root: string): boolean {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
}

// Only classify a missing read or stat target. Never authorize a read or write on
// the strength of an ancestor. A dangling or escaping symlink stays denied.
async function missingPathAncestor(path: string, root: string, realRoot = root, noLinks = false) {
  const absolute = resolve(path);
  if (!withinDirectory(absolute, root) && !withinDirectory(absolute, realRoot)) return null;
  let current = absolute;
  while (current !== root && current !== realRoot) {
    try {
      await lstat(current);
    } catch (error: any) {
      if (error.code !== 'ENOENT' || dirname(current) === current) return null;
      current = dirname(current);
      continue;
    }
    break;
  }
  if (current === absolute) return null;
  const canonical = await realpath(current).catch(() => null);
  if (!canonical || (noLinks ? canonical !== current : !withinDirectory(canonical, realRoot))) return null;
  return canonical;
}

async function withinProjectScope(path: string, scope: ProjectFileScope): Promise<boolean> {
  const absolute = resolve(path);
  // Uploads are returned under the canonical project root. Permit that path
  // as well as the registered spelling, but do not admit arbitrary aliases.
  if (!withinDirectory(absolute, scope.root) && !withinDirectory(absolute, scope.realRoot)) return false;
  try {
    let canonical: string;
    try {
      canonical = await realpath(absolute);
    } catch (error: any) {
      if (error.code !== 'ENOENT') return false;
      // A new upload/rename target may not exist, but its directory must.
      canonical = join(await realpath(dirname(absolute)), basename(absolute));
    }
    return withinDirectory(canonical, scope.realRoot);
  } catch {
    return false;
  }
}

export const fileRoutes: FastifyPluginAsync = async (app) => {
  const projectScopes = new WeakMap<FastifyRequest, ProjectFileScope>();
  const tabFiles = new WeakMap<FastifyRequest, FileHandle>();
  const releaseTabFile = async (req: FastifyRequest) => {
    const file = tabFiles.get(req);
    if (!file) return;
    tabFiles.delete(req);
    await file.close().catch(() => {});
  };
  app.addHook('onResponse', releaseTabFile);
  // Scoped to the file API; upload raw bytes without base64 expansion.
  app.addContentTypeParser('application/octet-stream', binaryUploadParser);
  app.addHook('preHandler', async (req, reply) => {
    const required=req.method==='GET'||req.routeOptions.url?.endsWith('/files/diff')?'read':'write';
    if(!requirePermission(req,reply,'agent_api',required))return;
    const query = (req.query || {}) as Record<string, unknown>;
    const body = (req.body || {}) as Record<string, unknown>;
    const paths = [query.path, body.path, body.pathA, body.pathB, body.src, body.dest_dir]
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    if (typeof query.path === 'string' && typeof query.filename === 'string' && !req.routeOptions.url?.endsWith('/files/upload')) paths.push(join(query.path, query.filename));
    if (typeof body.src==='string' && req.routeOptions.url?.endsWith('/files/move')) {
      const name = body.new_name ?? basename(body.src);
      if (typeof name!=='string' || !name || /[\\/\0]/.test(name) || name==='.' || name==='..')
        return reply.code(400).send({error:'Invalid new_name'});
      paths.push(join(typeof body.dest_dir==='string' ? body.dest_dir : dirname(resolve(body.src)),name));
    }
    const checkingStat = req.method === 'GET' && req.routeOptions.url?.endsWith('/files/stat');
    const missing = () => reply.code(404).send({error:'路径不存在或已被删除'});
    const recursiveOperation = /\/files\/(?:export|copy|move|delete)$/.test(req.routeOptions.url || '');
    if (req.method === 'GET' && /\/files\/(?:read|preview|stat|export)$/.test(req.routeOptions.url || '')
      && typeof query.path === 'string') {
      const original = query.path;
      const direct = tabUserFile(original);
      const aliases = direct ? [] : tabFileAliasOwners(original);
      const candidates = direct ? [direct] : aliases.flatMap(id => {
        const file = tabUserFile(tabFileAlias(id, original));
        return file ? [file] : [];
      });
      const absent = checkingStat && !direct && !aliases.length ? tabUserFileLocation(original) : undefined;
      if (absent) candidates.push(absent);
      for (const candidate of candidates) {
        const session = getSession(candidate.id);
        if (!session || query.project_id !== undefined && session.project_id !== query.project_id
          || !userCanUseSessionTool(req.user!.id, session.id, session.agent_id || session.cli_type || 'claude', session.mode === 'terminal' ? 'terminal' : 'session')
            && !userCanReadArchivedOwnedSession(req.user!.id,session.id)) continue;
        if (candidate === absent) {
          const root = tabStorageRoot();
          if (await missingPathAncestor(candidate.path, root, root, true)) return missing();
          continue;
        }
        let file: FileHandle | undefined;
        try {
          file = await open(candidate.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          const info = await file.stat();
          const current = await lstat(candidate.path);
          if (!info.isFile() || current.ino !== info.ino || current.dev !== info.dev
            || await realpath(process.platform === 'linux' ? `/proc/self/fd/${file.fd}` : candidate.path) !== candidate.path)
            throw Error('agent 文件在读取时发生变化');
          tabFiles.set(req, file);
          reply.raw.once('close', () => void releaseTabFile(req));
          query.path = candidate.path;
          return;
        } catch {
          await file?.close().catch(() => {});
        }
      }
      if (aliases.length) return reply.code(403).send({error:'agent 文件不可访问'});
    }
    if (paths.some(path => privateResourcePath(path, recursiveOperation))) {
      return reply.code(403).send({ error: '该路径由平台按账号管理，请使用相应的管理入口' });
    }
    // External attachments grant only individual-file reads, scoped to an
    // authorized project. Never turn this exception into directory/write access.
    if (req.method === 'GET' && /\/files\/(?:read|preview|stat|export)$/.test(req.routeOptions.url || '')
      && typeof query.path === 'string') {
      const ids = userProjectIds(req.user!.id);
      const projects = getDb().prepare('SELECT id,path FROM projects').all() as Array<{id:string;path:string}>;
      if (projects.some(project => ids.has(project.id)
        && (query.project_id === undefined || query.project_id === project.id)
        && isProjectAttachment(query.path as string, project.path))) return;
    }
    // Project explorers carry their project id; the server, not the browser,
    // determines the root. Even administrators cannot escape this view's root.
    // Unscoped clients (e.g. the existing global skills viewer) keep their own access rules.
    if (query.project_id !== undefined) {
      if (typeof query.project_id !== 'string' || !userHasProjectLevel(req.user!.id, query.project_id,required)) {
        return reply.status(403).send({ error: 'Project access denied' });
      }
      const project = getDb().prepare('SELECT path FROM projects WHERE id = ?').get(query.project_id) as { path: string } | undefined;
      if (!project) return reply.status(404).send({ error: 'Project not found' });
      let scope: ProjectFileScope;
      try { scope = { root: resolve(project.path), realRoot: await realpath(project.path) }; }
      catch { return reply.status(404).send({ error: 'Project directory not found' }); }
      projectScopes.set(req, scope);
      const checkedPaths = [...paths];
      if (req.routeOptions.url?.endsWith('/files/copy') && typeof body.src === 'string' && typeof body.dest_dir === 'string') checkedPaths.push(join(body.dest_dir, basename(body.src)));
      if (typeof query.path === 'string' && typeof query.filename === 'string' && !req.routeOptions.url?.endsWith('/files/upload')) checkedPaths.push(join(query.path, query.filename));
      for (const path of checkedPaths) {
        if (!(await withinProjectScope(path, scope)) && !isProjectUploadPath(path, scope.realRoot)) {
          if (checkingStat || (req.method === 'GET' && req.routeOptions.url?.endsWith('/files/read'))) {
            const ancestor = await missingPathAncestor(path, scope.root, scope.realRoot);
            if (ancestor && userOwnsFilesystemPath(req.user!.id, ancestor, required)) return missing();
          }
          return reply.status(403).send({ error: '只能访问当前项目目录及其子目录' });
        }
      }
      const source = typeof body.path === 'string' ? body.path : body.src;
      if (typeof source === 'string' && resolve(source) === scope.root
        && ['/files/delete', '/files/move'].some(route => req.routeOptions.url?.endsWith(route))) {
        return reply.status(403).send({ error: '不能删除、重命名或移动项目根目录' });
      }
    }
    const outside = paths.filter(path => !userOwnsFilesystemPath(req.user!.id, path,required));
    if (!outside.length) return;
    const allowedProjects = userProjectIds(req.user!.id);
    const uploadProjects = getDb().prepare('SELECT id,path FROM projects').all() as Array<{id:string;path:string}>;
    if (outside.some(path => !uploadProjects.some(project => allowedProjects.has(project.id)
      && userHasProjectLevel(req.user!.id,project.id,required) && isProjectUploadPath(path,project.path)))) {
      return reply.status(403).send({ error: 'Path is outside your assigned projects' });
    }
  });

  app.get<{Querystring:{session_id:string;directory?:string;offset?:string}}>('/files/artifacts', async (req,reply)=>{
    const {session_id:id,directory='',offset='0'}=req.query;
    if(typeof id!=='string'||!/^[-\w]{1,100}$/.test(id)||typeof directory!=='string'||directory.length>2048||
        directory&&directory.split('/').some(p=>!p||p.startsWith('.')||p.includes('\\')||p.includes('\0'))||
        typeof offset!=='string'||!/^\d{1,6}$/.test(offset))return reply.code(400).send({error:'交付物目录参数无效'});
    const session=getSession(id),user=req.user!.id;
    if(!session||session.created_by_user_id!==user||(!userCanUseSessionTool(user,id,session.agent_id||session.cli_type||'claude',
        session.mode==='terminal'?'terminal':'session')&&!userCanReadArchivedOwnedSession(user,id)))return reply.code(403).send({error:'无权查看该 agent 的交付物'});
    const root=tabArtifactDirectory(id);
    if(!root)return reply.code(403).send({error:'交付物目录不可用'});
    const path=join(root,directory);
    const files:{name:string;path:string;size:number;modified:string}[]=[],directories:string[]=[];
    let index=0;
    const entries:import('node:fs').Dirent[]=[];
    try{
      if(await realpath(path)!==path)return reply.code(403).send({error:'目录不可访问'});
      for await(const entry of await opendir(path)){
        if(req.raw.destroyed)break;
        if(index++<Number(offset))continue;
        if(index>Number(offset)+256)break;
        if(!entry.name.startsWith('.')&&!entry.isSymbolicLink())entries.push(entry);
      }
      // Only direct entries from the validated agent directory. Check every
      // component for links, and keep filesystem concurrency and ordering bounded.
      for(let start=0;start<entries.length && !req.raw.destroyed;start+=16){
        const batch=await Promise.all(entries.slice(start,start+16).map(async entry=>{
          const file=join(path,entry.name);
          if(await realpath(file).catch(()=>null)!==file)return;
          if(entry.isDirectory())return relative(root,file).split(sep).join('/');
          if(!entry.isFile())return;
          const info=await lstat(file).catch(()=>undefined);
          if(info?.isFile())return {path:file,name:entry.name,modified:info.mtime.toISOString(),size:info.size};
        }));
        for(const item of batch) {
          if(typeof item==='string')directories.push(item);
          else if(item)files.push(item);
        }
      }
      if(index>Number(offset)+256)return {files,directories,next_offset:index-1};
    }catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT')return reply.code(403).send({error:'无法读取交付物目录'});
    }
    return {files,directories};
  });

  async function uploadDirectory(req: FastifyRequest, directory: string): Promise<string> {
    const query = req.query as {project_id?:string};
    const scopes = getDb().prepare('SELECT id,path FROM projects').all() as Array<{id:string;path:string}>;
    const absolute = await realpath(resolve(directory));
    const candidates = scopes.flatMap(project => {
      if (query.project_id && query.project_id !== project.id) return [];
      try {
        const root = realpathSync(project.path);
        return withinDirectory(absolute, root) || isProjectUploadPath(absolute, root) ? [{...project,root}] : [];
      } catch { return []; }
    }).sort((a,b)=>b.root.length-a.root.length);
    const project = candidates[0];
    if (!project || !userHasProjectLevel(req.user!.id, project.id,'write')) throw Object.assign(new Error('Project access denied'),{code:'EACCES'});
    if (!(await stat(absolute)).isDirectory()) throw Object.assign(new Error('Upload path is not a directory'),{code:'ENOTDIR'});
    const target = isProjectUploadPath(absolute, project.root) ? absolute
      : join(projectUploadDirectory(project.root, true), relative(project.root, absolute));
    if (!isProjectUploadPath(target, project.root)) throw Object.assign(new Error('Unsafe upload directory'),{code:'EACCES'});
    await mkdir(target,{recursive:true,mode:0o711});
    return target;
  }

  app.post<{Body:{path:string;relative_path?:string}}>('/files/upload-directory',async(req,reply)=>{
    const {path,relative_path: child=''}=req.body||{};
    if(typeof path!=='string'||path.length>4096||typeof child!=='string'||child.length>4096||child.includes('\\')||child.includes('\0')||isAbsolute(child)||child.split('/').some(p=>p==='..'||p==='.'))return reply.code(400).send({error:'上传路径无效'});
    try {
      const root=await uploadDirectory(req,path),target=join(root,child);
      // Check existing symlinks and nested Git repositories before creating paths.
      const projects=getDb().prepare('SELECT path FROM projects').all() as Array<{path:string}>;
      if(!projects.some(project=>isProjectUploadPath(target,project.path)))return reply.code(403).send({error:'上传路径无效'});
      await mkdir(target,{recursive:true,mode:0o711});
      return {ok:true,path:target};
    }catch(error:any){return reply.code(error.code==='EACCES'?403:400).send({error:'无法创建平台上传目录'});}
  });

  app.post<{
    Querystring: { path: string; filename: string };
    Body: Readable;
  }>('/files/upload', async (req, reply) => {
    const { path: directory, filename } = req.query;
    if (typeof directory !== 'string' || !directory) {
      return reply.status(400).send({ error: 'Upload directory is required' });
    }
    if (typeof filename !== 'string' || !filename.trim() || filename === '.' || filename === '..'
      || /[\\/\x00-\x1f\x7f]/.test(filename)) {
      return reply.status(400).send({ error: 'Invalid filename' });
    }
    if (!(req.body instanceof Readable)) {
      return reply.status(400).send({ error: 'Expected binary file content' });
    }

    try {
      const expected = binaryUploadLength(req.headers['content-length']);
      const targetDirectory = await uploadDirectory(req, directory);
      const target = join(targetDirectory, filename);
      const size = await saveBinaryUpload(req.body, target, expected, 0o600);
      return { ok: true, path: target, size };
    } catch (error: any) {
      if (error instanceof BinaryUploadError) {
        if (error.statusCode === 413) reply.header('Connection', 'close');
        return reply.code(error.statusCode).send({ error: error.message });
      }
      if (error.code === 'EEXIST') return reply.status(409).send({ error: '同名文件已存在，未覆盖；请重命名后上传' });
      if (error.code === 'ENOENT') return reply.status(404).send({ error: 'Upload directory not found' });
      if (error.code === 'ENOTDIR') return reply.status(400).send({ error: 'Upload path is not a directory' });
      if (error.code === 'EACCES' || error.code === 'EPERM') return reply.status(403).send({ error: 'Permission denied' });
      return reply.status(500).send({ error: 'Failed to upload file' });
    }
  });

  app.post<{Body: {path: string}}>('/files/directory', async (req, reply) => {
    const path = req.body?.path;
    if (typeof path !== 'string' || !path.trim() || path.includes('\0')) return reply.code(400).send({error:'目录路径无效'});
    try {
      await mkdir(resolve(path),{mode:0o700});
      return {ok:true,created:true};
    } catch (error: any) {
      if (error.code === 'EEXIST') {
        const existing = await lstat(path);
        if (existing.isDirectory() && !existing.isSymbolicLink()) return {ok:true,created:false};
        return reply.code(409).send({error:'同名路径已存在且不是普通目录'});
      }
      if (error.code === 'ENOENT') return reply.code(404).send({error:'父目录不存在'});
      return reply.code(403).send({error:'无法创建目录，请检查路径和写入权限'});
    }
  });

  // List directory contents
  app.get<{
    Querystring: { path: string; showHidden?: string };
  }>('/files', async (req, reply) => {
    const dirPath = req.query.path;
    if (!dirPath) return reply.status(400).send({ error: 'path query parameter is required' });
    const showHidden = req.query.showHidden === 'true';

    const resolved = resolve(dirPath);

    try {
      const entries = await readdir(resolved, { withFileTypes: true });
      const files: FileEntry[] = [];

      const scope = projectScopes.get(req);
      for (let start=0; start<entries.length; start+=16) {
        const protectedPath = privateResourceLookup();
        const batch = entries.slice(start,start+16).filter(entry =>
          (showHidden || !entry.name.startsWith('.')) && entry.name !== 'node_modules'
          && !protectedPath(join(resolved,entry.name)));
        const results = await Promise.all(batch.map(async ({name}):Promise<FileEntry|undefined> => {
          try {
            const fullPath = join(resolved,name);
            if (scope && !(await withinProjectScope(fullPath, scope)) && !isProjectUploadPath(fullPath,scope.realRoot)) return;
            const stats = await stat(fullPath);
            return {
              name, type: stats.isDirectory() ? 'directory' : 'file', size: stats.size,
              extension: stats.isDirectory() ? '' : extname(name).slice(1),
              modified_at: stats.mtime.toISOString(),
            };
          } catch { /* Skip inaccessible or vanished files. */ }
        }));
        for (const entry of results) if (entry) files.push(entry);
      }

      // Sort: directories first, then alphabetical
      files.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      return { path: resolved, files };
    } catch (err: any) {
      if (err.code === 'ENOENT') return reply.status(404).send({ error: 'Directory not found' });
      if (err.code === 'ENOTDIR') return reply.status(400).send({ error: 'Path is not a directory' });
      return reply.status(500).send({ error: 'Failed to read directory' });
    }
  });

  // Determine path kind without trying to decode a directory as a document.
  // The shared preHandler applies the same project and private-file boundaries.
  app.get<{Querystring:{path:string}}>('/files/stat',async(req,reply)=>{
    const path=req.query.path;
    if(typeof path!=='string'||!path||path.includes('\0'))return reply.code(400).send({error:'有效的路径参数不能为空'});
    try {
      const resolved=resolve(path),info=await (tabFiles.get(req)?.stat() ?? stat(resolved));
      reply.header('Cache-Control','no-store');
      if(info.isFile())return {path:resolved,type:'file',version:fileVersion(info)};
      return {path:resolved,type:info.isDirectory()?'directory':'other'};
    } catch(error:any) {
      if(error.code==='ENOENT'||error.code==='ENOTDIR')return reply.code(404).send({error:'路径不存在或已被删除'});
      if(error.code==='EACCES'||error.code==='EPERM')return reply.code(403).send({error:'没有权限访问此路径'});
      return reply.code(500).send({error:'无法读取路径信息'});
    }
  });

  // Read file contents (for the file viewer)
  app.get<{
    Querystring: { path: string; line?: string };
  }>('/files/read', async (req, reply) => {
    const { path: filePath, line } = req.query;
    if (!filePath) return reply.status(400).send({ error: 'path query parameter is required' });
    const targetLine = Number(line);
    if (line !== undefined && (typeof line !== 'string' || !/^[1-9]\d*$/.test(line) || !Number.isSafeInteger(targetLine))) {
      return reply.status(400).send({ error: 'line must be a positive integer' });
    }

    const resolved = resolve(filePath);
    const tabFile = tabFiles.get(req);
    let file: FileHandle | undefined;
    try {
      file = tabFile ?? await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK);
      const stats = await file.stat();
      if (!stats.isFile()) return reply.status(400).send({ error: 'Path is not a file' });
      const ext = extname(resolved).slice(1).toLowerCase();
      const kind = filePreviewType(ext);
      reply.header('Cache-Control', 'no-store');
      const info = { path: resolved, extension: ext, size: stats.size, version: fileVersion(stats) };
      if (kind !== 'text' && kind !== 'csv') {
        return { ...info, content: '', previewType: kind };
      }
      if (stats.size > 5 * 1024 * 1024) {
        if (line === undefined) return reply.status(413).send({ error: 'Text preview too large (max 5MB)' });
        const window = await readTextLineWindow(file, stats.size, targetLine, () => reply.raw.destroyed);
        if (reply.raw.destroyed) return;
        if (!window) return reply.status(416).send({ error: `文件中找不到第 ${targetLine} 行` });
        return { ...info, ...window, previewType: 'text' };
      }

      const content = await readFullPreviewText(file, stats.size);
      const previewType = ext === 'drawio' || /^\s*(?:<\?xml[^>]*>\s*)?<(?:mxfile|mxGraphModel)(?:\s|>)/.test(content) ? 'drawio' : kind;

      return { ...info, content, previewType };
    } catch (err: any) {
      if (reply.raw.destroyed) return;
      if (err instanceof TextPreviewError) return reply.status(415).send({ error: err.message });
      if (err.code === 'ENOENT') return reply.status(404).send({ error: 'File not found' });
      return reply.status(500).send({ error: 'Failed to read file' });
    } finally {
      if (file && !tabFile) await file.close();
    }
  });

  // Binary previews use the same project boundary and user authorization hook.
  app.get<{ Querystring: { path: string } }>('/files/preview', async (req, reply) => {
    if (!req.query.path) return reply.status(400).send({ error: 'path is required' });
    const path = resolve(req.query.path);
    const extension = extname(path).slice(1).toLowerCase();
    if (extension !== 'pdf' && !OFFICE_EXTENSIONS.has(extension) && !IMAGE_TYPES[extension] && !MEDIA_TYPES[extension] && !FONT_TYPES[extension]) return reply.status(415).send({ error: 'Unsupported document preview' });
    try {
      const tabFile = tabFiles.get(req);
      const info = await (tabFile?.stat() ?? stat(path));
      const stream = (range?: {start:number;end:number}) =>
        tabFile?.createReadStream({ ...range, autoClose: false }) ?? createReadStream(path, range);
      if (!info.isFile()) return reply.status(400).send({ error: 'Path is not a file' });
      const office = OFFICE_EXTENSIONS.has(extension);
      if (info.size > (office ? 20 : 50) * 1024 * 1024) {
        return reply.status(413).send({ error: office ? 'Office 预览最大支持 20 MB' : '预览最大支持 50 MB' });
      }
      reply.header('Cache-Control', 'no-store');
      reply.header('X-Content-Type-Options', 'nosniff');
      const spreadsheet = SPREADSHEET_EXTENSIONS.has(extension);
      reply.header('Content-Type', IMAGE_TYPES[extension] || MEDIA_TYPES[extension] || FONT_TYPES[extension] || (spreadsheet ? 'text/html; charset=utf-8' : 'application/pdf'));
      reply.header('Content-Disposition', attachmentHeader(basename(path)));
      reply.header('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      if(MEDIA_TYPES[extension]){
        reply.header('Accept-Ranges','bytes');
        if(req.headers.range){
          const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);let start=0,end=info.size-1;
          if(match){if(match[1]){start=Number(match[1]);if(match[2])end=Math.min(end,Number(match[2]));}else if(match[2])start=Math.max(0,info.size-Number(match[2]));}
          if(!match||start>end||start<0||start>=info.size||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)){return reply.header('Content-Range',`bytes */${info.size}`).code(416).send();}
          return reply.header('Content-Range',`bytes ${start}-${end}/${info.size}`).header('Content-Length',end-start+1).code(206).send(stream({start,end}));
        }
        reply.header('Content-Length',info.size);
      }
      if (!office) return reply.send(stream());
      const document = await previewOfficeDocumentDetailed(await (tabFile?.readFile() ?? readFile(path)), extension);
      const fonts={...document.fonts,substitutions:document.fonts.substitutions.slice(0,8),omitted:Math.max(0,document.fonts.substitutions.length-8)};
      while(encodeURIComponent(JSON.stringify(fonts)).length>6000&&fonts.substitutions.length){fonts.substitutions.pop();fonts.omitted++;}
      reply.header('X-Preview-Fonts',encodeURIComponent(JSON.stringify(fonts)));
      return reply.send(document.content);
    } catch (error: any) {
      reply.removeHeader('Content-Type');
      reply.removeHeader('Content-Disposition');
      if (error instanceof DocumentPreviewError) return reply.status(error.statusCode).send({ error: error.message });
      if (error.code === 'ENOENT') return reply.status(404).send({ error: 'File not found' });
      return reply.status(500).send({ error: 'Failed to preview document' });
    }
  });

  // Export a file as-is or stream a portable ZIP for a directory. Symlinks and
  // special files are intentionally skipped by streamDirectoryZip.
  app.get<{
    Querystring: { path: string };
  }>('/files/export', async (req, reply) => {
    const targetPath = req.query.path;
    if (!targetPath) return reply.status(400).send({ error: 'path query parameter is required' });

    const resolved = resolve(targetPath);
    const tabFile = tabFiles.get(req);
    let stats;
    try {
      stats = await (tabFile?.stat() ?? lstat(resolved));
    } catch (err: any) {
      if (err.code === 'ENOENT') return reply.status(404).send({ error: 'Path not found' });
      return reply.status(500).send({ error: 'Failed to inspect export path' });
    }

    if (stats.isFile()) {
      const fileName = basename(resolved);
      reply.header('Content-Type', 'application/octet-stream');
      reply.header('Content-Length', stats.size);
      reply.header('Content-Disposition', attachmentHeader(fileName));
      reply.header('Cache-Control', 'no-store');
      return reply.send(tabFile?.createReadStream({autoClose:false}) ?? createReadStream(resolved));
    }

    if (!stats.isDirectory()) {
      return reply.status(400).send({ error: 'Only files and directories can be exported' });
    }

    const directoryName = basename(resolved) || 'export';
    const directoryExport = createDirectoryExport(resolved);
    const cancelExport = () => directoryExport.cancel();
    reply.raw.once('close', cancelExport);

    let exportReady;
    try {
      exportReady = await directoryExport.ready;
    } catch (error) {
      reply.raw.removeListener('close', cancelExport);
      if (reply.raw.destroyed) return reply;
      const message = error instanceof Error ? error.message : 'Failed to create directory export';
      return reply.status(500).send({ error: message });
    }

    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', attachmentHeader(`${directoryName}.zip`));
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Export-Estimated-Size', exportReady.estimatedSize);
    reply.header('X-Export-Source-Bytes', exportReady.sourceBytes);
    reply.header('X-Export-Entry-Count', exportReady.entryCount);
    return reply.send(exportReady.stream);
  });

  // Write file contents
  app.put<{
    Body: { path: string; content: string; expectedContent?: string | null };
  }>('/files/write', async (req, reply) => {
    const { path: filePath, content, expectedContent } = req.body || {};
    if (!filePath) return reply.status(400).send({ error: 'path is required' });
    if (typeof content !== 'string') return reply.status(400).send({ error: 'content is required' });

    const resolved = resolve(filePath);

    try {
      // Null means that the editor observed a missing file. Publish only a
      // complete file, and never replace a concurrent creation or a symlink.
      if (expectedContent === null) {
        const scope = projectScopes.get(req);
        if (!scope || !['CLAUDE.md','AGENTS.md','.claude/settings.json'].some(name => join(scope.root,name) === resolved)) {
          return reply.code(400).send({error:'Creation requires a scoped project instruction file'});
        }
        const directory = await realpath(dirname(resolved));
        if (directory !== join(scope.realRoot, relative(scope.root, dirname(resolved)))) {
          return reply.code(403).send({error:'Project configuration directory cannot be a link'});
        }
        const bytes = Buffer.from(content);
        const size = await saveBinaryUpload(Readable.from([bytes]), join(directory,basename(resolved)), bytes.length, 0o600);
        return {ok:true, size};
      }
      // An omitted or string precondition still requires an existing file.
      await stat(resolved);
      if (expectedContent !== undefined) {
        if (typeof expectedContent !== 'string') return reply.status(400).send({ error: 'expectedContent must be a string' });
        const currentContent = await readFile(resolved, 'utf-8');
        if (currentContent !== expectedContent) {
          return reply.status(409).send({ error: 'File changed on disk; reload it before saving' });
        }
      }
      await writeFile(resolved, content, 'utf-8');
      const newStats = await stat(resolved);
      return { ok: true, size: newStats.size };
    } catch (err: any) {
      if (err.code === 'ENOENT') return reply.status(404).send({ error: 'File not found' });
      if (err.code === 'EEXIST') return reply.code(409).send({error:'File already exists'});
      return reply.status(500).send({ error: 'Failed to write file' });
    }
  });

  // Diff two files (unified diff output)
  app.post<{
    Body: { pathA: string; pathB: string };
  }>('/files/diff', async (req, reply) => {
    const { pathA, pathB } = req.body || {};
    if (!pathA || !pathB) return reply.status(400).send({ error: 'pathA and pathB are required' });

    const resolvedA = resolve(pathA);
    const resolvedB = resolve(pathB);

    // Verify both files exist
    try { await stat(resolvedA); } catch { return reply.status(404).send({ error: `File not found: ${pathA}` }); }
    try { await stat(resolvedB); } catch { return reply.status(404).send({ error: `File not found: ${pathB}` }); }

    return new Promise((resolvePromise) => {
      // Use -U3 for 3-line context (default) and histogram algorithm for better hunk splitting.
      // git diff --no-index exits 1 when files differ — that's not an error.
      execFile(
        'git',
        ['diff', '--no-index', '-U1', '--diff-algorithm=histogram', '--', resolvedA, resolvedB],
        { maxBuffer: 5 * 1024 * 1024 },
        (err, stdout) => {
          // Exit code 1 = files differ (normal), 0 = identical
          if (err && err.code !== 1) {
            // Fallback to diff -u if git not available
            execFile(
              'diff',
              ['-u', resolvedA, resolvedB],
              { maxBuffer: 5 * 1024 * 1024 },
              (err2, stdout2) => {
                reply.send({ diff: stdout2 || '' });
                resolvePromise(undefined);
              }
            );
            return;
          }
          reply.send({ diff: stdout || '' });
          resolvePromise(undefined);
        }
      );
    });
  });

  // Delete a file or directory (recursive for directories)
  app.post<{
    Body: { path: string };
  }>('/files/delete', async (req, reply) => {
    const { path: targetPath } = req.body || {};
    if (!targetPath) return reply.status(400).send({ error: 'path is required' });
    const resolved = resolve(targetPath);

    try {
      await stat(resolved);
    } catch {
      return reply.status(404).send({ error: 'Path not found' });
    }

    try {
      await rm(resolved, { recursive: true, force: false });
      return { ok: true };
    } catch (err: any) {
      if (err.code === 'EACCES' || err.code === 'EPERM') {
        return reply.status(403).send({ error: 'Permission denied', detail: err.message });
      }
      return reply.status(500).send({ error: 'Failed to delete', detail: err.message });
    }
  });

  // A single move may change either the directory, the name, or both.
  app.post<{Body:{src:string;dest_dir?:string;new_name?:string}}>('/files/move', async (req,reply)=>{
    const {src,dest_dir:destDir,new_name:newName}=req.body ?? {};
    if (typeof src!=='string' || !src || (destDir===undefined && newName===undefined)
      || (destDir!==undefined && (typeof destDir!=='string' || !destDir))
      || (newName!==undefined && (typeof newName!=='string' || !newName || /[\\/\0]/.test(newName) || newName==='.' || newName==='..'))
      || Object.keys(req.body).some(key=>!['src','dest_dir','new_name'].includes(key)))
      return reply.code(400).send({error:'Provide src and dest_dir or a single new_name'});
    const resolvedSrc=resolve(src);
    const resolvedDestDir=destDir===undefined ? dirname(resolvedSrc) : resolve(destDir);
    const dest=join(resolvedDestDir,newName ?? basename(resolvedSrc));

    if (resolvedSrc === dest) {
      return reply.status(400).send({ error: 'Source and destination are the same' });
    }
    // Prevent moving a directory into itself or its descendants
    if (resolvedDestDir === resolvedSrc || resolvedDestDir.startsWith(resolvedSrc + '/')) {
      return reply.status(400).send({ error: 'Cannot move a folder into itself' });
    }

    try {
      await stat(resolvedSrc);
    } catch {
      return reply.status(404).send({ error: 'Source not found' });
    }
    try {
      const ds = await stat(resolvedDestDir);
      if (!ds.isDirectory()) return reply.status(400).send({ error: 'Destination is not a directory' });
    } catch {
      return reply.status(404).send({ error: 'Destination directory not found' });
    }
    try {
      await lstat(dest);
      return reply.status(409).send({ error: 'A file or folder with that name already exists at the destination' });
    } catch (err: any) {
      if (err.code !== 'ENOENT') {
        return reply.status(500).send({ error: 'Failed to check destination', detail: err.message });
      }
    }

    try {
      await rename(resolvedSrc, dest);
      return { ok: true, path: dest };
    } catch (err: any) {
      // Cross-device — fall back to copy + delete
      if (err.code === 'EXDEV') {
        try {
          await cp(resolvedSrc, dest, { recursive: true, errorOnExist: true, force: false });
          await rm(resolvedSrc, { recursive: true, force: false });
          return { ok: true, path: dest };
        } catch (err2: any) {
          return reply.status(500).send({ error: 'Failed to move across volumes', detail: err2.message });
        }
      }
      return reply.status(500).send({ error: 'Failed to move', detail: err.message });
    }
  });

  // Copy a file or directory (recursive). Refuses to overwrite existing destination.
  app.post<{
    Body: { src: string; dest_dir: string };
  }>('/files/copy', async (req, reply) => {
    const { src, dest_dir: destDir } = req.body || {};
    if (!src || typeof src !== 'string' || !destDir || typeof destDir !== 'string') return reply.status(400).send({ error: 'src and dest_dir are required' });

    const resolvedSrc = resolve(src);
    const resolvedDestDir = resolve(destDir);
    const dest = join(resolvedDestDir, basename(resolvedSrc));

    if (resolvedSrc === dest) {
      return reply.status(400).send({ error: 'Source and destination are the same' });
    }
    // Prevent copying a directory into itself or its descendants
    if (resolvedDestDir === resolvedSrc || resolvedDestDir.startsWith(resolvedSrc + '/')) {
      return reply.status(400).send({ error: 'Cannot copy a folder into itself' });
    }

    try {
      await stat(resolvedSrc);
    } catch {
      return reply.status(404).send({ error: 'Source not found' });
    }
    try {
      const ds = await stat(resolvedDestDir);
      if (!ds.isDirectory()) return reply.status(400).send({ error: 'Destination is not a directory' });
    } catch {
      return reply.status(404).send({ error: 'Destination directory not found' });
    }
    try {
      await lstat(dest);
      return reply.status(409).send({ error: 'A file or folder with that name already exists at the destination' });
    } catch (err: any) {
      if (err.code !== 'ENOENT') {
        return reply.status(500).send({ error: 'Failed to check destination', detail: err.message });
      }
    }

    try {
      await cp(resolvedSrc, dest, { recursive: true, errorOnExist: true, force: false });
      return { ok: true, path: dest };
    } catch (err: any) {
      return reply.status(500).send({ error: 'Failed to copy', detail: err.message });
    }
  });

};
