import { FastifyPluginAsync } from 'fastify';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { gitReader } from '../services/git-reader.js';
import {runGit as git,safeGitEnv} from '../services/git-config.js';
import {selectsOnly, isAdmin, userOwnsFilesystemPath } from '../auth.js';
import {requirePermission} from '../services/rbac.js';

const execFileAsync = promisify(execFile);

async function isGitRepo(path: string, run = git): Promise<boolean> {
  try {
    return (await run(path, ['rev-parse', '--is-inside-work-tree'])).trim()==='true';
  } catch (error) {
    const failure=error as {stderr?:string;code?:string};
    if(/not a git repository/i.test(failure.stderr||''))return false;
    throw Object.assign(Error(/dubious ownership/i.test(failure.stderr||'')?'Git 拒绝访问该仓库，请检查目录归属与授权':'无法检测 Git 仓库，请检查目录访问权限和 Git 安装'),{statusCode:503,code:'GIT_REPOSITORY_UNAVAILABLE'});
  }
}

function validGitHubName(value: string): boolean {
  return value.length > 0
    && value.length <= 100
    && /^[A-Za-z0-9_.-]+$/.test(value)
    && !value.startsWith('-');
}

function validGitRefInput(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255 || value.startsWith('-')) return false;
  if (value.includes('..') || value.includes('@{') || value.includes('//')) return false;
  if (value.split('/').some((part) => !part || part.startsWith('-') || part.startsWith('.') || part.endsWith('.lock'))) return false;
  if (value.endsWith('/') || value.endsWith('.')) return false;
  for (const character of value) {
    if (character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127 || '~^:?*[\\'.includes(character)) return false;
  }
  return true;
}

export const gitRoutes: FastifyPluginAsync = async (app) => {
  const {read:readGit,close} = gitReader();
  app.addHook('onClose',close);

  // Resolve the revision and verify the worktree in the same Git process.
  // On failure distinguish a missing repository from an invalid revision.
  async function checkedRevision(path:string,args:string[]) {
    try {
      const output=await readGit(path,['rev-parse','--is-inside-work-tree',...args]);
      const [inside,value]=output.trim().split(/\r?\n/);
      if (inside==='false') return null;
      if (inside==='true' && value) return {value};
      throw Error('无法解析 Git 版本');
    } catch (error) {
      if (!await isGitRepo(path,readGit)) return null;
      return {error:error as Error};
    }
  }

  app.setErrorHandler((error,_req,reply)=>{if(error instanceof Error&&(error as Error&{code?:string}).code==='GIT_REPOSITORY_UNAVAILABLE')return reply.code(503).send({error:error.message});return reply.send(error);});
  app.addHook('preHandler', async (req, reply) => {
    if(!requirePermission(req,reply,'agent_api',req.method==='GET'?'read':'write'))return;
    const query = (req.query || {}) as Record<string, unknown>;
    const body = (req.body || {}) as Record<string, unknown>;
    const paths = [query.path,body.path].filter((value):value is string=>typeof value==='string' && !!value);
    if (paths.some(path=>!userOwnsFilesystemPath(req.user!.id,path,req.method==='GET'?'read':'write'))) {
      return reply.status(403).send({ error: 'Project not assigned to this user' });
    }
    if (!paths.length && req.url.startsWith('/git/gh-accounts') && !isAdmin(req.user!.id)) {
      return reply.status(403).send({ error: 'Admin only' });
    }
  });

  // GET /git/status — branch name + changed files
  app.get<{ Querystring: { path: string } }>('/git/status', async (req, reply) => {
    const { path } = req.query;
    if (!path) return reply.status(400).send({ error: 'path is required' });
    if (selectsOnly(req,'branch')) {
      const head=await checkedRevision(path,['--abbrev-ref','HEAD']);
      if (!head) return reply.status(400).send({ error: 'Not a git repository' });
      if (head.value) return {branch:head.value};
      // An unborn branch still has a symbolic HEAD.
      try { return {branch:(await readGit(path,['symbolic-ref','--short','HEAD'])).trim()}; }
      catch { return reply.status(500).send({error:head.error?.message}); }
    }
    if (!(await isGitRepo(path,readGit))) return reply.status(400).send({ error: 'Not a git repository' });

    try {
      const branchName = readGit(path, ['symbolic-ref', '--short', 'HEAD'])
        .catch(()=>readGit(path, ['rev-parse', '--abbrev-ref', 'HEAD']));
      const [branchOut, statusOut, aheadBehindOut, remoteOut] = await Promise.all([
        branchName,
        readGit(path, ['status', '--porcelain=v1']),
        readGit(path, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']).catch(() => ''),
        readGit(path, ['remote', 'get-url', 'origin']).catch(() => ''),
      ]);

      const branch = branchOut.trim();
      let ahead = 0;
      let behind = 0;
      if (aheadBehindOut.trim()) {
        const parts = aheadBehindOut.trim().split(/\s+/);
        ahead = parseInt(parts[0]) || 0;
        behind = parseInt(parts[1]) || 0;
      }

      const files = statusOut
        .split('\n')
        .filter((l) => l.length > 0)
        .map((line) => {
          const x = line[0]; // index status
          const y = line[1]; // worktree status
          const filePath = line.slice(3);
          return { x, y, path: filePath };
        });

      // Convert git remote URL to GitHub web URL
      let remoteUrl: string | null = null;
      const raw = remoteOut.trim();
      if (raw) {
        // SSH: git@github.com:user/repo.git → https://github.com/user/repo
        // HTTPS: https://github.com/user/repo.git → https://github.com/user/repo
        const sshMatch = raw.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
        if (sshMatch) remoteUrl = `https://${sshMatch[1]}/${sshMatch[2]}`;
        else if (raw.startsWith('http')) remoteUrl = raw.replace(/\.git$/, '');
      }

      return { branch, ahead, behind, files, remoteUrl };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // GET /git/log — recent commits
  app.get<{ Querystring: { path: string; limit?: string } }>('/git/log', async (req, reply) => {
    const { path, limit } = req.query;
    if (!path) return reply.status(400).send({ error: 'path is required' });
    if (!(await isGitRepo(path,readGit))) return reply.status(400).send({ error: 'Not a git repository' });

    try {
      const n = Math.max(1, Math.min(parseInt(limit || '20') || 20, 100));
      const out = await readGit(path, [
        'log',
        `-${n}`,
        '--format=%H%n%an%n%aI%n%s',
      ]);

      const lines = out.split('\n').filter((l) => l.length > 0);
      const commits = [];
      for (let i = 0; i + 3 < lines.length; i += 4) {
        commits.push({
          hash: lines[i],
          author: lines[i + 1],
          date: lines[i + 2],
          message: lines[i + 3],
        });
      }

      return { commits };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // GET /git/show — files changed in a specific commit + its diff
  app.get<{ Querystring: { path: string; hash: string; ignoreWhitespace?: string; fullFile?: string } }>('/git/show', async (req, reply) => {
    const { path, hash, ignoreWhitespace, fullFile } = req.query;
    if (!path) return reply.status(400).send({ error: 'path is required' });
    if (!hash) return reply.status(400).send({ error: 'hash is required' });
    const revision=await checkedRevision(path,['--verify','--end-of-options',`${hash}^{commit}`]);
    if (!revision) return reply.status(400).send({ error: 'Not a git repository' });
    if (revision.error) return reply.status(500).send({error:revision.error.message});

    try {
      const commit=revision.value;
      const showArgs = ['show', '--format=', commit];
      if (ignoreWhitespace === 'true') showArgs.push('-w');
      if (fullFile === 'true') showArgs.push('-U99999');
      const [nameStatusOut, diffOut] = await Promise.all([
        readGit(path, ['diff-tree', '--no-commit-id', '-r', '--name-status', commit]),
        selectsOnly(req,'files.path','files.status') ? '' : readGit(path, showArgs),
      ]);

      const files = nameStatusOut
        .split('\n')
        .filter((l) => l.length > 0)
        .map((line) => {
          const [status, ...rest] = line.split('\t');
          return { status: status.trim(), path: rest.join('\t').trim() };
        });

      return { files, diff: diffOut };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // GET /git/diff — diff for a file or all changes
  app.get<{ Querystring: { path: string; file?: string; staged?: string; ignoreWhitespace?: string; fullFile?: string } }>(
    '/git/diff',
    async (req, reply) => {
      const { path, file, staged, ignoreWhitespace, fullFile } = req.query;
      if (!path) return reply.status(400).send({ error: 'path is required' });
      if (!(await isGitRepo(path,readGit))) return reply.status(400).send({ error: 'Not a git repository' });

      try {
        const args = ['diff'];
        if (staged === 'true') args.push('--cached');
        if (ignoreWhitespace === 'true') args.push('-w');
        if (fullFile === 'true') args.push('-U99999');
        if (file) args.push('--', file);
        const diff = await readGit(path, args);
        return { diff };
      } catch (err: any) {
        return reply.status(500).send({ error: err.message });
      }
    }
  );

  app.put<{Body:{path:string;files:string[];staged:boolean}}>('/git/index', async (req,reply)=>{
    const {path,files,staged}=req.body ?? {};
    if (typeof path!=='string' || !path || typeof staged!=='boolean' || !Array.isArray(files)
      || !files.length || files.some(file=>typeof file!=='string'||!file)
      || Object.keys(req.body).some(key=>!['path','files','staged'].includes(key)))
      return reply.code(400).send({error:'Expected path, files and a boolean staged'});
    if (!(await isGitRepo(path))) return reply.code(400).send({error:'Not a git repository'});
    try {
      await git(path, ['--literal-pathspecs', ...(staged ? ['add'] : ['restore','--staged']), '--', ...files]);
      return {ok:true,staged};
    } catch (error:any) {
      return reply.code(500).send({error:error.message});
    }
  });

  // POST /git/commit — commit with message
  app.post<{ Body: { path: string; message: string } }>('/git/commit', async (req, reply) => {
    const { path, message } = req.body || {};
    if (!path) return reply.status(400).send({ error: 'path is required' });
    if (!message?.trim()) return reply.status(400).send({ error: 'message is required' });
    if (!(await isGitRepo(path))) return reply.status(400).send({ error: 'Not a git repository' });

    try {
      const out = await git(path, ['commit', '-m', message]);
      return { ok: true, output: out.trim() };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // POST /git/push — push to remote
  app.post<{ Body: { path: string } }>('/git/push', async (req, reply) => {
    const { path } = req.body || {};
    if (!path) return reply.status(400).send({ error: 'path is required' });
    if (!(await isGitRepo(path))) return reply.status(400).send({ error: 'Not a git repository' });

    try {
      const out = await git(path, ['push']);
      return { ok: true, output: out.trim() };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // POST /git/discard — discard working-tree changes for a file
  app.post<{ Body: { path: string; files: string[] } }>('/git/discard', async (req, reply) => {
    const { path, files } = req.body || {};
    if (!path) return reply.status(400).send({ error: 'path is required' });
    if (!files?.length) return reply.status(400).send({ error: 'files array is required' });
    if (!(await isGitRepo(path))) return reply.status(400).send({ error: 'Not a git repository' });

    try {
      await git(path, ['checkout', '--', ...files]);
      return { ok: true };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // GET /git/branches — list local + remote branches
  app.get<{ Querystring: { path: string } }>('/git/branches', async (req, reply) => {
    const { path } = req.query;
    if (!path) return reply.status(400).send({ error: 'path is required' });
    const head=await checkedRevision(path,['--abbrev-ref','HEAD']);
    if (!head) return reply.status(400).send({ error: 'Not a git repository' });
    if (head.error) return reply.status(500).send({error:head.error.message});
    const current=head.value;
    if (selectsOnly(req,'current')) return {current};
    try {
      const out = await readGit(path, ['branch', '-a', '--format=%(refname:short)\t%(HEAD)\t%(upstream:short)']);

      const branches = out
        .split('\n')
        .filter(l => l.length > 0)
        .map(line => {
          const [name, head, tracking] = line.split('\t');
          return { name, current: head === '*', remote: name.startsWith('origin/'), tracking: tracking || undefined };
        })
        .filter(b => b.name !== 'origin/HEAD');

      return { branches, current };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // POST /git/checkout — switch branch
  app.post<{ Body: { path: string; branch: string; isRemote?: boolean } }>('/git/checkout', async (req, reply) => {
    const { path, branch, isRemote } = req.body || {};
    if (!path) return reply.status(400).send({ error: 'path is required' });
    if (!validGitRefInput(branch)) return reply.status(400).send({ error: 'A valid branch is required' });
    if (!(await isGitRepo(path))) return reply.status(400).send({ error: 'Not a git repository' });

    try {
      if (isRemote) {
        const localName = branch.replace(/^origin\//, '');
        await git(path, ['switch', '-c', localName, '--track', branch]);
      } else {
        await git(path, ['switch', '--', branch]);
      }
      return { ok: true };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // POST /git/fetch — fetch from remote
  app.post<{ Body: { path: string } }>('/git/fetch', async (req, reply) => {
    const { path } = req.body || {};
    if (!path) return reply.status(400).send({ error: 'path is required' });
    if (!(await isGitRepo(path))) return reply.status(400).send({ error: 'Not a git repository' });

    try {
      const out = await git(path, ['fetch', '--prune']);
      return { ok: true, output: out.trim() };
    } catch (err: any) {
      return reply.status(500).send({ error: err.message });
    }
  });

  // GET /git/gh-accounts — list GitHub user + orgs available via gh CLI
  app.get('/git/gh-accounts', async (_req, reply) => {
    try {
      // Get the authenticated user's login
      const { stdout: userOut } = await execFileAsync('gh', ['api', '/user', '--jq', '.login'], {
        env: safeGitEnv(), encoding: 'utf8', maxBuffer: 1024 * 1024,
      });
      const username = userOut.trim();
      if (!username) return { accounts: [] };

      // Get organizations the user belongs to
      const { stdout: orgsOut } = await execFileAsync('gh', ['api', '/user/orgs', '--jq', '.[].login'], {
        env: safeGitEnv(), encoding: 'utf8', maxBuffer: 1024 * 1024,
      }).catch(() => ({ stdout: '' }));
      const orgs = orgsOut.split('\n').map(l => l.trim()).filter(Boolean);

      return { accounts: [username, ...orgs] };
    } catch {
      return { accounts: [] };
    }
  });

  // POST /git/create-repo — initialize git repo and create GitHub remote
  app.post<{ Body: { path: string; name?: string; owner?: string; private?: boolean; defaultBranch?: string } }>('/git/create-repo', async (req, reply) => {
    if (!isAdmin(req.user!.id)) return reply.status(403).send({ error: 'Admin only' });
    const { path, name, owner, private: isPrivate = true, defaultBranch = 'main' } = req.body || {};
    if (!path) return reply.status(400).send({ error: 'path is required' });
    if (!validGitRefInput(defaultBranch)) return reply.status(400).send({ error: 'Invalid default branch' });
    const repoName = name || path.split('/').pop() || 'my-repo';
    if (!validGitHubName(repoName) || (owner !== undefined && !validGitHubName(owner))) {
      return reply.status(400).send({ error: 'Invalid GitHub repository or owner name' });
    }

    try {
      const isRepo = await isGitRepo(path);

      // Initialize git if not already a repo
      if (!isRepo) {
        await git(path, ['init', '-b', defaultBranch]);
      } else {
        // Ensure we're on the right branch
        const currentBranch = (await git(path, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
        if (currentBranch !== defaultBranch) {
          await git(path, ['branch', '-m', currentBranch, defaultBranch]);
        }
      }

      // Make initial commit if repo is empty
      try {
        await git(path, ['rev-parse', 'HEAD']);
      } catch {
        // No commits yet — create initial commit
        await git(path, ['add', '-A']);
        await git(path, ['commit', '-m', 'Initial commit', '--allow-empty']);
      }

      // Create GitHub repo via gh CLI
      const fullName = owner ? `${owner}/${repoName}` : repoName;
      const visibility = isPrivate ? '--private' : '--public';

      const { stdout } = await execFileAsync('gh', [
        'repo', 'create', fullName,
        visibility,
        '--source', path,
        '--remote', 'origin',
        '--push',
      ], { cwd: path, env: safeGitEnv(path), encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 });

      return { ok: true, output: stdout.trim() };
    } catch (err: any) {
      const msg = err.stderr?.trim() || err.message;
      return reply.status(500).send({ error: msg });
    }
  });

  // POST /git/pull — pull from remote
  app.post<{ Body: { path: string } }>('/git/pull', async (req, reply) => {
    const { path } = req.body || {};
    if (!path) return reply.status(400).send({ error: 'path is required' });
    if (!(await isGitRepo(path))) return reply.status(400).send({ error: 'Not a git repository' });

    try {
      const stdout = await git(path, ['pull']);
      return { ok: true, output: stdout.trim() };
    } catch (err: any) {
      const msg = err.stderr?.trim() || err.message;
      return reply.status(500).send({ error: msg });
    }
  });
};
