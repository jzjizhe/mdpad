import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(APP_ROOT, 'server', 'server.mjs');
const DIST_INDEX = path.join(APP_ROOT, 'dist', 'index.html');
const DEFAULT_PORT = Number(process.env.MD_PORT || 4193);

function printHelp() {
  console.log(`md — Fast single-file Markdown reader & source-preserving web editor

Usage:
  md <file.md> [file2.md ...]   Open one or more Markdown files (starts daemon automatically)
  md                            Open current workspace / recent tabs in browser
  md status                     Show daemon status & open files
  md stop                       Stop background daemon
  md restart                    Restart background daemon

Options:
  -p, --port <port>             Daemon port (default: ${DEFAULT_PORT} or $MD_PORT)
  --open                        Force open browser via Rex even if a tab is already connected
  --no-open                     Do not auto-open browser; only print URL
  -h, --help                    Show this help

Mac port-forward (one-time setup):
  Rex UI:  Forward Port -> localhost:${DEFAULT_PORT}
  or SSH:  ssh -L ${DEFAULT_PORT}:127.0.0.1:${DEFAULT_PORT} ...
`);
}

function runtimeDir() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return path.join(os.tmpdir(), `mdpad-${uid}`);
}

function resolveCliPath(raw) {
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(process.cwd(), raw);
}

async function apiRequest(port, pathname, { method = 'GET', body, timeoutMs = 2000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { 'X-MD-Client': '1' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function checkHealth(port) {
  try {
    const r = await apiRequest(port, '/api/health', { timeoutMs: 800 });
    return r.ok && r.data?.ok ? r.data : null;
  } catch {
    return null;
  }
}

async function waitForShutdown(port, maxMs = 3000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const h = await checkHealth(port);
    if (!h) return true;
    await new Promise((r) => setTimeout(r, 60));
  }
  return false;
}

async function ensureDaemon(port) {
  const health = await checkHealth(port);
  if (health) {
    if (health.distReady === false) {
      throw new Error(`Frontend assets missing. Run: cd ${APP_ROOT} && npm run build`);
    }
    return health;
  }

  if (!fs.existsSync(DIST_INDEX)) {
    throw new Error(`Frontend build not found at ${DIST_INDEX}. Run: cd ${APP_ROOT} && npm run build`);
  }

  const rdir = runtimeDir();
  fs.mkdirSync(rdir, { recursive: true });
  const logFile = path.join(rdir, `server-${port}.log`);
  const outFd = fs.openSync(logFile, 'a');

  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: { ...process.env, MD_PORT: String(port) },
  });
  child.unref();
  fs.closeSync(outFd);

  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    const h = await checkHealth(port);
    if (h) return h;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`mdpad daemon failed to start on port ${port}. See ${logFile}`);
}

function findRexAppClient() {
  try {
    const out = execFileSync('rex', ['client', 'ls'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out.split(/\r?\n/).slice(1).filter(Boolean);
    for (const line of lines) {
      const cols = line.trim().split(/\s{2,}/);
      if (cols.length >= 3 && cols[2] === 'app') {
        return cols[0];
      }
    }
  } catch {
    // rex not available
  }
  return null;
}

function openUrlViaRex(url) {
  const client = findRexAppClient();
  if (!client) return false;
  try {
    execFileSync('rex', ['do', '-C', client, 'client.url.open', `url=${url}`], {
      timeout: 2000,
      stdio: 'ignore',
    });
    return client;
  } catch {
    return false;
  }
}

function hasRexForwardForPort(port) {
  try {
    const out = execFileSync('rex', ['forward', 'ls'], {
      encoding: 'utf8',
      timeout: 1200,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return new RegExp(`:${port}(?:\\s|$)`).test(out);
  } catch {
    return false;
  }
}

async function main() {
  const args = process.argv.slice(2);
  let port = DEFAULT_PORT;
  let forceOpen = false;
  let noOpen = false;
  let explicitCmd = null;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') {
      printHelp();
      return;
    } else if (a === '--open') {
      forceOpen = true;
    } else if (a === '--no-open') {
      noOpen = true;
    } else if (a === '-p' || a === '--port') {
      port = Number(args[++i]);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        console.error('md: invalid port');
        process.exit(1);
      }
    } else if (a === '--status') {
      explicitCmd = 'status';
    } else if (a === '--stop') {
      explicitCmd = 'stop';
    } else if (a === '--restart') {
      explicitCmd = 'restart';
    } else if (a.startsWith('-')) {
      console.error(`md: unknown option ${a}`);
      process.exit(1);
    } else {
      positional.push(a);
    }
  }

  const subcmd =
    explicitCmd ||
    (positional.length === 1 &&
    ['status', 'stop', 'restart'].includes(positional[0]) &&
    !fs.existsSync(positional[0])
      ? positional[0]
      : null);

  if (subcmd) {
    if (subcmd === 'status') {
      const health = await checkHealth(port);
      if (!health) {
        console.log(`mdpad daemon is not running on port ${port}.`);
        return;
      }
      const st = await apiRequest(port, '/api/state');
      console.log(
        `mdpad running on http://127.0.0.1:${health.port} (pid ${health.pid}, browsers: ${health.activeClients}, tabs: ${health.openCount})`
      );
      for (const tab of st.data?.tabs || []) {
        const mark = tab.id === st.data?.activeId ? '*' : ' ';
        console.log(` ${mark} ${tab.path}`);
      }
      return;
    }

    if (subcmd === 'stop' || subcmd === 'restart') {
      const health = await checkHealth(port);
      if (health) {
        await apiRequest(port, '/api/shutdown', { method: 'POST' }).catch(() => {});
        const down = await waitForShutdown(port, 3000);
        if (!down) {
          throw new Error(`Timed out waiting for mdpad daemon on port ${port} to stop`);
        }
        console.log(`mdpad daemon stopped (port ${port}).`);
      } else if (subcmd === 'stop') {
        console.log(`mdpad daemon is not running on port ${port}.`);
      }
      if (subcmd === 'restart') {
        const started = await ensureDaemon(port);
        console.log(`mdpad daemon restarted on http://127.0.0.1:${started.port} (pid ${started.pid}).`);
      }
      return;
    }
  }

  const health = await ensureDaemon(port);
  let lastUrl = `http://127.0.0.1:${port}/`;
  let activeClients = health.activeClients || 0;

  for (let i = 0; i < positional.length; i++) {
    const raw = positional[i];
    const abs = resolveCliPath(raw);
    const focus = i === positional.length - 1;
    const res = await apiRequest(port, '/api/open', {
      method: 'POST',
      body: { path: abs, cwd: process.cwd(), allowCreate: true, focus },
      timeoutMs: 5000,
    });
    if (!res.ok) {
      console.error(`md: failed to open ${raw}: ${res.data?.error || res.status}`);
      process.exitCode = 1;
      continue;
    }
    lastUrl = res.data.url;
    activeClients = res.data.activeClients;
    const tag = res.data.tab?.exists ? '' : ' (new file)';
    console.log(`Opened: ${res.data.tab.path}${tag}`);
  }

  let openedClient = false;
  if (!noOpen && (forceOpen || activeClients === 0)) {
    openedClient = openUrlViaRex(lastUrl);
  }

  if (activeClients > 0 && !forceOpen) {
    console.log(`Synced to open browser tab -> ${lastUrl}`);
  } else if (openedClient) {
    console.log(`Browser opened via Rex (${openedClient}) -> ${lastUrl}`);
  } else {
    console.log(`Open in browser -> ${lastUrl}`);
  }

  if (activeClients === 0 && !hasRexForwardForPort(port)) {
    console.log(
      `Tip: If your browser cannot open port ${port}, forward it locally (e.g., ssh -L ${port}:127.0.0.1:${port} <host> or Rex -> Forward Port).`
    );
  }
}

main().catch((err) => {
  console.error(`md: ${err.message}`);
  process.exit(1);
});
