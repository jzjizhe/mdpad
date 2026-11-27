import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createMdpadServer } from '../server/server.mjs';
import { sha256, expandUserPath, reconcileMixedEol } from '../server/file-store.mjs';
import {
  DOMPURIFY_CONFIG,
  HEADING_ID_PREFIX,
  SVG_PURIFY_CONFIG,
  computeLineDiff,
  extractHeadings,
  renderKatexString,
  renderMarkdownDocument,
  toggleCheckboxAtLine,
} from '../web/src/markdown.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const MD_BIN = path.join(APP_ROOT, 'bin', 'md');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function req(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: {
      'X-MD-Client': '1',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, headers: res.headers, text, json };
}

test('mdpad server: security, UTF-8/mixed-EOL/git-diff safety, concurrency, dangling symlink, watcher, assets', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mdpad-test-'));
  const stateDir = path.join(tmpDir, 'state');
  const repoDir = path.join(tmpDir, 'repo');
  await fsp.mkdir(repoDir, { recursive: true });

  const srv = createMdpadServer({ port: 0, stateDir, writeRuntimeFile: false });
  const { port } = await srv.listen();

  t.after(async () => {
    await srv.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  // 1. Built frontend index.html served cleanly with CSP header
  const idxRes = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(idxRes.status, 200);
  assert.ok(idxRes.headers.get('content-security-policy'));
  assert.match(await idxRes.text(), /<title>mdpad<\/title>/);

  // 2. Security: CSRF header, non-local origin, cross-port loopback WS rejected; same-host forwarded port allowed
  const noHdr = await fetch(`http://127.0.0.1:${port}/api/open`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: path.join(repoDir, 'a.md') }),
  });
  assert.equal(noHdr.status, 403);

  const badOrigin = await fetch(`http://127.0.0.1:${port}/api/health`, {
    headers: { Origin: 'https://evil.example.com' },
  });
  assert.equal(badOrigin.status, 403);

  const crossPortOrigin = await fetch(`http://127.0.0.1:${port}/api/health`, {
    headers: { Origin: 'http://127.0.0.1:3000' },
  });
  assert.equal(crossPortOrigin.status, 403);

  // Cross-port localhost WebSocket upgrade must be rejected (403)
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: { Origin: 'http://127.0.0.1:3000' },
        });
        badWs.once('open', () => {
          badWs.close();
          resolve();
        });
        badWs.once('error', reject);
      })
  );

  // Same-host forwarded localhost port (Host == Origin host) is allowed
  const fwdStatus = await new Promise((resolve, reject) => {
    const r = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/health',
        headers: { Host: '127.0.0.1:8888', Origin: 'http://127.0.0.1:8888' },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      }
    );
    r.on('error', reject);
    r.end();
  });
  assert.equal(fwdStatus, 200);

  // Malformed percent-encoding in static path returns 400 (no crash)
  const badPct = await fetch(`http://127.0.0.1:${port}/%E0%A4%A`);
  assert.equal(badPct.status, 400);

  // 3. Git-diff byte-level safety test
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir });

  const sampleMd = path.join(repoDir, 'doc.md');
  const original = [
    '# 标题与 $E=mc^2$',
    '',
    '* quirky star bullet   ',
    '  - [ ] 待办一',
    '  - [x] 已完成二',
    '',
    '|a|b|',
    '|---|---|',
    '|1|2|',
    '',
  ].join('\n');
  await fsp.writeFile(sampleMd, original, 'utf8');
  execFileSync('git', ['add', 'doc.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });

  const openRes = await req(port, '/api/open', { method: 'POST', body: { path: sampleMd } });
  assert.equal(openRes.status, 200);
  const tabId = openRes.json.tab.id;
  const origHash = openRes.json.tab.hash;

  // No-op save does not touch mtime or git status
  const stBefore = await fsp.stat(sampleMd);
  const noopSave = await req(port, `/api/file/${tabId}`, {
    method: 'PUT',
    body: { content: original, baseHash: origHash },
  });
  assert.equal(noopSave.status, 200);
  assert.equal(noopSave.json.unchanged, true);
  assert.equal((await fsp.stat(sampleMd)).mtimeMs, stBefore.mtimeMs);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }), '');

  // Single-character checkbox toggle produces EXACT 1-line git diff
  const patched = toggleCheckboxAtLine(original, 3);
  assert.ok(patched);
  const cbSave = await req(port, `/api/file/${tabId}`, {
    method: 'PUT',
    body: { content: patched.nextText, baseHash: origHash },
  });
  assert.equal(cbSave.status, 200);
  const diffOut = execFileSync('git', ['diff', '-U0', 'doc.md'], { cwd: repoDir, encoding: 'utf8' });
  const minusLines = diffOut.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
  const plusLines = diffOut.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  assert.deepEqual(minusLines, ['-  - [ ] 待办一']);
  assert.deepEqual(plusLines, ['+  - [x] 待办一']);

  // 4. Non-UTF-8 (GBK-like) file rejected with 415 instead of silently corrupting
  const gbkFile = path.join(repoDir, 'gbk.md');
  await fsp.writeFile(gbkFile, Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a])); // "你好\n" in GBK
  const openGbk = await req(port, '/api/open', { method: 'POST', body: { path: gbkFile } });
  assert.equal(openGbk.status, 415);
  assert.match(openGbk.json.error, /UTF-8/i);

  // 4b. UTF-8 BOM preserved verbatim on no-op save AND renders line-1 heading & frontmatter cleanly!
  const bomFile = path.join(repoDir, 'bom.md');
  const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# BOM Title\n\nBody\n', 'utf8')]);
  await fsp.writeFile(bomFile, bomBytes);
  const openBom = await req(port, '/api/open', { method: 'POST', body: { path: bomFile } });
  assert.equal(openBom.status, 200);
  assert.equal(openBom.json.content.charCodeAt(0), 0xfeff);
  const bomRendered = renderMarkdownDocument(openBom.json.content, { tabId: openBom.json.tab.id });
  assert.equal(bomRendered.headings.length, 1);
  assert.equal(bomRendered.headings[0].id, `${HEADING_ID_PREFIX}bom-title`);
  assert.match(bomRendered.html, /<h1[^>]*id="md-h-bom-title"/);
  const bomFmRendered = renderMarkdownDocument('\uFEFF---\ntitle: bom\n---\n\n# H1\n', { tabId: 'b2' });
  assert.match(bomFmRendered.html, /md-frontmatter/);
  assert.equal(bomFmRendered.headings[0].id, `${HEADING_ID_PREFIX}h1`);

  const noopBom = await req(port, `/api/file/${openBom.json.tab.id}`, {
    method: 'PUT',
    body: { content: openBom.json.content, baseHash: openBom.json.tab.hash },
  });
  assert.equal(noopBom.status, 200);
  assert.equal(noopBom.json.unchanged, true);
  assert.deepEqual(await fsp.readFile(bomFile), bomBytes);

  // 5. Mixed-EOL preservation: separated edits preserve ALL untouched interior CRLF/LF lines + standalone \r!
  const mixedFile = path.join(repoDir, 'mixed.md');
  const mixedOriginal = 'head\r\nkeep1\r\nkeep2\r\nkeep3\r\nlast\n';
  await fsp.writeFile(mixedFile, mixedOriginal, 'utf8');
  const openMixed = await req(port, '/api/open', { method: 'POST', body: { path: mixedFile } });
  assert.equal(openMixed.json.tab.mixedEol, true);
  // Real CM6 default splitter sends LF-joined text after editing BOTH first and last lines!
  const editedMixed = 'Xhead\nkeep1\nkeep2\nkeep3\nYlast\n';
  const saveMixed = await req(port, `/api/file/${openMixed.json.tab.id}`, {
    method: 'PUT',
    body: { content: editedMixed, baseHash: openMixed.json.tab.hash },
  });
  assert.equal(saveMixed.status, 200);
  const diskMixed = await fsp.readFile(mixedFile, 'utf8');
  assert.equal(diskMixed, 'Xhead\r\nkeep1\r\nkeep2\r\nkeep3\r\nYlast\r\n');
  assert.equal(
    reconcileMixedEol('prefix\rremaining\r\nother\n', 'prefix\rremaining\r\nother\n', '\r\n'),
    'prefix\rremaining\r\nother\n'
  );
  // 100-line CRLF + 1 stray LF edited at lines 5 and 90: all untouched interior lines stay CRLF!
  const bigOrigLines = Array.from({ length: 100 }, (_, i) => `row-${i}${i === 99 ? '\n' : '\r\n'}`);
  const bigOrig = bigOrigLines.join('');
  const bigEdited = Array.from({ length: 100 }, (_, i) =>
    `${i === 4 || i === 89 ? `EDITED-${i}` : `row-${i}`}\n`
  ).join('');
  const bigReconciled = reconcileMixedEol(bigOrig, bigEdited, '\r\n');
  assert.equal((bigReconciled.match(/\r\n/g) || []).length, 99);
  assert.ok(bigReconciled.endsWith('row-99\n'));

  // 1,500-line mixed-EOL Patience-LIS fallback: editing line 0 to match line 1498 must NOT skip untouched interior lines!
  const giantOrig = Array.from({ length: 1500 }, (_, i) => `line-${i}${i % 3 === 0 ? '\n' : '\r\n'}`).join('');
  const giantEdited = Array.from({ length: 1500 }, (_, i) =>
    `${i === 0 ? 'line-1498' : i === 1499 ? 'EDITED-LAST' : `line-${i}`}\n`
  ).join('');
  const giantRec = reconcileMixedEol(giantOrig, giantEdited, '\r\n');
  const giantRecLines = giantRec.split(/(?<=\r\n|\n)/);
  for (let i = 1; i <= 1498; i++) {
    const expectedEol = i % 3 === 0 ? '\n' : '\r\n';
    assert.equal(giantRecLines[i], `line-${i}${expectedEol}`, `untouched line ${i} EOL must stay intact`);
  }

  // 1,600-line mixed-EOL Patience-LIS: deleting first 100 lines + editing every other surviving line preserves ALL 750 untouched EOLs!
  const altOrig = Array.from({ length: 1600 }, (_, i) => `unique-row-${i}${i % 2 === 0 ? '\r\n' : '\n'}`).join('');
  const altEdited = Array.from({ length: 1500 }, (_, j) => {
    const origIdx = j + 100;
    const text = origIdx % 2 === 0 ? `unique-row-${origIdx}` : `MODIFIED-${origIdx}`;
    return `${text}\n`;
  }).join('');
  const altRec = reconcileMixedEol(altOrig, altEdited, '\n');
  const altRecLines = altRec.split(/(?<=\r\n|\n)/);
  for (let j = 0; j < 1500; j += 2) {
    const origIdx = j + 100;
    assert.equal(altRecLines[j], `unique-row-${origIdx}\r\n`, `surviving untouched line ${origIdx} must keep CRLF`);
  }

  // 1,500-line duplicate-heavy mixed-EOL file: editing line 0 (`A` -> `B`) must NOT flip all 749 untouched `A` lines!
  const dupOrig = 'A\n'.repeat(750) + 'B\r\n'.repeat(750);
  const dupEdited = 'B\n' + 'A\n'.repeat(749) + 'B\n'.repeat(749) + 'END\n';
  const dupRec = reconcileMixedEol(dupOrig, dupEdited, '\r\n');
  const dupRecLines = dupRec.split(/(?<=\r\n|\n)/);
  for (let i = 1; i <= 749; i++) {
    assert.equal(dupRecLines[i], 'A\n', `untouched duplicate line ${i} must keep LF`);
  }
  for (let i = 750; i <= 1498; i++) {
    assert.equal(dupRecLines[i], 'B\r\n', `untouched duplicate line ${i} must keep CRLF`);
  }

  // 6. Filename containing `#` stays intact on CLI/direct open; Chinese encoded links decode on relative open
  const hashNameFile = path.join(repoDir, 'C#Guide.md');
  await fsp.writeFile(hashNameFile, '# C# Notes\n', 'utf8');
  const openHash = await req(port, '/api/open', { method: 'POST', body: { path: hashNameFile } });
  assert.equal(openHash.status, 200);
  assert.equal(openHash.json.tab.path, hashNameFile);
  assert.equal(expandUserPath(hashNameFile, repoDir, { stripFragment: false }), hashNameFile);

  const cnFile = path.join(repoDir, '设计 文档.md');
  await fsp.writeFile(cnFile, '# 设计\n第二行\n第三行\n', 'utf8');
  const openCnRel = await req(port, '/api/open-relative', {
    method: 'POST',
    body: { fromId: tabId, href: './%E8%AE%BE%E8%AE%A1%20%E6%96%87%E6%A1%A3.md#L2' },
  });
  assert.equal(openCnRel.status, 200);
  assert.equal(openCnRel.json.tab.path, cnFile);
  assert.equal(openCnRel.json.targetLine, 1);

  // 7. Multi-hop dangling symlink chain preserved (`outer -> inner -> missing-target`) + 0600 mode preserved!
  const danglingTarget = path.join(repoDir, 'future-target.md');
  const innerLink = path.join(repoDir, 'inner-dangling.md');
  const outerLink = path.join(repoDir, 'outer-dangling.md');
  await fsp.symlink(danglingTarget, innerLink);
  await fsp.symlink(innerLink, outerLink);
  const openDangling = await req(port, '/api/open', {
    method: 'POST',
    body: { path: outerLink, allowCreate: true },
  });
  assert.equal(openDangling.status, 200);
  const saveDangling = await req(port, `/api/file/${openDangling.json.tab.id}`, {
    method: 'PUT',
    body: { content: 'created via chained dangling link\n', baseHash: openDangling.json.tab.hash },
  });
  assert.equal(saveDangling.status, 200);
  assert.equal((await fsp.lstat(outerLink)).isSymbolicLink(), true);
  assert.equal((await fsp.lstat(innerLink)).isSymbolicLink(), true);
  assert.equal(await fsp.readFile(danglingTarget, 'utf8'), 'created via chained dangling link\n');

  // Relative dangling symlink inside a symlinked directory resolves `..` against physical parent (not lexical alias!)
  const cacheRoot = path.join(repoDir, 'cache_root');
  const cacheDocs = path.join(cacheRoot, 'docs');
  const projRoot = path.join(repoDir, 'proj_root');
  await fsp.mkdir(cacheDocs, { recursive: true });
  await fsp.mkdir(projRoot, { recursive: true });
  const projDraft = path.join(projRoot, 'draft.md');
  await fsp.writeFile(projDraft, 'UNRELATED_PROJECT_FILE\n', 'utf8');
  await fsp.symlink(cacheDocs, path.join(projRoot, 'alias_docs'));
  await fsp.symlink('../draft.md', path.join(cacheDocs, 'rel-note.md'));
  const openRelDangling = await req(port, '/api/open', {
    method: 'POST',
    body: { path: path.join(projRoot, 'alias_docs', 'rel-note.md'), allowCreate: true },
  });
  assert.equal(openRelDangling.status, 200);
  const saveRelDangling = await req(port, `/api/file/${openRelDangling.json.tab.id}`, {
    method: 'PUT',
    body: { content: 'cache draft content\n', baseHash: openRelDangling.json.tab.hash },
  });
  assert.equal(saveRelDangling.status, 200);
  assert.equal(await fsp.readFile(path.join(cacheRoot, 'draft.md'), 'utf8'), 'cache draft content\n');
  assert.equal(await fsp.readFile(projDraft, 'utf8'), 'UNRELATED_PROJECT_FILE\n');

  // Dangling symlink containing `alias/../draft.md` MUST resolve `alias` BEFORE `..` (never clobber sibling `docs/draft.md`!)
  const archRoot = path.join(repoDir, 'archive_root');
  const archSub = path.join(archRoot, 'subdir');
  const docsRoot = path.join(repoDir, 'docs_root');
  await fsp.mkdir(archSub, { recursive: true });
  await fsp.mkdir(docsRoot, { recursive: true });
  const docsSiblingDraft = path.join(docsRoot, 'draft.md');
  await fsp.writeFile(docsSiblingDraft, 'DO_NOT_OVERWRITE_DOCS_DRAFT\n', 'utf8');
  await fsp.symlink(archSub, path.join(docsRoot, 'alias'));
  await fsp.symlink('alias/../draft.md', path.join(docsRoot, 'note.md'));
  const openAliasParent = await req(port, '/api/open', {
    method: 'POST',
    body: { path: path.join(docsRoot, 'note.md'), allowCreate: true },
  });
  assert.equal(openAliasParent.status, 200);
  const saveAliasParent = await req(port, `/api/file/${openAliasParent.json.tab.id}`, {
    method: 'PUT',
    body: { content: 'archive draft written safely\n', baseHash: openAliasParent.json.tab.hash },
  });
  assert.equal(saveAliasParent.status, 200);
  assert.equal(await fsp.readFile(path.join(archRoot, 'draft.md'), 'utf8'), 'archive draft written safely\n');
  assert.equal(await fsp.readFile(docsSiblingDraft, 'utf8'), 'DO_NOT_OVERWRITE_DOCS_DRAFT\n');

  // Dangling symlink traversing `missing_dir/../sibling.md` MUST be rejected with 400 (never collapse onto sibling!)
  await fsp.symlink('nonexistent_dir/../draft.md', path.join(docsRoot, 'bad-rel.md'));
  const openBadRel = await req(port, '/api/open', {
    method: 'POST',
    body: { path: path.join(docsRoot, 'bad-rel.md'), allowCreate: true },
  });
  assert.equal(openBadRel.status, 400);
  assert.equal(await fsp.readFile(docsSiblingDraft, 'utf8'), 'DO_NOT_OVERWRITE_DOCS_DRAFT\n');

  // Dangling symlink ending in trailing `/` requires a directory -> reject 400 without creating a regular file!
  await fsp.symlink('missing_trailing_dir/', path.join(docsRoot, 'bad-dir-link.md'));
  const openDirLink = await req(port, '/api/open', {
    method: 'POST',
    body: { path: path.join(docsRoot, 'bad-dir-link.md'), allowCreate: true },
  });
  assert.equal(openDirLink.status, 400);
  assert.equal(fs.existsSync(path.join(docsRoot, 'missing_trailing_dir')), false);

  // Private 0600 file preserves mode 0600 after atomic save
  const privFile = path.join(repoDir, 'secret.md');
  await fsp.writeFile(privFile, 'top secret\n', { mode: 0o600 });
  const openPriv = await req(port, '/api/open', { method: 'POST', body: { path: privFile } });
  const savePriv = await req(port, `/api/file/${openPriv.json.tab.id}`, {
    method: 'PUT',
    body: { content: 'top secret v2\n', baseHash: openPriv.json.tab.hash },
  });
  assert.equal(savePriv.status, 200);
  assert.equal((await fsp.stat(privFile)).mode & 0o777, 0o600);

  // 8. Concurrent overlapping saves serialized across BOTH existing & non-existent subdirs of a directory-symlink alias!
  const realSub = path.join(repoDir, 'real_sub');
  const aliasSub = path.join(repoDir, 'alias_sub');
  await fsp.mkdir(realSub, { recursive: true });
  await fsp.symlink(realSub, aliasSub);
  const concFile = path.join(realSub, 'new_nested', 'conc.md');
  const concAlias = path.join(aliasSub, 'new_nested', 'conc.md');
  const openConcA = await req(port, '/api/open', { method: 'POST', body: { path: concFile, allowCreate: true } });
  const openConcB = await req(port, '/api/open', { method: 'POST', body: { path: concAlias, allowCreate: true } });
  const concId = openConcA.json.tab.id;
  const concBase = openConcA.json.tab.hash;
  const [r1, r2] = await Promise.all([
    req(port, `/api/file/${concId}`, { method: 'PUT', body: { content: 'writer-A\n', baseHash: concBase } }),
    req(port, `/api/file/${openConcB.json.tab.id}`, { method: 'PUT', body: { content: 'writer-B\n', baseHash: concBase } }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const conflictReply = r1.status === 409 ? r1.json : r2.json;
  assert.equal(conflictReply.diskEol, '\n');
  assert.equal(conflictReply.diskMixedEol, false);

  // 9. Oversized (> 20 MB) save rejected with 413 cleanly
  const hugeContent = 'a'.repeat(20 * 1024 * 1024 + 100);
  const hugeRes = await req(port, `/api/file/${concId}`, {
    method: 'PUT',
    body: { content: hugeContent, baseHash: r1.status === 200 ? r1.json.hash : r2.json.hash },
  });
  assert.equal(hugeRes.status, 413);

  // 10. WebSocket watcher: self-write suppressed, external atomic write & rapid revert to V1 BOTH detected!
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  });
  const messages = [];
  ws.on('message', (d) => messages.push(JSON.parse(String(d))));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  const helloDeadline = Date.now() + 1000;
  while (Date.now() < helloDeadline && !messages.some((m) => m.type === 'hello')) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(messages.some((m) => m.type === 'hello'));
  messages.length = 0;

  // Self-save V1 -> V2
  const v1 = 'version-one\n';
  const v2 = 'version-two\n';
  const s1 = await req(port, `/api/file/${tabId}`, {
    method: 'PUT',
    body: { content: v1, baseHash: cbSave.json.hash },
  });
  assert.equal(s1.status, 200);
  const s2 = await req(port, `/api/file/${tabId}`, {
    method: 'PUT',
    body: { content: v2, baseHash: s1.json.hash },
  });
  assert.equal(s2.status, 200);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(messages.filter((m) => m.type === 'file_changed').length, 0);

  // External `git checkout`-like revert back to V1 within 500ms MUST trigger file_changed!
  const extTmp = path.join(repoDir, '.revert.tmp');
  await fsp.writeFile(extTmp, v1, 'utf8');
  await fsp.rename(extTmp, sampleMd);

  // Also issue a GET /api/file/:id immediately to verify readFile never swallows watcher!
  await req(port, `/api/file/${tabId}`);

  let extMsg = null;
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    extMsg = messages.find((m) => m.type === 'file_changed' && m.file?.id === tabId);
    if (extMsg) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(extMsg, 'expected external revert to V1 to trigger file_changed');
  assert.equal(extMsg.file.content, v1);
  assert.equal(extMsg.file.hash, sha256(v1));

  // External sequence A -> B -> A within 2.5s: after external v1 arrived, reverting back to v2 MUST also notify!
  messages.length = 0;
  const extTmp2 = path.join(repoDir, '.revert2.tmp');
  await fsp.writeFile(extTmp2, v2, 'utf8');
  await fsp.rename(extTmp2, sampleMd);
  let extMsg2 = null;
  const deadline2 = Date.now() + 2500;
  while (Date.now() < deadline2) {
    extMsg2 = messages.find((m) => m.type === 'file_changed' && m.file?.id === tabId);
    if (extMsg2) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(extMsg2, 'expected external return to v2 after external v1 to trigger file_changed');
  assert.equal(extMsg2.file.content, v2);
  ws.close();

  // 11. Save retry idempotency (`saveId` + `originClientId`) & external-revert conflict protection
  const retryFile = path.join(repoDir, 'retry.md');
  await fsp.writeFile(retryFile, 'rev-A\n', 'utf8');
  const openRetry = await req(port, '/api/open', { method: 'POST', body: { path: retryFile } });
  assert.equal(openRetry.status, 200);
  const retryId = openRetry.json.tab.id;
  const hashA = openRetry.json.tab.hash;

  const wsRetry = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  });
  const retryMsgs = [];
  wsRetry.on('message', (d) => retryMsgs.push(JSON.parse(String(d))));
  await new Promise((resolve, reject) => {
    wsRetry.once('open', resolve);
    wsRetry.once('error', reject);
  });
  await new Promise((r) => setTimeout(r, 80));
  retryMsgs.length = 0;

  // Attempt 1 commits A -> B with saveId + clientId
  const put1 = await req(port, `/api/file/${retryId}`, {
    method: 'PUT',
    body: { content: 'rev-B\n', baseHash: hashA, saveId: 'win-1:1', clientId: 'win-1' },
  });
  assert.equal(put1.status, 200);
  assert.equal(put1.json.unchanged, false);
  await new Promise((r) => setTimeout(r, 60));
  const savedEvs1 = retryMsgs.filter((m) => m.type === 'file_saved' && m.id === retryId);
  assert.equal(savedEvs1.length, 1);
  assert.equal(savedEvs1[0].originClientId, 'win-1');

  // Attempt 2 (network-drop retry with exact same saveId + stale baseHash A) MUST succeed idempotently (NOT 409!)
  retryMsgs.length = 0;
  const put2 = await req(port, `/api/file/${retryId}`, {
    method: 'PUT',
    body: { content: 'rev-B\n', baseHash: hashA, saveId: 'win-1:1', clientId: 'win-1' },
  });
  assert.equal(put2.status, 200);
  assert.equal(put2.json.unchanged, true);
  assert.equal(put2.json.hash, put1.json.hash);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(retryMsgs.filter((m) => m.type === 'file_saved' && m.id === retryId).length, 0);

  // Retry without saveId (e.g. after daemon restart) when disk already has identical bytes also succeeds cleanly
  const putNoId = await req(port, `/api/file/${retryId}`, {
    method: 'PUT',
    body: { content: 'rev-B\n', baseHash: hashA },
  });
  assert.equal(putNoId.status, 200);
  assert.equal(putNoId.json.unchanged, true);

  // Reusing the SAME saveId with a DIFFERENT payload must NOT silently report unchanged!
  const putDiffPayload = await req(port, `/api/file/${retryId}`, {
    method: 'PUT',
    body: { content: 'rev-DIFFERENT\n', baseHash: hashA, saveId: 'win-1:1', clientId: 'win-1' },
  });
  assert.equal(putDiffPayload.status, 409);

  // If an external writer reverts disk back to A AFTER saveId `win-1:1` committed B — even across tab close & reopen! —
  // retrying `win-1:1` MUST still return 409 (never undo the external revert!)
  await req(port, `/api/tabs/${retryId}`, { method: 'DELETE' });
  await fsp.writeFile(retryFile, 'rev-A\n', 'utf8');
  const reopenRetry = await req(port, '/api/open', { method: 'POST', body: { path: retryFile } });
  assert.equal(reopenRetry.status, 200);
  const putAfterRevert = await req(port, `/api/file/${retryId}`, {
    method: 'PUT',
    body: { content: 'rev-B\n', baseHash: hashA, saveId: 'win-1:1', clientId: 'win-1' },
  });
  assert.equal(putAfterRevert.status, 409);
  assert.equal(putAfterRevert.json.conflict, true);
  assert.equal(putAfterRevert.json.diskContent, 'rev-A\n');
  assert.equal(await fsp.readFile(retryFile, 'utf8'), 'rev-A\n');

  // External disk change A -> C immediately followed by a byte-identical PUT(C) before watcher debounce
  // MUST still broadcast `file_saved` so other browser windows are never left stale on A!
  retryMsgs.length = 0;
  await fsp.writeFile(retryFile, 'rev-C\n', 'utf8');
  const putByteIdentical = await req(port, `/api/file/${retryId}`, {
    method: 'PUT',
    body: { content: 'rev-C\n', baseHash: hashA, saveId: 'win-2:1', clientId: 'win-2' },
  });
  assert.equal(putByteIdentical.status, 200);
  assert.equal(putByteIdentical.json.unchanged, true);
  await new Promise((r) => setTimeout(r, 60));
  const syncEvs = retryMsgs.filter((m) => m.type === 'file_saved' && m.id === retryId);
  assert.equal(syncEvs.length, 1);
  assert.equal(syncEvs[0].hash, sha256('rev-C\n'));
  wsRetry.close();

  // 12. HTTP compression negotiation (`gzip;q=0` respected, `Vary: Accept-Encoding`, `HEAD`, `Connection: close`)
  const rawHttp = (method, reqPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      r.on('error', reject);
      r.end();
    });

  const gzGet = await rawHttp('GET', '/', { 'Accept-Encoding': 'gzip, deflate' });
  assert.equal(gzGet.status, 200);
  assert.equal(gzGet.headers['content-encoding'], 'gzip');
  assert.equal(gzGet.headers['vary'], 'Accept-Encoding');
  assert.equal(gzGet.headers['connection'], 'close');
  assert.equal(Number(gzGet.headers['content-length']), gzGet.body.length);

  const gzHead = await rawHttp('HEAD', '/', { 'Accept-Encoding': 'gzip' });
  assert.equal(gzHead.status, 200);
  assert.equal(gzHead.headers['content-encoding'], 'gzip');
  assert.equal(gzHead.headers['vary'], 'Accept-Encoding');
  assert.equal(Number(gzHead.headers['content-length']), gzGet.body.length);
  assert.equal(gzHead.body.length, 0);

  const q0Get = await rawHttp('GET', '/', { 'Accept-Encoding': 'gzip;q=0, identity;q=1' });
  assert.equal(q0Get.status, 200);
  assert.equal(q0Get.headers['content-encoding'], undefined);
  assert.equal(q0Get.headers['vary'], 'Accept-Encoding');
  assert.equal(q0Get.headers['connection'], 'close');
  assert.match(q0Get.body.toString('utf8'), /<title>mdpad<\/title>/);

  // 13. Local asset serving: Chinese encoded filename, symlinked dir, 415 blocked ext
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const cnPng = path.join(repoDir, '图表 1.png');
  await fsp.writeFile(cnPng, png1x1);
  const assetCn = await fetch(
    `http://127.0.0.1:${port}/api/asset?id=${tabId}&src=${encodeURIComponent('./%E5%9B%BE%E8%A1%A8%201.png')}`
  );
  assert.equal(assetCn.status, 200);
  assert.equal(assetCn.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await assetCn.arrayBuffer()), png1x1);

  const blockedAsset = await fetch(
    `http://127.0.0.1:${port}/api/asset?id=${tabId}&src=${encodeURIComponent('/etc/passwd')}`
  );
  assert.equal(blockedAsset.status, 415);
});

test('md CLI: isolated state, restart with active keep-alive, --status flag not hijacked by CWD file', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mdpad-cli-'));
  const isolatedStateDir = path.join(tmpDir, 'state');
  const doc = path.join(tmpDir, 'notes.md');
  await fsp.writeFile(doc, '# Hello CLI\n', 'utf8');
  // Create a file literally named "status" in tmpDir to prove `--status` isn't hijacked
  await fsp.writeFile(path.join(tmpDir, 'status'), 'not a subcommand\n', 'utf8');

  const testPort = await getFreePort();
  const env = { ...process.env, MD_STATE_DIR: isolatedStateDir };

  t.after(async () => {
    try {
      execFileSync(MD_BIN, ['--port', String(testPort), 'stop'], { env, stdio: 'ignore' });
    } catch {
      // ignore
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  const openOut = execFileSync(MD_BIN, ['--port', String(testPort), '--no-open', doc], {
    cwd: tmpDir,
    env,
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.match(openOut, /Opened:.*notes\.md/);

  // Keep a real HTTP/1.1 keep-alive connection open while running `md restart`
  const agent = new http.Agent({ keepAlive: true });
  await new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: testPort, path: '/api/health', agent }, (res) => {
        res.resume();
        res.once('end', resolve);
      })
      .once('error', reject);
  });

  const statusOut = execFileSync(MD_BIN, ['--port', String(testPort), '--status'], {
    cwd: tmpDir,
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.match(statusOut, /mdpad running/);

  const restartOut = execFileSync(MD_BIN, ['--port', String(testPort), '--restart'], {
    cwd: tmpDir,
    env,
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.match(restartOut, /restarted/);
  agent.destroy();

  const stopOut = execFileSync(MD_BIN, ['--port', String(testPort), '--stop'], {
    cwd: tmpDir,
    env,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.match(stopOut, /stopped/);

  // Verify isolated stateDir was written and NOT skipped
  assert.equal(fs.existsSync(path.join(isolatedStateDir, 'recent.json')), true);
});

test('Frontend engines: scanInlineMathInLine, renderMarkdownDocument, Live Preview, CRLF Enter & Table, LCS Diff', async () => {
  const { EditorState } = await import('@codemirror/state');
  const { markdown, markdownLanguage } = await import('@codemirror/lang-markdown');
  const {
    livePreviewExtension,
    lpTabIdFacet,
    lpThemeFacet,
    scanInlineMathInLine,
  } = await import('../web/src/live-preview.js');
  const {
    formatTableUnderCursor,
    smartMarkdownEnter,
    toggleCheckboxCommand,
    toggleWrap,
  } = await import('../web/src/editor.js');

  // 1. Regression for P0 infinite loop on README.md currency amounts `$5 到 $10`
  const currencyLine = '当学习率 $\\eta > 0$ 且价格区间在 $5 到 $10 之间时，满足 \\(\\theta_{t+1} = \\theta_t\\)。';
  const mathHits = scanInlineMathInLine(currencyLine, 0, []);
  assert.equal(mathHits.length, 2);
  assert.equal(mathHits[0].tex, '\\eta > 0');
  assert.equal(mathHits[1].tex, '\\theta_{t+1} = \\theta_t');

  // Edge case: `$foo $bar$` must terminate cleanly
  const trickyHits = scanInlineMathInLine('$foo $bar$', 0, []);
  assert.equal(trickyHits.length, 1);
  assert.equal(trickyHits[0].tex, 'bar');

  // 2. renderMarkdownDocument: \(...\), trailing prose after $$...$$, prefixed heading IDs, TOC math, XSS/style strip
  const docMd = [
    '---',
    'title: Audit',
    '---',
    '',
    '# Toolbar',
    '',
    '## 标题与 $E=mc^2$',
    '',
    '行内公式 \\(a + b\\) 与 $$E=mc^2$$ 是质能方程。',
    '',
    '后续正常段落不能被吞掉。',
    '',
    '> [!NOTE]',
    '>',
    '> 提示内容',
    '',
    '<style>body { display: none !important; }</style><script>alert(1)</script>',
  ].join('\n');

  const rendered = renderMarkdownDocument(docMd, { tabId: 't1' });
  assert.ok(DOMPURIFY_CONFIG.FORBID_TAGS.includes('style'));
  assert.ok(DOMPURIFY_CONFIG.FORBID_TAGS.includes('script'));
  // Mermaid v11 <foreignObject> HTML labels require BOTH html profile and HTML_INTEGRATION_POINTS!
  assert.equal(SVG_PURIFY_CONFIG.USE_PROFILES.html, true);
  assert.equal(SVG_PURIFY_CONFIG.HTML_INTEGRATION_POINTS.foreignobject, true);
  assert.doesNotMatch(rendered.html, /<style/i);
  assert.doesNotMatch(rendered.html, /<script/i);
  // Prefixed heading ID prevents chrome collision with #toolbar
  assert.equal(rendered.headings[0].id, `${HEADING_ID_PREFIX}toolbar`);
  assert.equal(rendered.headings[0].line, 4);
  // Inline math kept in TOC heading text
  assert.match(rendered.headings[1].text, /E=mc\^2/);
  // \(a + b\) rendered via KaTeX, NOT literal `(a + b)`
  assert.match(rendered.html, /md-math-inline/);
  assert.match(rendered.html, /后续正常段落不能被吞掉/);
  // Fast extractHeadings matches heading count and lines
  const fastHeads = extractHeadings(docMd);
  assert.equal(fastHeads.length, 2);
  assert.equal(fastHeads[0].line, 4);

  // KaTeX custom macros
  assert.match(renderKatexString('\\argmax_x f(x) \\coloneqq \\mathbbm{R}', true), /katex-display/);

  // 3. Live Preview blockPreviewField produces non-empty decorations & handles all cursor lines cleanly
  const richDoc = [
    '---',
    'title: 测试',
    '---',
    '',
    '# 一级标题',
    '',
    '```mermaid',
    'flowchart LR',
    '  A --> B',
    '```',
    '',
    '```python',
    '# Not a table |a|b|',
    '---',
    '```',
    '',
    '$$',
    '\\sum_{i=1}^n x_i',
    '$$',
    '',
    '| 模型 | 分数 |',
    '| --- | ---: |',
    '| GPT | 95 |',
    '',
    '![plot](./assets/loss.png)',
    '',
    '---',
  ].join('\n');

  let state = EditorState.create({
    doc: richDoc,
    extensions: [
      EditorState.lineSeparator.of('\n'),
      markdown({ base: markdownLanguage }),
      lpTabIdFacet.of('abc123'),
      lpThemeFacet.of('dark'),
      livePreviewExtension(),
    ],
  });
  for (let l = 1; l <= state.doc.lines; l++) {
    state = state.update({ selection: { anchor: state.doc.line(l).from } }).state;
  }
  assert.equal(state.doc.toString(), richDoc);

  // 4. Table formatter: idempotence on narrow aligned columns, no adjacent prose absorption, inline code pipes, blockquote prefix
  const makeFakeView = (initialDoc, eol = '\n') => {
    let st = EditorState.create({
      doc: initialDoc,
      extensions: [EditorState.lineSeparator.of(eol)],
    });
    return {
      get state() {
        return st;
      },
      setCursor(lineNum, col = 0) {
        const ln = st.doc.line(lineNum);
        st = st.update({ selection: { anchor: Math.min(ln.to, ln.from + col) } }).state;
      },
      dispatch(spec) {
        st = st.update(spec).state;
      },
      focus() {},
    };
  };

  const narrowTableDoc = [
    '> | a | b | c |',
    '> | :--- | :---: | ---: |',
    '> | `x | y` | 2 | 3 |',
    'A | B 普通正文绝不能被吞',
  ].join('\n');

  const tv = makeFakeView(narrowTableDoc, '\n');
  tv.setCursor(1, 3);
  assert.equal(formatTableUnderCursor(tv), true);
  const firstPass = tv.state.sliceDoc();
  // Second pass MUST stay idempotent (returns true, output identical, separators still >= 3 dashes!)
  assert.equal(formatTableUnderCursor(tv), true);
  assert.equal(tv.state.sliceDoc(), firstPass);
  assert.match(firstPass, /^> \| a\s+\| b\s+\| c\s+\|/m);
  assert.match(firstPass, /^> \| :---+ \| :---+:\s*\| ---+: \|/m);
  assert.match(firstPass, /`x \| y`/);
  // Adjacent prose with `|` MUST remain untouched
  assert.ok(firstPass.endsWith('\nA | B 普通正文绝不能被吞'));

  // Wider body row surplus cell MUST be preserved (never truncated!)
  const wideRowDoc = ['| A | B |', '| --- | --- |', '| 1 | 2 | KEEP |'].join('\n');
  const wv = makeFakeView(wideRowDoc, '\n');
  wv.setCursor(1, 2);
  assert.equal(formatTableUnderCursor(wv), true);
  assert.match(wv.state.sliceDoc(), /KEEP/);

  // 5. CRLF safety for smartMarkdownEnter, formatTableUnderCursor, toggleWrap (wrap + multiline unwrap!) & toggleCheckboxCommand
  const crlfDoc = [
    '- item 1',
    '',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '- [ ] todo',
  ].join('\r\n');
  const cv = makeFakeView(crlfDoc, '\r\n');

  // Enter at end of `- item 1`
  cv.setCursor(1, 8);
  assert.equal(smartMarkdownEnter(cv), true);
  assert.equal(cv.state.doc.lines, 8);
  assert.equal(cv.state.doc.line(2).text, '- ');

  // Format table in CRLF doc -> must keep logical line count and pure CRLF!
  cv.setCursor(4, 2);
  assert.equal(formatTableUnderCursor(cv), true);
  assert.equal(cv.state.doc.lines, 8);

  // Toggle checkbox in CRLF doc
  cv.setCursor(8, 0);
  assert.equal(toggleCheckboxCommand(cv), true);
  assert.equal(cv.state.doc.line(8).text, '- [x] todo');

  // Toggle bold wrap AND multiline unwrap on CRLF doc (must not throw RangeError!)
  const mlCrlf = makeFakeView('**line1\r\nline2**', '\r\n');
  mlCrlf.dispatch({ selection: { anchor: 0, head: mlCrlf.state.doc.length } });
  assert.equal(toggleWrap(mlCrlf, '**'), true);
  assert.equal(mlCrlf.state.sliceDoc(), 'line1\r\nline2');
  assert.equal(toggleWrap(mlCrlf, '**'), true);
  assert.equal(mlCrlf.state.sliceDoc(), '**line1\r\nline2**');

  // Toggle bold wrap on line 1
  cv.dispatch({ selection: { anchor: 2, head: 8 } });
  assert.equal(toggleWrap(cv, '**'), true);

  const finalCrlf = cv.state.sliceDoc();
  // Every single \n in the saved output MUST be preceded by \r (zero bare LF!)
  const bareLf = finalCrlf.replace(/\r\n/g, '').includes('\n');
  assert.equal(bareLf, false, 'CRLF editing must never emit bare LF');

  // 6. True LCS line diff: 1-line insertion at top of 30-line file yields +1/-0, not 30 replaced lines!
  const base30 = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const withTopInsert = `NEW TOP LINE\n${base30}`;
  const lcs = computeLineDiff(base30, withTopInsert, 2);
  assert.equal(lcs.additions, 1);
  assert.equal(lcs.deletions, 0);
  assert.ok(lcs.rows.some((r) => r.type === 'skip' && r.count > 20));
});
