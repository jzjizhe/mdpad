import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MB
const MAX_RECENT = 30;
const SELF_WRITE_GRACE_MS = 2500;
const WATCH_DEBOUNCE_MS = 120;

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function sha256(data) {
  return crypto
    .createHash('sha256')
    .update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
    .digest('hex');
}

export function fileIdFor(absPath) {
  return crypto.createHash('sha256').update(absPath, 'utf8').digest('hex').slice(0, 12);
}

export function detectEolInfo(text) {
  const crlfCount = (text.match(/\r\n/g) || []).length;
  const totalLf = (text.match(/\n/g) || []).length;
  const bareLfCount = totalLf - crlfCount;
  if (crlfCount === 0) return { eol: '\n', mixedEol: false };
  if (bareLfCount === 0) return { eol: '\r\n', mixedEol: false };
  return {
    eol: crlfCount >= bareLfCount ? '\r\n' : '\n',
    mixedEol: true,
  };
}

export function detectEol(text) {
  return detectEolInfo(text).eol;
}

/**
 * For files that originally contained mixed LF/CRLF line endings, preserve
 * each unchanged prefix/suffix line's exact original line ending so editing
 * a few lines never flips unrelated lines in `git diff`.
 */
export function reconcileMixedEol(oldText, newText, fallbackEol = '\n') {
  // Split preserving EVERY character (including standalone `\r`) — never drops bytes!
  const splitLinesWithEol = (s) => {
    const parts = s.split(/(\r\n|\n)/);
    const out = [];
    for (let i = 0; i < parts.length; i += 2) {
      const text = parts[i];
      const eol = parts[i + 1] || '';
      if (i === parts.length - 1 && text === '' && eol === '' && out.length > 0) break;
      out.push({ text, eol });
    }
    return out;
  };

  const oldLines = splitLinesWithEol(oldText);
  const newLines = splitLinesWithEol(newText);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix].text === newLines[prefix].text) {
    if (newLines[prefix].eol !== '') {
      newLines[prefix].eol = oldLines[prefix].eol || fallbackEol;
    }
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix].text === newLines[newLines.length - 1 - suffix].text
  ) {
    const oldItem = oldLines[oldLines.length - 1 - suffix];
    const newItem = newLines[newLines.length - 1 - suffix];
    if (newItem.eol !== '') {
      newItem.eol = oldItem.eol || fallbackEol;
    }
    suffix++;
  }

  // Align untouched interior lines between separated edits via LCS (falls back to greedy match on giant slices)
  const midOldStart = prefix;
  const midOldEnd = oldLines.length - suffix;
  const midNewStart = prefix;
  const midNewEnd = newLines.length - suffix;
  const m = midOldEnd - midOldStart;
  const n = midNewEnd - midNewStart;

  const runDpLcs = (oStart, oEnd, nStart, nEnd) => {
    const dm = oEnd - oStart;
    const dn = nEnd - nStart;
    const stride = dn + 1;
    const dp = new Int32Array((dm + 1) * stride);
    for (let i = dm - 1; i >= 0; i--) {
      const oldTxt = oldLines[oStart + i].text;
      for (let j = dn - 1; j >= 0; j--) {
        if (oldTxt === newLines[nStart + j].text) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < dm && j < dn) {
      const oldItem = oldLines[oStart + i];
      const newItem = newLines[nStart + j];
      if (oldItem.text === newItem.text) {
        if (newItem.eol !== '') {
          newItem.eol = oldItem.eol || fallbackEol;
        }
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        i++;
      } else {
        if (newItem.eol !== '') newItem.eol = fallbackEol;
        j++;
      }
    }
    while (j < dn) {
      const newItem = newLines[nStart + j];
      if (newItem.eol !== '') newItem.eol = fallbackEol;
      j++;
    }
  };

  const alignSubGap = (oStart, oEnd, nStart, nEnd) => {
    let os = oStart;
    let oe = oEnd;
    let ns = nStart;
    let ne = nEnd;
    while (os < oe && ns < ne && oldLines[os].text === newLines[ns].text) {
      if (newLines[ns].eol !== '') {
        newLines[ns].eol = oldLines[os].eol || fallbackEol;
      }
      os++;
      ns++;
    }
    while (os < oe && ns < ne && oldLines[oe - 1].text === newLines[ne - 1].text) {
      if (newLines[ne - 1].eol !== '') {
        newLines[ne - 1].eol = oldLines[oe - 1].eol || fallbackEol;
      }
      oe--;
      ne--;
    }
    const gm = oe - os;
    const gn = ne - ns;
    if (gn <= 0) return;
    if (gm <= 0) {
      for (let j = ns; j < ne; j++) {
        if (newLines[j].eol !== '') newLines[j].eol = fallbackEol;
      }
      return;
    }
    if (gm * gn <= 250_000) {
      runDpLcs(os, oe, ns, ne);
      return;
    }
    // Bounded monotonic fallback for giant sub-gaps containing only high-frequency duplicate lines
    const localMap = new Map();
    const localCursor = new Map();
    for (let i = os; i < oe; i++) {
      const t = oldLines[i].text;
      let list = localMap.get(t);
      if (!list) {
        list = [];
        localMap.set(t, list);
        localCursor.set(t, 0);
      }
      list.push(i);
    }
    let lastIdx = os - 1;
    for (let j = ns; j < ne; j++) {
      const newItem = newLines[j];
      if (newItem.eol === '') continue;
      const cands = localMap.get(newItem.text);
      if (cands) {
        let p = localCursor.get(newItem.text);
        while (p < cands.length && cands[p] <= lastIdx) p++;
        if (p < cands.length) {
          const candIdx = cands[p];
          const jumpDist = candIdx - (lastIdx + 1);
          const confirmedJump =
            jumpDist <= 64 ||
            (j + 1 < ne && candIdx + 1 < oe && newLines[j + 1].text === oldLines[candIdx + 1].text) ||
            (j + 2 < ne && candIdx + 2 < oe && newLines[j + 2].text === oldLines[candIdx + 2].text);
          if (confirmedJump) {
            newItem.eol = oldLines[candIdx].eol || fallbackEol;
            lastIdx = candIdx;
            localCursor.set(newItem.text, p + 1);
            continue;
          }
        }
        localCursor.set(newItem.text, p);
      }
      newItem.eol = fallbackEol;
    }
  };

  if (m > 0 && n > 0) {
    if (m * n <= 1_440_000) {
      runDpLcs(midOldStart, midOldEnd, midNewStart, midNewEnd);
    } else {
      // Exact O((m + n) log n) Patience / Hunt-Szymanski LIS anchor alignment for giant files:
      // globally maximizes matched low-frequency lines so neither distant false matches nor
      // large deletions with interleaved edits ever poison untouched surviving line endings.
      const MAX_ANCHOR_OCCURRENCES = 8;
      const oldMap = new Map();
      for (let i = midOldStart; i < midOldEnd; i++) {
        const t = oldLines[i].text;
        let list = oldMap.get(t);
        if (!list) {
          list = [];
          oldMap.set(t, list);
        }
        list.push(i);
      }

      const tails = [];
      const tailNodes = [];
      for (let j = midNewStart; j < midNewEnd; j++) {
        const cands = oldMap.get(newLines[j].text);
        if (!cands || cands.length > MAX_ANCHOR_OCCURRENCES) continue;
        // Iterate candidates descending so one new line can extend at most one LIS chain
        for (let k = cands.length - 1; k >= 0; k--) {
          const candIdx = cands[k];
          let lo = 0;
          let hi = tails.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (tails[mid] < candIdx) lo = mid + 1;
            else hi = mid;
          }
          tails[lo] = candIdx;
          tailNodes[lo] = {
            oldIdx: candIdx,
            newIdx: j,
            prev: lo > 0 ? tailNodes[lo - 1] : null,
          };
        }
      }

      const anchors = [];
      let cur = tailNodes.length > 0 ? tailNodes[tailNodes.length - 1] : null;
      while (cur) {
        anchors.push(cur);
        cur = cur.prev;
      }
      anchors.reverse();

      let prevOld = midOldStart;
      let prevNew = midNewStart;
      for (const anchor of anchors) {
        if (prevNew < anchor.newIdx) {
          alignSubGap(prevOld, anchor.oldIdx, prevNew, anchor.newIdx);
        }
        const newItem = newLines[anchor.newIdx];
        if (newItem.eol !== '') {
          newItem.eol = oldLines[anchor.oldIdx].eol || fallbackEol;
        }
        prevOld = anchor.oldIdx + 1;
        prevNew = anchor.newIdx + 1;
      }
      if (prevNew < midNewEnd) {
        alignSubGap(prevOld, midOldEnd, prevNew, midNewEnd);
      }
    }
  } else if (n > 0) {
    for (let j = midNewStart; j < midNewEnd; j++) {
      if (newLines[j].eol !== '') newLines[j].eol = fallbackEol;
    }
  }

  return newLines.map((l) => l.text + l.eol).join('');
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

/**
 * Resolve a user/link path into an absolute normalized filesystem path.
 * - `stripFragment`: ONLY enable for Markdown links / URLs, NEVER for direct CLI paths
 *   (so filenames containing `#` like `C#Guide.md` stay byte-intact).
 * - `decodeUrl`: enable for Markdown href/src strings percent-encoded by markdown-it.
 */
export function expandUserPath(rawPath, cwd, { stripFragment = false, decodeUrl = false } = {}) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  let p = rawPath.trim();

  if (p.startsWith('file://')) {
    try {
      p = safeDecodeURIComponent(new URL(p).pathname);
    } catch {
      p = safeDecodeURIComponent(p.slice('file://'.length));
    }
    if (stripFragment) {
      p = p.replace(/#.*$/, '');
    }
  } else {
    if (stripFragment) {
      p = p.replace(/#.*$/, '');
      // Strip optional line suffix like `doc.md:42` or `doc.md:42:10` on Markdown links
      p = p.replace(/:\d+(?::\d+)?$/, '');
    }
    if (decodeUrl) {
      p = safeDecodeURIComponent(p);
    }
  }

  if (p === '~') {
    p = os.homedir();
  } else if (p.startsWith('~/')) {
    p = path.join(os.homedir(), p.slice(2));
  }
  if (!path.isAbsolute(p)) {
    p = path.resolve(cwd || process.cwd(), p);
  }
  return path.normalize(p);
}

function looksBinary(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function resolveSymlinkTarget(filePath) {
  // POSIX component-by-component path traversal so `symlink/../file` resolves `symlink`
  // BEFORE applying `..` — matching the OS kernel even for dangling symlinks and never
  // lexically collapsing `alias/..` onto an unrelated file!
  const MAX_SYMLINKS = 40;
  let symlinkCount = 0;
  let sawSymlink = false;

  const abs = path.resolve(filePath);
  const parsedRoot = path.parse(abs).root;
  let current = parsedRoot;
  const pending = abs.slice(parsedRoot.length).split(path.sep).filter(Boolean);

  while (pending.length > 0) {
    const seg = pending.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      // Every component inside `current` is already physically resolved (symlink-free)
      current = path.dirname(current);
      continue;
    }

    const next = path.join(current, seg);
    let lst;
    try {
      lst = await fsp.lstat(next);
    } catch (lstatErr) {
      if (lstatErr?.code !== 'ENOENT') throw lstatErr;
      // Reject `missing_dir/../sibling` instead of lexically collapsing onto an unrelated file
      if (pending.includes('..')) {
        const err = new Error(`Parent directory does not exist in path: ${filePath}`);
        err.statusCode = 400;
        throw err;
      }
      const rest = pending.filter((s) => s && s !== '.');
      const targetPath = rest.length > 0 ? path.join(next, ...rest) : next;
      return { targetPath, mode: null, isSymlink: sawSymlink };
    }

    if (lst.isSymbolicLink()) {
      sawSymlink = true;
      symlinkCount++;
      if (symlinkCount > MAX_SYMLINKS) {
        const err = new Error(`Too many levels of symbolic links: ${filePath}`);
        err.statusCode = 400;
        throw err;
      }
      const linkDest = await fsp.readlink(next);
      // A symlink target ending with `/` at the final leaf requires a directory on POSIX;
      // reject it rather than creating a regular file that later fails `stat()` with ENOTDIR.
      if (linkDest.endsWith(path.sep) && pending.every((s) => !s || s === '.')) {
        const err = new Error(`Symlink target requires a directory: ${filePath}`);
        err.statusCode = 400;
        throw err;
      }
      if (path.isAbsolute(linkDest)) {
        const destRoot = path.parse(linkDest).root;
        current = destRoot;
        const destSegs = linkDest.slice(destRoot.length).split(path.sep).filter(Boolean);
        pending.unshift(...destSegs);
      } else {
        // Keep `current` (the symlink's physical parent directory) and walk `linkDest` segments first
        const destSegs = linkDest.split(path.sep).filter(Boolean);
        pending.unshift(...destSegs);
      }
    } else {
      current = next;
    }
  }

  let mode = null;
  try {
    const st = await fsp.lstat(current);
    mode = st.mode & 0o777;
  } catch {
    mode = null;
  }
  return { targetPath: current, mode, isSymlink: sawSymlink };
}

export class FileStore {
  constructor({ stateDir, onExternalChange } = {}) {
    this.stateDir =
      stateDir ||
      process.env.MD_STATE_DIR ||
      path.join(os.homedir(), '.local', 'state', 'mdpad');
    this.recentFile = path.join(this.stateDir, 'recent.json');
    this.onExternalChange = onExternalChange || (() => {});

    /** @type {Map<string, any>} */
    this.tabs = new Map();
    /** @type {string | null} */
    this.activeId = null;
    /** @type {string[]} */
    this.recent = [];

    /** @type {Map<string, { watcher: fs.FSWatcher, targets: Set<string> }>} */
    this.dirWatchers = new Map();
    /** @type {Map<string, NodeJS.Timeout>} */
    this.debounceTimers = new Map();
    /** @type {Map<string, Promise<any>>} */
    this.saveQueues = new Map();
    /** @type {Map<string, { targetPath: string, hash: string, contentHash: string, ts: number }>} */
    this.recentSaves = new Map();
    this._recentQueue = Promise.resolve();

    this._loadRecentSync();
  }

  _loadRecentSync() {
    try {
      const raw = fs.readFileSync(this.recentFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.recent = parsed.filter((x) => typeof x === 'string').slice(0, MAX_RECENT);
      }
    } catch {
      this.recent = [];
    }
  }

  _saveRecent() {
    const snapshot = JSON.stringify(this.recent, null, 2);
    this._recentQueue = this._recentQueue
      .catch(() => {})
      .then(async () => {
        await fsp.mkdir(this.stateDir, { recursive: true });
        const tmp = `${this.recentFile}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
        await fsp.writeFile(tmp, snapshot, 'utf8');
        await fsp.rename(tmp, this.recentFile);
      })
      .catch(() => {});
  }

  _pushRecent(absPath) {
    this.recent = [absPath, ...this.recent.filter((p) => p !== absPath)].slice(0, MAX_RECENT);
    this._saveRecent();
  }

  _summary(entry) {
    return {
      id: entry.id,
      path: entry.path,
      name: entry.name,
      dir: entry.dir,
      exists: entry.exists,
      hash: entry.hash,
      eol: entry.eol,
      mixedEol: Boolean(entry.mixedEol),
      mtimeMs: entry.mtimeMs,
      size: entry.size,
      openedAt: entry.openedAt,
    };
  }

  getState() {
    return {
      tabs: Array.from(this.tabs.values()).map((e) => this._summary(e)),
      activeId: this.activeId,
      recent: this.recent,
    };
  }

  getEntry(id) {
    return this.tabs.get(id) || null;
  }

  focusTab(id) {
    if (!this.tabs.has(id)) return false;
    this.activeId = id;
    return true;
  }

  async _readDiskFile(absPath) {
    let st;
    try {
      st = await fsp.stat(absPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return {
          exists: false,
          content: '',
          hash: sha256(''),
          eol: '\n',
          mixedEol: false,
          mtimeMs: 0,
          size: 0,
        };
      }
      throw err;
    }

    if (st.isDirectory()) {
      const err = new Error(`Path is a directory, expected a file: ${absPath}`);
      err.statusCode = 400;
      throw err;
    }
    if (st.size > MAX_FILE_BYTES) {
      const err = new Error(`File exceeds 20 MB limit (${st.size} bytes): ${absPath}`);
      err.statusCode = 413;
      throw err;
    }

    const buf = await fsp.readFile(absPath);
    if (looksBinary(buf)) {
      const err = new Error(`Binary file cannot be opened as Markdown: ${absPath}`);
      err.statusCode = 415;
      throw err;
    }

    let content;
    try {
      content = utf8FatalDecoder.decode(buf);
    } catch {
      const err = new Error(
        `Non-UTF-8 file rejected to prevent silent encoding corruption: ${absPath}`
      );
      err.statusCode = 415;
      throw err;
    }

    const eolInfo = detectEolInfo(content);
    return {
      exists: true,
      content,
      hash: sha256(buf),
      eol: eolInfo.eol,
      mixedEol: eolInfo.mixedEol,
      mtimeMs: st.mtimeMs,
      size: st.size,
    };
  }

  async openFile(
    rawPath,
    { cwd, allowCreate = false, focus = true, stripFragment = false, decodeUrl = false } = {}
  ) {
    const absPath = expandUserPath(rawPath, cwd, { stripFragment, decodeUrl });
    if (!absPath) {
      const err = new Error('Missing file path');
      err.statusCode = 400;
      throw err;
    }

    const disk = await this._readDiskFile(absPath);
    if (!disk.exists && !allowCreate) {
      const err = new Error(`File not found: ${absPath}`);
      err.statusCode = 404;
      throw err;
    }

    const id = fileIdFor(absPath);
    const { targetPath: realPath } = await resolveSymlinkTarget(absPath);

    const existing = this.tabs.get(id);
    const entry = existing || {
      id,
      path: absPath,
      realPath,
      name: path.basename(absPath),
      dir: path.dirname(absPath),
      openedAt: Date.now(),
      lastSelfWrite: null,
      watchedDirs: new Set(),
    };

    entry.realPath = realPath;
    // Clear lastSelfWrite once a genuine external change is observed so reverting B -> A is never swallowed
    entry.lastSelfWrite = null;
    entry.exists = disk.exists;
    entry.hash = disk.hash;
    entry.eol = disk.eol;
    entry.mixedEol = disk.mixedEol;
    entry.mtimeMs = disk.mtimeMs;
    entry.size = disk.size;

    this.tabs.set(id, entry);
    if (focus || !this.activeId) {
      this.activeId = id;
    }
    this._pushRecent(absPath);
    this._ensureWatch(entry);

    return {
      tab: this._summary(entry),
      content: disk.content,
    };
  }

  /**
   * Read current disk contents WITHOUT mutating `entry.hash` so a GET request
   * inside the watcher debounce window can never swallow an external `file_changed`.
   */
  async readFile(id) {
    const entry = this.tabs.get(id);
    if (!entry) {
      const err = new Error(`Unknown tab id: ${id}`);
      err.statusCode = 404;
      throw err;
    }
    const disk = await this._readDiskFile(entry.path);
    return {
      ...this._summary(entry),
      exists: disk.exists,
      hash: disk.hash,
      eol: disk.eol,
      mixedEol: disk.mixedEol,
      mtimeMs: disk.mtimeMs,
      size: disk.size,
      content: disk.content,
    };
  }

  async saveFile(id, opts = {}, _depth = 0) {
    const entry = this.tabs.get(id);
    if (!entry) {
      const err = new Error(`Unknown tab id: ${id}`);
      err.statusCode = 404;
      throw err;
    }
    const { targetPath } = await resolveSymlinkTarget(entry.path);
    const lockKey = targetPath;
    const prev = this.saveQueues.get(lockKey) || Promise.resolve();

    let resultPromise;
    resultPromise = prev
      .catch(() => {})
      .then(() => this._saveFileSerialized(entry, opts, lockKey))
      .finally(() => {
        if (this.saveQueues.get(lockKey) === resultPromise) {
          this.saveQueues.delete(lockKey);
        }
      });

    this.saveQueues.set(lockKey, resultPromise);
    const res = await resultPromise;
    if (res?.__retarget) {
      if (_depth < 2) return this.saveFile(id, opts, _depth + 1);
      const err = new Error(`Symlink target changed concurrently while saving: ${entry.path}`);
      err.statusCode = 409;
      throw err;
    }
    return res;
  }

  _recordRecentSave(saveId, targetPath, hash, contentHash) {
    if (!saveId) return;
    if (this.recentSaves.size >= 256) {
      const oldest = this.recentSaves.keys().next().value;
      this.recentSaves.delete(oldest);
    }
    this.recentSaves.set(saveId, { targetPath, hash, contentHash, ts: Date.now() });
  }

  async _saveFileSerialized(entry, { content, baseHash, force = false, saveId = null } = {}, lockKey = null) {
    if (typeof content !== 'string') {
      const err = new Error('Missing content string');
      err.statusCode = 400;
      throw err;
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
      const err = new Error(`Content exceeds 20 MB limit`);
      err.statusCode = 413;
      throw err;
    }

    // Resolve target ONCE inside the lock so locking, conflict-check read, write, and stat
    // always refer to the exact same physical file (even if a symlink is retargeted concurrently).
    const { targetPath, mode: prevMode } = await resolveSymlinkTarget(entry.path);
    if (lockKey && targetPath !== lockKey) {
      return { __retarget: true };
    }

    const disk = await this._readDiskFile(targetPath);
    const conflictResponse = () => ({
      conflict: true,
      diskContent: disk.content,
      diskHash: disk.hash,
      diskEol: disk.eol,
      diskMixedEol: disk.mixedEol,
      diskMtimeMs: disk.mtimeMs,
      diskSize: disk.size,
      diskExists: disk.exists,
    });

    const safeSaveId =
      typeof saveId === 'string' && saveId.length > 0 && saveId.length <= 128 ? saveId : null;
    const rawContentHash = safeSaveId ? sha256(content) : null;

    // Strict per-save idempotency (survives tab close/reopen via store-level map):
    // - Same saveId + same targetPath + same payload: if disk still holds committed hash -> 200 unchanged;
    //   if disk changed/reverted/deleted AFTER commit -> 409 (never undo an external revert!).
    if (safeSaveId && this.recentSaves.has(safeSaveId)) {
      const committed = this.recentSaves.get(safeSaveId);
      if (committed.targetPath === targetPath && committed.contentHash === rawContentHash) {
        if (disk.exists && disk.hash === committed.hash) {
          const diskChangedSinceTracked = !entry.exists || entry.hash !== disk.hash;
          entry.exists = true;
          entry.hash = disk.hash;
          entry.eol = disk.eol;
          entry.mixedEol = disk.mixedEol;
          entry.mtimeMs = disk.mtimeMs;
          entry.size = disk.size;
          return {
            saved: true,
            unchanged: true,
            diskChangedSinceTracked,
            ...this._summary(entry),
          };
        }
        return conflictResponse();
      }
    }

    // Preserve exact per-line EOLs on untouched lines if file originally had mixed EOLs
    let finalContent = content;
    if (disk.exists && disk.mixedEol) {
      finalContent = reconcileMixedEol(disk.content, content, disk.eol);
    }

    const payloadBuf = Buffer.from(finalContent, 'utf8');
    if (payloadBuf.length > MAX_FILE_BYTES) {
      const err = new Error(`Content exceeds 20 MB limit (${payloadBuf.length} bytes)`);
      err.statusCode = 413;
      throw err;
    }

    // Check byte-for-byte identity BEFORE baseHash conflict so retries without a cached saveId
    // (e.g. across daemon restart) never raise a bogus "Both versions are identical" 409!
    const newHash = sha256(payloadBuf);
    if (disk.exists && disk.hash === newHash) {
      const diskChangedSinceTracked = !entry.exists || entry.hash !== newHash;
      entry.exists = true;
      entry.hash = newHash;
      entry.eol = disk.eol;
      entry.mixedEol = disk.mixedEol;
      entry.mtimeMs = disk.mtimeMs;
      entry.size = disk.size;
      this._recordRecentSave(safeSaveId, targetPath, newHash, rawContentHash);
      return {
        saved: true,
        unchanged: true,
        diskChangedSinceTracked,
        ...this._summary(entry),
      };
    }

    if (!force) {
      const expected = typeof baseHash === 'string' && baseHash.length > 0 ? baseHash : null;
      if (disk.exists && (!expected || disk.hash !== expected)) {
        return conflictResponse();
      }
      if (!disk.exists && expected && expected !== sha256('')) {
        return {
          conflict: true,
          diskContent: '',
          diskHash: sha256(''),
          diskEol: '\n',
          diskMixedEol: false,
          diskMtimeMs: 0,
          diskSize: 0,
          diskExists: false,
        };
      }
    }

    // Only suppress the SINGLE latest self-write hash (never older revisions, so `git checkout` reverts are detected!)
    entry.lastSelfWrite = { hash: newHash, ts: Date.now() };

    const targetDir = path.dirname(targetPath);
    await fsp.mkdir(targetDir, { recursive: true });

    const tmpName = `.${path.basename(targetPath)}.mdpad.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const tmpPath = path.join(targetDir, tmpName);

    // Step 1: Write completely to a restricted-mode temp file (never transiently exposes 0600 files as 0644!).
    try {
      const initialMode = prevMode !== null ? 0o600 : 0o644;
      await fsp.writeFile(tmpPath, payloadBuf, { mode: initialMode });
      if (prevMode !== null && prevMode !== 0o600) {
        await fsp.chmod(tmpPath, prevMode);
      }
    } catch (writeErr) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw writeErr;
    }

    // Step 2: Atomic rename only — NEVER truncate destination with direct writeFile on rename failure!
    try {
      await fsp.rename(tmpPath, targetPath);
    } catch (renameErr) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw renameErr;
    }

    const st = await fsp.stat(targetPath);
    const eolInfo = detectEolInfo(finalContent);
    entry.realPath = targetPath;
    entry.exists = true;
    entry.hash = newHash;
    entry.eol = eolInfo.eol;
    entry.mixedEol = eolInfo.mixedEol;
    entry.mtimeMs = st.mtimeMs;
    entry.size = st.size;
    entry.lastSelfWrite = { hash: newHash, ts: Date.now() };
    this._recordRecentSave(safeSaveId, targetPath, newHash, rawContentHash);
    this._ensureWatch(entry);

    return {
      saved: true,
      unchanged: false,
      diskChangedSinceTracked: false,
      ...this._summary(entry),
    };
  }

  async savePastedImage(id, { base64, mimeType }) {
    const entry = this.tabs.get(id);
    if (!entry) {
      const err = new Error(`Unknown tab id: ${id}`);
      err.statusCode = 404;
      throw err;
    }
    const extMap = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
    };
    const ext = extMap[mimeType];
    if (!ext) {
      const err = new Error(`Unsupported image MIME type: ${mimeType}`);
      err.statusCode = 415;
      throw err;
    }
    const buf = Buffer.from(base64, 'base64');
    if (buf.length === 0 || buf.length > 15 * 1024 * 1024) {
      const err = new Error('Invalid image payload size');
      err.statusCode = 400;
      throw err;
    }

    const assetsDir = path.join(entry.dir, 'assets');
    await fsp.mkdir(assetsDir, { recursive: true });
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const filename = `img-${stamp}-${crypto.randomBytes(2).toString('hex')}.${ext}`;
    const absImg = path.join(assetsDir, filename);
    await fsp.writeFile(absImg, buf);
    return {
      relPath: `assets/${filename}`,
      absPath: absImg,
    };
  }

  closeTab(id) {
    const entry = this.tabs.get(id);
    if (!entry) return false;
    this._unwatchEntry(entry);
    const timer = this.debounceTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(id);
    }
    this.tabs.delete(id);
    if (this.activeId === id) {
      const remaining = Array.from(this.tabs.keys());
      this.activeId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
    }
    return true;
  }

  _ensureWatch(entry) {
    const dirs = new Set([path.dirname(entry.path), path.dirname(entry.realPath)]);
    for (const dir of dirs) {
      if (entry.watchedDirs.has(dir)) continue;
      if (!fs.existsSync(dir)) continue;

      let rec = this.dirWatchers.get(dir);
      if (!rec) {
        try {
          const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
            this._handleDirEvent(dir, filename ? String(filename) : null);
          });
          watcher.on('error', () => {
            // Swallow transient watch errors on network filesystems
          });
          rec = { watcher, targets: new Set() };
          this.dirWatchers.set(dir, rec);
        } catch {
          continue;
        }
      }
      rec.targets.add(entry.id);
      entry.watchedDirs.add(dir);
    }
  }

  _unwatchEntry(entry) {
    for (const dir of entry.watchedDirs) {
      const rec = this.dirWatchers.get(dir);
      if (!rec) continue;
      rec.targets.delete(entry.id);
      if (rec.targets.size === 0) {
        try {
          rec.watcher.close();
        } catch {
          // ignore
        }
        this.dirWatchers.delete(dir);
      }
    }
    entry.watchedDirs.clear();
  }

  _handleDirEvent(dir, filename) {
    const rec = this.dirWatchers.get(dir);
    if (!rec) return;

    for (const id of rec.targets) {
      const entry = this.tabs.get(id);
      if (!entry) continue;
      if (filename) {
        const b1 = path.basename(entry.path);
        const b2 = path.basename(entry.realPath);
        if (filename !== b1 && filename !== b2) continue;
      }
      const prevTimer = this.debounceTimers.get(id);
      if (prevTimer) clearTimeout(prevTimer);
      this.debounceTimers.set(
        id,
        setTimeout(() => {
          this.debounceTimers.delete(id);
          this._checkExternalChange(id);
        }, WATCH_DEBOUNCE_MS)
      );
    }
  }

  async _checkExternalChange(id) {
    const entry = this.tabs.get(id);
    if (!entry) return;
    let disk;
    try {
      disk = await this._readDiskFile(entry.path);
    } catch {
      return;
    }

    if (disk.hash === entry.hash && disk.exists === entry.exists) {
      return;
    }

    // Only suppress if disk matches the SINGLE latest self-write within grace window
    const sw = entry.lastSelfWrite;
    if (sw && Date.now() - sw.ts < SELF_WRITE_GRACE_MS && sw.hash === disk.hash && disk.exists) {
      entry.hash = disk.hash;
      entry.mtimeMs = disk.mtimeMs;
      entry.size = disk.size;
      entry.exists = disk.exists;
      return;
    }

    // Clear lastSelfWrite once a genuine external change is observed so reverting B -> A is never swallowed
    entry.lastSelfWrite = null;
    entry.exists = disk.exists;
    entry.hash = disk.hash;
    entry.eol = disk.eol;
    entry.mixedEol = disk.mixedEol;
    entry.mtimeMs = disk.mtimeMs;
    entry.size = disk.size;

    this.onExternalChange({
      ...this._summary(entry),
      content: disk.content,
    });
  }

  dispose() {
    for (const t of this.debounceTimers.values()) clearTimeout(t);
    this.debounceTimers.clear();
    for (const rec of this.dirWatchers.values()) {
      try {
        rec.watcher.close();
      } catch {
        // ignore
      }
    }
    this.dirWatchers.clear();
  }
}
