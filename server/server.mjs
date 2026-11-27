import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { FileStore, MAX_FILE_BYTES, expandUserPath } from './file-store.mjs';

const gzipAsync = promisify(zlib.gzip);
const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);

function acceptsGzip(headerValue) {
  if (!headerValue) return false;
  const parts = String(headerValue).split(',');
  let gzipQ = null;
  let starQ = null;
  for (const rawPart of parts) {
    const segs = rawPart.trim().split(';').map((s) => s.trim().toLowerCase());
    const coding = segs[0];
    if (coding !== 'gzip' && coding !== '*') continue;
    let q = 1;
    for (let i = 1; i < segs.length; i++) {
      if (segs[i].startsWith('q=')) {
        const parsed = Number(segs[i].slice(2));
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (coding === 'gzip') gzipQ = q;
    else if (coding === '*') starQ = q;
  }
  if (gzipQ !== null) return gzipQ > 0;
  return starQ !== null && starQ > 0;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(APP_ROOT, 'dist');
const VERSION = '0.2.0';

const LOCAL_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const LOCAL_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const ASSET_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

const MAX_ASSET_BYTES = 50 * 1024 * 1024; // 50 MB stream cap

export function runtimeDir() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return path.join(os.tmpdir(), `mdpad-${uid}`);
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'Connection': 'close',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_FILE_BYTES + 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;

    req.on('data', (chunk) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const err = new Error(`Request body exceeds limit (${maxBytes} bytes)`);
        err.statusCode = 413;
        return reject(err);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Enforce loopback Host AND strict same-host Origin matching.
 * Supports arbitrary Mac port-forwarding (e.g. Mac 8888 -> container 4193, where
 * both Host and Origin are `127.0.0.1:8888`), while blocking cross-port localhost
 * web pages (e.g. `http://127.0.0.1:3000` hitting `ws://127.0.0.1:4193/ws`).
 */
function isLocalRequest(req, { requireOriginMatch = false } = {}) {
  const host = (req.headers.host || '').trim();
  if (!host || !LOCAL_HOST_RE.test(host)) return false;

  const origin = req.headers.origin;
  if (!origin) {
    return !requireOriginMatch;
  }
  if (!LOCAL_ORIGIN_RE.test(origin)) return false;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    return originHost === host.toLowerCase();
  } catch {
    return false;
  }
}

async function resolveRealRoots(candidates) {
  const roots = new Set();
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      roots.add(await fsp.realpath(dir));
    } catch {
      roots.add(path.resolve(dir));
    }
  }
  return Array.from(roots);
}

export function createMdpadServer({
  port = Number(process.env.MD_PORT || 4193),
  host = '127.0.0.1',
  stateDir,
  distDir = DIST_DIR,
  writeRuntimeFile = true,
  exitOnShutdown = false,
  requireDist = false,
} = {}) {
  const clients = new Set();
  const gzipAssetCache = new Map(); // immutable /assets/* -> { mtimeMs, size, gz }

  function broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const ws of clients) {
      if (ws.readyState === 1) {
        ws.send(data);
      }
    }
  }

  const store = new FileStore({
    stateDir,
    onExternalChange(filePayload) {
      broadcast({ type: 'file_changed', file: filePayload });
    },
  });

  const server = http.createServer(async (req, res) => {
    const reqStart = Date.now();
    if (writeRuntimeFile) {
      res.on('finish', () => {
        if (req.url && req.url !== '/api/health') {
          console.log(
            `[mdpad] ${req.method} ${req.url} ${res.statusCode} ${Date.now() - reqStart}ms`
          );
        }
      });
    }
    try {
      if (!isLocalRequest(req)) {
        return sendJson(res, 403, { error: 'Forbidden: non-local or cross-origin request' });
      }

      let reqUrl;
      try {
        reqUrl = new URL(req.url || '/', `http://${req.headers.host}`);
      } catch {
        return sendJson(res, 400, { error: 'Malformed request URL' });
      }

      const pathname = reqUrl.pathname;
      const method = req.method || 'GET';

      // Require custom header on all mutating API requests to prevent cross-site form CSRF
      if (pathname.startsWith('/api/') && method !== 'GET' && method !== 'HEAD') {
        if (req.headers['x-md-client'] !== '1') {
          return sendJson(res, 403, { error: 'Missing X-MD-Client header' });
        }
      }

      if (pathname === '/api/health' && method === 'GET') {
        const actualPort = server.address()?.port ?? port;
        const distReady = fs.existsSync(path.join(distDir, 'index.html'));
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          port: actualPort,
          version: VERSION,
          distReady,
          activeClients: clients.size,
          openCount: store.tabs.size,
        });
      }

      if (pathname === '/api/state' && method === 'GET') {
        return sendJson(res, 200, store.getState());
      }

      if (pathname === '/api/open' && method === 'POST') {
        const body = await readJsonBody(req);
        const { tab, content } = await store.openFile(body.path, {
          cwd: body.cwd,
          allowCreate: Boolean(body.allowCreate),
          focus: body.focus !== false,
          stripFragment: false,
          decodeUrl: false,
        });
        broadcast({ type: 'tab_opened', tab, focus: body.focus !== false });
        const actualPort = server.address()?.port ?? port;
        const url = `http://127.0.0.1:${actualPort}/?tab=${encodeURIComponent(tab.id)}`;
        return sendJson(res, 200, {
          tab,
          content,
          url,
          activeClients: clients.size,
        });
      }

      if (pathname === '/api/open-relative' && method === 'POST') {
        const body = await readJsonBody(req);
        const entry = store.getEntry(body.fromId);
        const baseDir = entry ? entry.dir : process.cwd();
        const rawHref = String(body.href || '');
        const lineMatch =
          rawHref.match(/#[Ll](\d+)/) || rawHref.match(/:(\d+)(?::\d+)?$/);
        const targetLine = lineMatch ? Math.max(0, Number(lineMatch[1]) - 1) : null;

        const target = expandUserPath(rawHref, baseDir, {
          stripFragment: true,
          decodeUrl: true,
        });
        const { tab, content } = await store.openFile(target, {
          cwd: baseDir,
          allowCreate: false,
          focus: true,
          stripFragment: false,
          decodeUrl: false,
        });
        broadcast({ type: 'tab_opened', tab, focus: true });
        return sendJson(res, 200, { tab, content, targetLine });
      }

      const fileMatch = pathname.match(/^\/api\/file\/([a-f0-9]+)$/);
      if (fileMatch) {
        const id = fileMatch[1];
        if (method === 'GET') {
          const data = await store.readFile(id);
          return sendJson(res, 200, data);
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const result = await store.saveFile(id, body);
          if (result.conflict) {
            return sendJson(res, 409, result);
          }
          const { diskChangedSinceTracked, ...publicResult } = result;
          const originClientId =
            typeof body?.clientId === 'string' && body.clientId.length <= 128
              ? body.clientId
              : null;
          if (!publicResult.unchanged || diskChangedSinceTracked) {
            broadcast({
              type: 'file_saved',
              id,
              hash: publicResult.hash,
              mtimeMs: publicResult.mtimeMs,
              size: publicResult.size,
              originClientId,
            });
          }
          return sendJson(res, 200, publicResult);
        }
      }

      const pasteMatch = pathname.match(/^\/api\/file\/([a-f0-9]+)\/paste-image$/);
      if (pasteMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const saved = await store.savePastedImage(pasteMatch[1], body);
        return sendJson(res, 200, saved);
      }

      const tabMatch = pathname.match(/^\/api\/tabs\/([a-f0-9]+)$/);
      if (tabMatch && method === 'DELETE') {
        const id = tabMatch[1];
        store.closeTab(id);
        broadcast({ type: 'tab_closed', id, activeId: store.activeId });
        return sendJson(res, 200, { ok: true, activeId: store.activeId });
      }

      const focusMatch = pathname.match(/^\/api\/tabs\/([a-f0-9]+)\/focus$/);
      if (focusMatch && method === 'POST') {
        const ok = store.focusTab(focusMatch[1]);
        if (!ok) return sendJson(res, 404, { error: 'Tab not found' });
        return sendJson(res, 200, { ok: true, activeId: store.activeId });
      }

      if (pathname === '/api/asset' && method === 'GET') {
        const tabId = reqUrl.searchParams.get('id') || '';
        const src = reqUrl.searchParams.get('src') || '';
        const entry = store.getEntry(tabId);
        if (!entry || !src) {
          return sendJson(res, 404, { error: 'Asset not found' });
        }

        const resolved = expandUserPath(src, entry.dir, {
          stripFragment: true,
          decodeUrl: true,
        });
        const ext = path.extname(resolved).toLowerCase();
        const mime = ASSET_MIME[ext];
        if (!mime) {
          return sendJson(res, 415, { error: 'Unsupported asset type' });
        }

        let realAsset;
        let st;
        try {
          realAsset = await fsp.realpath(resolved);
          st = await fsp.stat(realAsset);
        } catch {
          return sendJson(res, 404, { error: 'Asset file not found' });
        }

        if (!st.isFile()) {
          return sendJson(res, 400, { error: 'Asset is not a regular file' });
        }
        if (st.size > MAX_ASSET_BYTES) {
          return sendJson(res, 413, { error: 'Asset exceeds 50 MB limit' });
        }

        const allowedRoots = await resolveRealRoots([
          entry.dir,
          path.dirname(entry.realPath),
          os.homedir(),
          os.tmpdir(),
        ]);
        const allowed = allowedRoots.some(
          (root) => realAsset === root || realAsset.startsWith(root + path.sep)
        );
        if (!allowed) {
          return sendJson(res, 403, { error: 'Asset path outside allowed roots' });
        }

        let fh;
        let openedSt;
        try {
          fh = await fsp.open(realAsset, 'r');
          openedSt = await fh.stat();
        } catch (openErr) {
          if (fh) await fh.close().catch(() => {});
          const code = openErr?.code === 'EACCES' ? 403 : 404;
          return sendJson(res, code, { error: 'Unable to open asset file' });
        }

        if (!openedSt.isFile()) {
          await fh.close().catch(() => {});
          return sendJson(res, 400, { error: 'Asset is not a regular file' });
        }
        if (openedSt.size > MAX_ASSET_BYTES) {
          await fh.close().catch(() => {});
          return sendJson(res, 413, { error: 'Asset exceeds 50 MB limit' });
        }

        const headers = {
          'Content-Type': mime,
          'Content-Length': String(openedSt.size),
          'Cache-Control': 'no-cache',
          'Connection': 'close',
          'X-Content-Type-Options': 'nosniff',
        };
        if (ext === '.svg') {
          headers['Content-Security-Policy'] =
            "default-src 'none'; style-src 'unsafe-inline'; sandbox";
        }
        res.writeHead(200, headers);
        const stream = fh.createReadStream({ autoClose: true });
        stream.on('error', () => {
          fh.close().catch(() => {});
          if (!res.destroyed) res.destroy();
        });
        res.on('close', () => {
          if (!stream.destroyed) stream.destroy();
        });
        return stream.pipe(res);
      }

      if (pathname === '/api/shutdown' && method === 'POST') {
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          close().finally(() => {
            if (exitOnShutdown) process.exit(0);
          });
        }, 20);
        return;
      }

      // Static frontend serving from dist/
      if (method === 'GET' || method === 'HEAD') {
        let decodedPath;
        try {
          decodedPath = decodeURIComponent(pathname);
        } catch {
          return sendJson(res, 400, { error: 'Invalid percent-encoding in path' });
        }

        const safeRel = path.normalize(decodedPath).replace(/^(\.\.[/\\])+/, '');
        const resolvedDist = path.resolve(distDir);
        let target = path.resolve(
          resolvedDist,
          safeRel === '/' ? 'index.html' : safeRel.replace(/^[/\\]+/, '')
        );
        if (target !== resolvedDist && !target.startsWith(resolvedDist + path.sep)) {
          return sendJson(res, 403, { error: 'Forbidden' });
        }

        let st = await fsp.stat(target).catch(() => null);
        if (!st || !st.isFile()) {
          if (!pathname.startsWith('/assets/') && !pathname.startsWith('/api/')) {
            target = path.join(resolvedDist, 'index.html');
            st = await fsp.stat(target).catch(() => null);
          }
        }
        if (st && st.isFile()) {
          const ext = path.extname(target).toLowerCase();
          const mime = STATIC_MIME[ext] || 'application/octet-stream';
          const cache = pathname.startsWith('/assets/')
            ? 'public, max-age=31536000, immutable'
            : 'no-cache';
          const headers = {
            'Content-Type': mime,
            'Cache-Control': cache,
            'Connection': 'close',
            'X-Content-Type-Options': 'nosniff',
          };
          if (ext === '.html') {
            headers['Content-Security-Policy'] =
              "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: http: data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'";
          }
          const compressible = COMPRESSIBLE_EXTS.has(ext) && st.size >= 512;
          if (compressible) {
            headers['Vary'] = 'Accept-Encoding';
          }
          const wantGzip = compressible && acceptsGzip(req.headers['accept-encoding']);

          if (wantGzip) {
            let gzBuf = null;
            const cached = pathname.startsWith('/assets/') ? gzipAssetCache.get(target) : null;
            if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
              gzBuf = cached.gz;
            } else {
              let raw;
              try {
                raw = await fsp.readFile(target);
              } catch {
                return sendJson(res, 404, { error: 'Not found' });
              }
              gzBuf = await gzipAsync(raw, { level: 6 });
              if (pathname.startsWith('/assets/')) {
                if (gzipAssetCache.size > 64) gzipAssetCache.clear();
                gzipAssetCache.set(target, { mtimeMs: st.mtimeMs, size: st.size, gz: gzBuf });
              }
            }
            headers['Content-Encoding'] = 'gzip';
            headers['Content-Length'] = String(gzBuf.length);
            res.writeHead(200, headers);
            if (method === 'HEAD') return res.end();
            return res.end(gzBuf);
          }

          if (method === 'HEAD') {
            headers['Content-Length'] = String(st.size);
            res.writeHead(200, headers);
            return res.end();
          }
          let fh;
          let openedSt;
          try {
            fh = await fsp.open(target, 'r');
            openedSt = await fh.stat();
          } catch {
            if (fh) await fh.close().catch(() => {});
            return sendJson(res, 404, { error: 'Not found' });
          }
          headers['Content-Length'] = String(openedSt.size);
          res.writeHead(200, headers);
          const stream = fh.createReadStream({ autoClose: true });
          stream.on('error', () => {
            fh.close().catch(() => {});
            if (!res.destroyed) res.destroy();
          });
          res.on('close', () => {
            if (!stream.destroyed) stream.destroy();
          });
          return stream.pipe(res);
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const code = err?.statusCode || 500;
      sendJson(res, code, { error: err?.message || 'Internal server error' });
    }
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    try {
      if (!isLocalRequest(req, { requireOriginMatch: true })) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host}`);
      if (reqUrl.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
    }
  });

  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.send(JSON.stringify({ type: 'hello', state: store.getState() }));
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => clients.delete(ws));
  });

  let runtimeFile = null;
  let closing = false;

  async function listen() {
    if (requireDist && !fs.existsSync(path.join(distDir, 'index.html'))) {
      throw new Error(`Frontend build missing at ${distDir}/index.html. Run: npm run build`);
    }

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const actualPort = server.address().port;
    if (writeRuntimeFile) {
      const rdir = runtimeDir();
      await fsp.mkdir(rdir, { recursive: true });
      runtimeFile = path.join(rdir, `daemon-${actualPort}.json`);
      await fsp.writeFile(
        runtimeFile,
        JSON.stringify({ pid: process.pid, port: actualPort, host, startedAt: Date.now() }, null, 2),
        'utf8'
      );
    }
    return { port: actualPort, host };
  }

  async function close() {
    if (closing) return;
    closing = true;
    store.dispose();
    for (const ws of clients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    clients.clear();
    if (runtimeFile) {
      await fsp.unlink(runtimeFile).catch(() => {});
      runtimeFile = null;
    }
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, wss, store, listen, close };
}

// Direct daemon entrypoint
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.MD_PORT || 4193);
  const instance = createMdpadServer({
    port,
    exitOnShutdown: true,
    requireDist: true,
  });
  instance
    .listen()
    .then(({ port: boundPort }) => {
      console.log(`[mdpad] listening on http://127.0.0.1:${boundPort} (pid ${process.pid})`);
    })
    .catch((err) => {
      console.error(`[mdpad] failed to start:`, err.message);
      process.exit(1);
    });

  const shutdown = () => {
    instance.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
