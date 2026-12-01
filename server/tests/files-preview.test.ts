import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHook, createSession, createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { fileRoutes } from '../src/routes/files.js';
import { DocumentPreviewError, previewOfficeDocumentDetailed } from '../src/services/document-preview.js';
import { createTestDatabase } from './helpers/database.js';

vi.mock('../src/services/document-preview.js', async () => ({
  ...await vi.importActual('../src/services/document-preview.js'), previewOfficeDocumentDetailed: vi.fn(),
}));

let app: FastifyInstance;
let cleanup: () => void;
let root: string;
let cookie: string;
const pdf = Buffer.from('%PDF-1.4\npreview test\n%%EOF');

beforeEach(async () => {
  vi.clearAllMocks();
  const database = createTestDatabase();
  cleanup = database.cleanup;
  root = join(database.dir, 'project');
  mkdirSync(root);
  const user = createUser({ username: 'admin', password: 'password1', role: 'admin' });
  cookie = `agentmanager_session=${createSession(user.id)}`;
  getDb().prepare('INSERT INTO projects (id,name,path) VALUES (?,?,?)').run('p1', 'Project', root);
  app = Fastify({ logger: false });
  app.addHook('onRequest', authHook);
  await app.register(fileRoutes, { prefix: '/api' });
  vi.mocked(previewOfficeDocumentDetailed).mockResolvedValue({content:pdf,fonts:{checked:true,substitutions:[]}});
});

afterEach(async () => { await app.close(); cleanup(); });
function request(route: string, file: string, line?: string) {
  return app.inject({ method: 'GET', url: `/api/files/${route}?project_id=p1&path=${encodeURIComponent(file)}${line === undefined ? '' : '&line=' + line}`, headers: { cookie } });
}

describe('document previews', () => {
  it.each([['pdf', 'pdf'], ['doc', 'word'], ['docx', 'word'], ['odt', 'word'], ['rtf', 'word'],
    ['xls', 'spreadsheet'], ['xlsx', 'spreadsheet'], ['ods', 'spreadsheet'],
    ['ppt', 'presentation'], ['pptx', 'presentation'], ['odp', 'presentation'],
    ['png', 'image'], ['jpg', 'image'], ['jpeg', 'image'], ['gif', 'image'], ['webp', 'image'], ['svg', 'image']])('classifies %s without UTF-8 decoding', async (extension, kind) => {
    const path = join(root, `file.${extension}`);
    writeFileSync(path, Buffer.from([0, 255, 128, 1]));
    const response = await request('read', path);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ previewType: kind, content: '', size: 4 });
  });

  it('classifies video/audio and serves only the requested byte range',async()=>{
    for(const [extension,type] of [['mp4','video'],['mp3','audio']]){const path=join(root,`clip.${extension}`);writeFileSync(path,Buffer.from('0123456789'));expect((await request('read',path)).json()).toMatchObject({previewType:type,content:''});const response=await app.inject({url:`/api/files/preview?project_id=p1&path=${encodeURIComponent(path)}`,headers:{cookie,range:'bytes=2-5'}});expect(response.statusCode).toBe(206);expect(response.rawPayload.toString()).toBe('2345');expect(response.headers['content-range']).toBe('bytes 2-5/10');}
  });
  it('streams a PDF with the original bytes', async () => {
    const path = join(root, 'test.pdf');
    writeFileSync(path, pdf);
    const response = await request('preview', path);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/pdf');
    expect(response.rawPayload.equals(pdf)).toBe(true);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('previews a canonical paste path when the registered project root is a symlink', async () => {
    const alias=join(root,'..','project-alias');symlinkSync(root,alias);
    getDb().prepare('UPDATE projects SET path=? WHERE id=?').run(alias,'p1');
    const path=join(root,'screenshot.png'),bytes=Buffer.from([137,80,78,71,13,10,26,10]);writeFileSync(path,bytes);
    const response=await request('preview',path);
    expect(response.statusCode).toBe(200);expect(response.rawPayload.equals(bytes)).toBe(true);
    const outside=join(root,'..','outside.png');writeFileSync(outside,bytes);
    expect((await request('preview',outside)).statusCode).toBe(403);
  });

  it('converts an authorized Office document and exposes converter errors as JSON', async () => {
    const path = join(root, 'test.docx');
    writeFileSync(path, 'docx fixture');
    expect((await request('preview', path)).rawPayload.equals(pdf)).toBe(true);
    expect(previewOfficeDocumentDetailed).toHaveBeenCalledWith(Buffer.from('docx fixture'), 'docx');
    vi.mocked(previewOfficeDocumentDetailed).mockRejectedValue(new DocumentPreviewError('缺少 Writer', 503));
    const response = await request('preview', path);
    expect(response.statusCode).toBe(503);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json().error).toBe('缺少 Writer');
  });
  it('returns bounded font substitution metadata alongside the original preview bytes',async()=>{
    const path=join(root,'fonts.docx');writeFileSync(path,'fixture');
    vi.mocked(previewOfficeDocumentDetailed).mockResolvedValue({content:pdf,fonts:{checked:true,substitutions:[{requested:'仿宋',replacement:'FandolFang'}]}});
    const response=await request('preview',path);expect(response.statusCode).toBe(200);expect(response.rawPayload.equals(pdf)).toBe(true);
    expect(JSON.parse(decodeURIComponent(String(response.headers['x-preview-fonts'])))).toMatchObject({checked:true,substitutions:[{requested:'仿宋',replacement:'FandolFang'}]});
  });

  it('returns spreadsheet HTML only under restrictive CSP', async () => {
    const path = join(root, 'table.xlsx');
    writeFileSync(path, 'xlsx');
    vi.mocked(previewOfficeDocumentDetailed).mockResolvedValue({content:Buffer.from('<table><tr><td>42</td></tr></table>'),fonts:{checked:false,substitutions:[]}});
    const response = await request('preview', path);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['content-security-policy']).toContain("sandbox; default-src 'none'");
    expect(response.headers['content-disposition']).toContain('attachment');
  });

  it.each(['drawio', 'xml'])('detects %s diagrams while preserving their XML', async extension => {
    const path = join(root, `flow.${extension}`);
    const xml = '<?xml version="1.0"?>\n<mxfile><diagram><mxGraphModel/></diagram></mxfile>';
    writeFileSync(path, xml);
    expect((await request('read', path)).json()).toMatchObject({ previewType: 'drawio', content: xml });
  });

  it('preserves text line breaks, CSV contents and UTF-16 text', async () => {
    const path = join(root, 'notes.txt');
    writeFileSync(path, Buffer.concat([Buffer.from([255, 254]), Buffer.from('第一行\r\n第二行', 'utf16le')]));
    expect((await request('read', path)).json()).toMatchObject({ previewType: 'text', content: '第一行\r\n第二行' });
    const csv = join(root, 'data.csv');
    writeFileSync(csv, 'name,value\n"multi\nline",42');
    expect((await request('read', csv)).json().previewType).toBe('csv');
  });

  it('returns up to 1000 original lines on either side of a target in a large log', async () => {
    const path = join(root, 'server.log');
    const lines = Array.from({ length: 3500 }, (_, i) => `log entry ${i + 1}`);
    // Oversize lines outside the window must not be retained or sent.
    lines[0] = 'x'.repeat(6 * 1024 * 1024);
    writeFileSync(path, lines.join('\n'));
    expect((await request('read', path)).statusCode).toBe(413);
    const response = await request('read', path, '1500');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      previewType: 'text', content: lines.slice(499, 2500).join('\n'),
      lineWindow: { firstLine: 500, lastLine: 2500, targetLine: 1500 },
    });
    expect((await request('read', path, '3501')).statusCode).toBe(416);
    for (const line of ['0', '-1', '1.5', '9007199254740992', '1&line=2']) {
      expect((await request('read', path, line)).statusCode).toBe(400);
    }
    const member = createUser({ username: 'member', password: 'password1' });
    cookie = `agentmanager_session=${createSession(member.id)}`;
    expect((await request('read', path, '1500')).statusCode).toBe(403);
  });

  it('bounds oversized lines, supports UTF-16 and counts CRLF across read boundaries', async () => {
    const path = join(root, 'wide.log');
    // The BOM and first line place CR at the end of the first 64 KiB chunk.
    const bytes = Buffer.from(`\ufeff${'x'.repeat(32766)}\r\n目标😀\r${'y'.repeat(3 * 1024 * 1024)}\n`, 'utf16le');
    writeFileSync(path, bytes.swap16());
    const response = await request('read', path, '2');
    expect(response.statusCode).toBe(200);
    const { content, lineWindow } = response.json();
    expect(lineWindow).toEqual({ firstLine: 1, lastLine: 4, targetLine: 2 });
    expect(content.split('\n')).toEqual([expect.stringMatching(/^x+…$/), '目标😀', expect.stringMatching(/^y+…$/), '']);
    expect(content.length).toBeLessThan(10_000);
  });

  it('keeps the target and an accurate range when nearby lines exhaust the preview budget', async () => {
    const path = join(root, 'dense.log');
    const lines = Array.from({ length: 2001 }, (_, i) => `${i + 1} ${'日志'.repeat(1500)}`);
    writeFileSync(path, lines.join('\n'));
    const response = await request('read', path, '1001');
    expect(response.statusCode).toBe(200);
    const { content, lineWindow } = response.json();
    expect(lineWindow.firstLine).toBeGreaterThan(1);
    expect(lineWindow.lastLine).toBeLessThan(2001);
    expect(content).toBe(lines.slice(lineWindow.firstLine - 1, lineWindow.lastLine).join('\n'));
    expect(content.split('\n')[1001 - lineWindow.firstLine]).toBe(lines[1000]);
  });

  it('rejects unsupported binary data instead of displaying NUL bytes', async () => {
    const path = join(root, 'archive.bin');
    writeFileSync(path, Buffer.from([0, 1, 2, 0]));
    expect((await request('read', path)).statusCode).toBe(415);
  });

  it('blocks traversal and symlink escapes before reading or converting, including for admins', async () => {
    const outside = join(root, '..', 'secret.docx');
    writeFileSync(outside, 'secret');
    symlinkSync(outside, join(root, 'link.docx'));
    expect((await request('preview', outside)).statusCode).toBe(403);
    expect((await request('preview', join(root, 'link.docx'))).statusCode).toBe(403);
    expect(previewOfficeDocumentDetailed).not.toHaveBeenCalled();
  });

  it('requires login for previews', async () => {
    cookie = '';
    expect((await request('preview', join(root, 'test.pdf'))).statusCode).toBe(401);
  });
});
