import 'katex/dist/katex.min.css';
import './styles.css';
import { openSearchPanel } from '@codemirror/search';
import {
  HEADING_ID_PREFIX,
  TASK_CHECKBOX_LINE_RE,
  computeLineDiff,
  escapeHtml,
  extractHeadings,
  hydrateMermaidBlocks,
  renderMarkdownDocument,
} from './markdown.js';
import { createEditorController } from './editor.js';
import { createScrollSync } from './sync-scroll.js';

// ============================================================================
// Persistent UI Preferences
// ============================================================================
const PREF_KEY = 'mdpad_prefs_v1';
const WIDTH_PRESETS = [680, 820, 980]; // 680px = ideal CJK editorial measure
const EMPTY_FILE_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const CLIENT_ID =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
let saveReqSeq = 0;

function loadPrefs() {
  const defaults = {
    themeMode: 'auto', // 'auto' | 'light' | 'dark'
    fontSize: 16,
    widthIdx: 1,
    tocOpen: window.innerWidth > 1020,
    autoSave: false,
    syncScroll: true,
    lastEditMode: 'live',
    splitRatio: 50,
  };
  try {
    const raw = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
    // Migrate v0.1 `theme` key if present
    if (!raw.themeMode && (raw.theme === 'dark' || raw.theme === 'light')) {
      raw.themeMode = raw.theme;
    }
    return { ...defaults, ...raw };
  } catch {
    return defaults;
  }
}

function savePrefs(p) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(p));
  } catch {
    // ignore
  }
}

const darkMedia = window.matchMedia?.('(prefers-color-scheme: dark)');

function resolveTheme(mode) {
  if (mode === 'dark') return 'dark';
  if (mode === 'winter') return 'winter';
  if (mode === 'light') return 'light';
  return darkMedia?.matches ? 'dark' : 'light';
}

// ============================================================================
// App State
// ============================================================================
const prefs = loadPrefs();
const state = {
  /** @type {Map<string, any>} */
  tabs: new Map(),
  tabOrder: [],
  activeId: null,
  recent: [],
  mode: 'read', // 'read' | 'live' | 'split'
  effectiveTheme: resolveTheme(prefs.themeMode),
  searchHits: [],
  searchIdx: -1,
  mermaidScale: 1,
  mermaidNatW: 0,
  mermaidNatH: 0,
  quickSelectedIdx: 0,
  pendingCloseTabId: null,
  reviewedConflict: null, // { tabId, diskHash } bound to currently displayed diff modal
};

let mountedPreviewTabId = null;
const loadingTabs = new Map();
const pendingExternalChanges = new Map();
let previewRenderTimer = null;
let tocTimer = null;
let readSearchTimer = null;
let suppressDocChange = false;
let lastSyncToastEl = null;
let lastSyncToastCount = 0;

// DOM refs
const $ = (id) => document.getElementById(id);
const els = {
  tabsList: $('tabs-list'),
  workspace: $('workspace'),
  docArea: $('doc-area'),
  editorPane: $('editor-pane'),
  editorHost: $('editor-host'),
  previewPane: $('preview-pane'),
  previewContent: $('preview-content'),
  splitResizer: $('split-resizer'),
  tocSidebar: $('toc-sidebar'),
  tocBackdrop: $('toc-backdrop'),
  tocList: $('toc-list'),
  filePathLabel: $('file-path-label'),
  btnCopyPath: $('btn-copy-path'),
  saveStatus: $('save-status'),
  editTools: $('edit-tools'),
  btnSave: $('btn-save'),
  btnToc: $('btn-toc'),
  btnAppearance: $('btn-appearance'),
  appearancePopover: $('appearance-popover'),
  fontSizeVal: $('font-size-val'),
  chkAutosave: $('chk-autosave'),
  chkSyncScroll: $('chk-sync-scroll'),
  conflictBanner: $('conflict-banner'),
  conflictText: $('conflict-text'),
  btnConflictDiff: $('btn-conflict-diff'),
  btnConflictDisk: $('btn-conflict-disk'),
  btnConflictForce: $('btn-conflict-force'),
  readSearch: $('read-search'),
  readSearchInput: $('read-search-input'),
  readSearchCount: $('read-search-count'),
  statMode: $('stat-mode'),
  statCursor: $('stat-cursor'),
  statCounts: $('stat-counts'),
  statEol: $('stat-eol'),
  statWs: $('stat-ws'),
  emptyPathInput: $('empty-path-input'),
  emptyRecent: $('empty-recent'),
  modalOpen: $('modal-open'),
  quickOpenInput: $('quick-open-input'),
  quickCreateHint: $('quick-create-hint'),
  quickCreateMsg: $('quick-create-msg'),
  btnQuickCreate: $('btn-quick-create'),
  modalRecentList: $('modal-recent-list'),
  modalCloseConfirm: $('modal-close-confirm'),
  closeConfirmText: $('close-confirm-text'),
  modalDiff: $('modal-diff'),
  diffStats: $('diff-stats'),
  diffMtime: $('diff-mtime'),
  diffView: $('diff-view'),
  modalMermaid: $('modal-mermaid'),
  mermaidModalCanvas: $('mermaid-modal-canvas'),
  modalShortcuts: $('modal-shortcuts'),
  toastContainer: $('toast-container'),
};

// ============================================================================
// Toast & Formatting Helpers
// ============================================================================
function toast(msg, ms = 2200) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  el.addEventListener('click', () => el.remove());
  els.toastContainer.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 200);
  }, ms);
  return el;
}

function showThrottledSyncToast(fileName) {
  if (lastSyncToastEl && lastSyncToastEl.isConnected) {
    lastSyncToastCount++;
    lastSyncToastEl.textContent = `Synced disk update: ${fileName} (×${lastSyncToastCount})`;
    return;
  }
  lastSyncToastCount = 1;
  lastSyncToastEl = toast(`Synced disk update: ${fileName}`, 2000);
}

function formatMiddleTruncatedPath(fullPath, maxLen = 46) {
  if (!fullPath || fullPath.length <= maxLen) return fullPath || '';
  const parts = fullPath.split('/').filter(Boolean);
  if (parts.length <= 2) return fullPath;
  const tail = parts.slice(-2).join('/');
  if (tail.length + 2 >= maxLen) return `…/${parts[parts.length - 1]}`;
  return `…/${tail}`;
}

function formatTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ============================================================================
// API Helper (includes X-MD-Client: 1 CSRF guard + hard timeout so saves never hang!)
// ============================================================================
async function api(url, { method = 'GET', body, timeoutMs = 15000 } = {}) {
  const headers = { 'X-MD-Client': '1' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (ctrl.signal.aborted) {
      throw new DOMException('Request timed out', 'AbortError');
    }
    let data;
    try {
      if (!text) {
        if (res.ok) {
          return {
            ok: false,
            status: 0,
            networkError: true,
            data: { error: 'Empty server response' },
          };
        }
        data = {};
      } else {
        data = JSON.parse(text);
      }
    } catch {
      if (res.ok) {
        return {
          ok: false,
          status: 0,
          networkError: true,
          data: { error: 'Truncated or invalid server response' },
        };
      }
      data = {};
    }
    return { ok: res.ok, status: res.status, networkError: false, data };
  } catch (err) {
    const isAbort = ctrl.signal.aborted || err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      networkError: true,
      data: { error: isAbort ? 'Request timed out' : err?.message || 'Network error' },
    };
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// Apply Theme, Typography & Responsive TOC State
// ============================================================================
function isNarrowViewport() {
  return window.innerWidth <= 1020;
}

function applyPrefs() {
  state.effectiveTheme = resolveTheme(prefs.themeMode);
  document.documentElement.setAttribute('data-theme', state.effectiveTheme);
  document.documentElement.style.setProperty('--doc-font-size', `${prefs.fontSize}px`);
  document.documentElement.style.setProperty(
    '--doc-max-width',
    `${WIDTH_PRESETS[prefs.widthIdx] || 820}px`
  );

  els.fontSizeVal.textContent = `${prefs.fontSize}px`;
  els.chkAutosave.checked = prefs.autoSave;
  els.chkSyncScroll.checked = prefs.syncScroll;

  document.querySelectorAll('#seg-theme button').forEach((b) => {
    b.classList.toggle('active', b.dataset.themeMode === prefs.themeMode);
  });
  document.querySelectorAll('#seg-width button').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.widthIdx) === prefs.widthIdx);
  });

  const tocVisible = prefs.tocOpen && state.tabs.size > 0;
  els.btnToc.classList.toggle('active', tocVisible);
  els.tocSidebar.classList.toggle('collapsed', !tocVisible);
  els.tocBackdrop.classList.toggle('hidden', !(tocVisible && isNarrowViewport()));

  editorCtrl.setTheme(state.effectiveTheme);
}

darkMedia?.addEventListener?.('change', () => {
  if (prefs.themeMode === 'auto') {
    applyPrefs();
    renderPreviewNow({ force: true });
  }
});

window.addEventListener('resize', () => {
  applyPrefs();
  scrollSync.invalidateAnchors();
});

// ============================================================================
// CodeMirror 6 Editor & Cached Split Scroll Sync
// ============================================================================
const editorCtrl = createEditorController(els.editorHost, {
  onDocChange(nextContent) {
    if (suppressDocChange) return;
    const tab = getActiveTab();
    if (!tab) return;

    tab.content = nextContent;
    tab.editorState = editorCtrl.view.state;
    const wasDirty = tab.dirty;
    tab.dirty = tab.content !== tab.savedContent || !tab.exists;

    if (tab.dirty !== wasDirty) {
      renderTabBar();
    }
    updateStatusBar();

    if (state.mode === 'split') {
      schedulePreviewRender();
    } else if (state.mode === 'live') {
      scheduleTocUpdate();
    }

    if (prefs.autoSave && tab.dirty && !tab.conflict && !tab.deletedOnDisk) {
      scheduleTabAutoSave(tab);
    }
  },
  onCursorChange(info) {
    els.statCursor.textContent = `Ln ${info.line}, Col ${info.col}`;
    if (state.mode === 'live') {
      updateActiveTocForLine(info.line - 1);
    }
  },
  onLinkClick(href) {
    handleMarkdownHref(href);
  },
  async onPasteImage({ tabId, base64, mimeType }) {
    const targetId = tabId || state.activeId;
    if (!targetId) return null;
    const res = await api(`/api/file/${targetId}/paste-image`, {
      method: 'POST',
      body: { base64, mimeType },
    });
    if (res.ok && res.data?.relPath) {
      toast(`Saved pasted image to ${res.data.relPath}`);
      return res.data.relPath;
    }
    toast(`Failed to save image: ${res.data?.error || res.status}`);
    return null;
  },
  onDeferredInsert(originTabId, originPos, textToInsert) {
    const tab = state.tabs.get(originTabId);
    if (!tab || !tab.editorState) return originPos;
    const { state: nextState, nextPos } = editorCtrl.insertIntoState(
      tab.editorState,
      originPos,
      textToInsert
    );
    tab.editorState = nextState;
    tab.content = tab.editorState.sliceDoc();
    tab.dirty = tab.content !== tab.savedContent || !tab.exists;
    renderTabBar();
    return nextPos;
  },
  onNotify(msg) {
    toast(msg, 2600);
  },
});

const scrollSync = createScrollSync({
  getEditorView: () => editorCtrl.view,
  getPreviewPane: () => els.previewPane,
  isEnabled: () => state.mode === 'split' && prefs.syncScroll,
});

editorCtrl.view.scrollDOM.addEventListener('scroll', () => {
  scrollSync.syncPreviewFromEditor();
  if (state.mode === 'live') {
    updateActiveTocForLine(editorCtrl.getTopVisibleLine());
  }
});
els.previewPane.addEventListener('scroll', () => {
  scrollSync.syncEditorFromPreview();
  updateActiveTocInPreview();
});

// Keep cached split-scroll anchors accurate across lazy image loads, <details> toggles, and TOC resizes
if (typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver(() => scrollSync.invalidateAnchors());
  ro.observe(els.previewContent);
  ro.observe(els.previewPane);
}

// ============================================================================
// Tab Management & Per-Tab Timers
// ============================================================================
function getActiveTab() {
  return state.activeId ? state.tabs.get(state.activeId) || null : null;
}

function scheduleTabAutoSave(tab) {
  if (tab.autoSaveTimer) clearTimeout(tab.autoSaveTimer);
  const targetId = tab.id;
  tab.autoSaveTimer = setTimeout(() => {
    tab.autoSaveTimer = null;
    const current = state.tabs.get(targetId);
    if (current && current.dirty && !current.conflict && !current.deletedOnDisk) {
      saveTab(targetId);
    }
  }, 1200);
}

function clearTabAutoSave(tab) {
  if (tab?.autoSaveTimer) {
    clearTimeout(tab.autoSaveTimer);
    tab.autoSaveTimer = null;
  }
}

async function ensureTabLoaded(tabSummary, { prefetchedData = null } = {}) {
  const id = tabSummary.id;
  let existing = state.tabs.get(id);
  if (existing) {
    existing.name = tabSummary.name ?? existing.name;
    existing.path = tabSummary.path ?? existing.path;
    existing.dir = tabSummary.dir ?? existing.dir;
    existing.detached = false;
    if (
      tabSummary.hash &&
      (tabSummary.hash !== existing.baseHash || Boolean(tabSummary.exists) !== Boolean(existing.exists))
    ) {
      const seqBefore = existing.wsEventSeq || 0;
      const res = await api(`/api/file/${existing.id}`, { timeoutMs: 30000 });
      if (res.ok && res.data?.id && (existing.wsEventSeq || 0) === seqBefore) {
        handleExternalFileChange(res.data, { fromWs: false });
      }
    }
    return existing;
  }

  // Deduplicate concurrent HTTP open + WS tab_opened loads for the same tab ID
  if (loadingTabs.has(id)) {
    return loadingTabs.get(id);
  }

  const loadPromise = (async () => {
    let d = prefetchedData;
    if (!d || typeof d.content !== 'string') {
      const res = await api(`/api/file/${id}`, { timeoutMs: 30000 });
      if (!res.ok || typeof res.data?.content !== 'string') {
        toast(`Failed to read file: ${res.data?.error || res.status || 'Invalid response'}`, 3000);
        return null;
      }
      d = res.data;
    }

    // Re-check after await so a late GET never overwrites an already-installed/edited tab
    const already = state.tabs.get(id);
    if (already) return already;

    const tab = {
      ...d,
      savedContent: d.content,
      baseHash: d.hash,
      dirty: !d.exists,
      detached: false,
      deletedOnDisk: false,
      conflict: null,
      wsEventSeq: 0,
      lastWsEvent: null,
      saveInFlight: false,
      pendingSave: false,
      autoSaveTimer: null,
      scrollRead: 0,
      scrollEditor: 0,
      lastRenderedContent: null,
      lastRenderedTheme: null,
      editorState: editorCtrl.createTabState({
        content: d.content,
        eol: d.eol,
        mixedEol: Boolean(d.mixedEol),
        tabId: d.id,
      }),
    };
    state.tabs.set(tab.id, tab);
    if (!state.tabOrder.includes(tab.id)) {
      state.tabOrder.push(tab.id);
    }
    if (pendingExternalChanges.has(tab.id)) {
      const queued = pendingExternalChanges.get(tab.id);
      pendingExternalChanges.delete(tab.id);
      handleExternalFileChange(queued);
    }
    return tab;
  })().finally(() => {
    loadingTabs.delete(id);
  });

  loadingTabs.set(id, loadPromise);
  return loadPromise;
}

async function activateTab(id, { syncUrl = true, jumpLine = null } = {}) {
  const prevTab = getActiveTab();
  if (prevTab) {
    prevTab.editorState = editorCtrl.view.state;
    prevTab.scrollRead = els.previewPane.scrollTop;
    prevTab.scrollEditor = editorCtrl.view.scrollDOM.scrollTop;
  }

  const sameTab = Boolean(prevTab && prevTab.id === id);

  let tab = state.tabs.get(id);
  if (!tab) {
    const res = await api(`/api/file/${id}`, { timeoutMs: 30000 });
    if (!res.ok || !res.data?.id) return;
    tab = await ensureTabLoaded(res.data, { prefetchedData: res.data });
  }
  if (!tab) return;

  state.activeId = tab.id;
  els.workspace.classList.remove('is-empty');

  if (!sameTab) {
    // Dismiss any conflict diff modal bound to the previous tab so CLI focus switches can never misdirect overwrite
    els.modalDiff.classList.add('hidden');
    state.reviewedConflict = null;

    suppressDocChange = true;
    try {
      editorCtrl.setActiveState(tab.editorState, tab.id, tab.eol, Boolean(tab.mixedEol));
    } finally {
      suppressDocChange = false;
    }
  }

  applyPrefs();
  renderTabBar();
  renderPreviewNow({ force: !sameTab });
  updateConflictBanner();
  updateStatusBar();

  if (typeof jumpLine === 'number') {
    requestAnimationFrame(() => {
      if (state.mode === 'read') {
        scrollSync.scrollPreviewToLine(jumpLine);
      } else {
        editorCtrl.jumpToLine(jumpLine);
      }
    });
  } else if (!sameTab) {
    els.previewPane.scrollTop = tab.scrollRead || 0;
    requestAnimationFrame(() => {
      editorCtrl.view.scrollDOM.scrollTop = tab.scrollEditor || 0;
    });
  }

  if (syncUrl) {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', tab.id);
    window.history.replaceState({}, '', url);
  }
  api(`/api/tabs/${tab.id}/focus`, { method: 'POST' }).catch(() => {});
}

async function openPathInApp(filePath, { allowCreate = false } = {}) {
  const clean = (filePath || '').trim();
  if (!clean) return;
  const res = await api('/api/open', {
    method: 'POST',
    body: { path: clean, allowCreate, focus: true },
    timeoutMs: 30000,
  });
  if (res.status === 404 && !allowCreate) {
    // Show explicit create confirmation button inside Quick Open instead of silently creating typo files
    els.quickCreateMsg.textContent = `File not found: ${clean}`;
    els.quickCreateHint.classList.remove('hidden');
    els.btnQuickCreate.dataset.createPath = clean;
    return;
  }
  if (!res.ok || !res.data?.tab) {
    toast(`Failed to open: ${res.data?.error || res.status || 'Invalid response'}`, 3000);
    return;
  }
  const tab = await ensureTabLoaded(res.data.tab, {
    prefetchedData: { ...res.data.tab, content: res.data.content },
  });
  if (tab) {
    await activateTab(tab.id);
  }
  closeModals();
}

function requestCloseTab(id) {
  const tab = state.tabs.get(id);
  if (!tab) return;
  if (tab.dirty) {
    state.pendingCloseTabId = id;
    els.closeConfirmText.textContent = `"${tab.name}" has unsaved changes. Save before closing?`;
    els.modalCloseConfirm.classList.remove('hidden');
    return;
  }
  performCloseTab(id);
}

async function performCloseTab(id, { allowDirty = false } = {}) {
  const tab = state.tabs.get(id);
  if (tab) clearTabAutoSave(tab);
  await api(`/api/tabs/${id}`, { method: 'DELETE' }).catch(() => {});
  const after = state.tabs.get(id);
  if (!allowDirty && after && after.dirty) {
    after.detached = true;
    renderTabBar();
    toast(`New edits detected while closing; kept unsaved draft for ${after.name}`, 3000);
    return;
  }
  removeLocalTab(id);
}

function removeLocalTab(id) {
  const tab = state.tabs.get(id);
  if (tab) clearTabAutoSave(tab);
  pendingExternalChanges.delete(id);
  state.tabs.delete(id);
  state.tabOrder = state.tabOrder.filter((x) => x !== id);
  if (state.activeId === id) {
    const nextId = state.tabOrder[state.tabOrder.length - 1] || null;
    // Clear activeId BEFORE activateTab(nextId) so `sameTab` is FALSE and nextId's buffer actually mounts!
    state.activeId = null;
    if (nextId) {
      activateTab(nextId);
    } else {
      els.workspace.classList.add('is-empty');
      els.filePathLabel.textContent = 'No file open';
      els.previewContent.innerHTML = '';
      mountedPreviewTabId = null;
      els.tocList.innerHTML = '';
      document.title = 'mdpad';
      applyPrefs();
      renderTabBar();
      renderRecentLists();
      updateConflictBanner();
      updateStatusBar();
    }
  } else {
    renderTabBar();
  }
}

// ============================================================================
// Race-Free Save & Conflict Resolution (Per-Tab Serialized, Snapshot-Safe!)
// ============================================================================
async function saveTab(tabId, { expectedDiskHash = null, force = false } = {}) {
  const tab = state.tabs.get(tabId);
  if (!tab) return false;
  clearTabAutoSave(tab);

  if (tab.saveInFlight) {
    tab.pendingSave = true;
    return false;
  }

  tab.saveInFlight = true;
  if (tab.id === state.activeId) {
    els.saveStatus.textContent = 'Saving…';
  }

  // Snapshot the EXACT content & WS revision sequence before submitting PUT
  const savingContent = tab.content;
  const prevEol = tab.eol;
  const prevMixedEol = Boolean(tab.mixedEol);
  const seqBeforeSave = tab.wsEventSeq || 0;
  let saveSucceeded = false;

  try {
    // If tab was closed by another browser while locally dirty, re-register on daemon first
    if (tab.detached) {
      const re = await api('/api/open', {
        method: 'POST',
        body: { path: tab.path, allowCreate: true, focus: tab.id === state.activeId },
      });
      if (!re.ok) {
        toast(`Failed to reopen: ${re.data?.error || re.status}`, 3000);
        return false;
      }
      tab.detached = false;
    }

    const baseHash = expectedDiskHash || tab.baseHash;
    const saveId = `${CLIENT_ID}:${++saveReqSeq}`;
    const approxBytes = new TextEncoder().encode(savingContent).length;
    const putTimeoutMs = Math.max(
      15000,
      Math.min(60000, 10000 + Math.ceil(approxBytes / (256 * 1024)) * 2000)
    );
    const putPayload = {
      content: savingContent,
      baseHash,
      force,
      saveId,
      clientId: CLIENT_ID,
    };
    let retried = false;
    let res = await api(`/api/file/${tab.id}`, {
      method: 'PUT',
      body: putPayload,
      timeoutMs: putTimeoutMs,
    });
    // Retry once automatically on a fresh socket if a tunnel/keep-alive drop interrupted the first attempt
    if (res.networkError) {
      retried = true;
      res = await api(`/api/file/${tab.id}`, {
        method: 'PUT',
        body: putPayload,
        timeoutMs: putTimeoutMs,
      });
    }

    if (res.status === 409 && res.data?.conflict) {
      const newerWsDuring409 =
        tab.lastWsEvent && tab.lastWsEvent.seq > seqBeforeSave ? tab.lastWsEvent : null;
      if (newerWsDuring409 && !newerWsDuring409.exists) {
        // Newer external deletion already recorded while this 409 was in flight; preserve deleted state!
      } else if (newerWsDuring409 && newerWsDuring409.hash && newerWsDuring409.hash !== res.data.diskHash) {
        // Newer WS revision R2 already arrived; do not downgrade conflict back to stale 409 R1!
      } else {
        tab.conflict = {
          diskContent: res.data.diskContent,
          diskHash: res.data.diskHash,
          diskEol: res.data.diskEol || '\n',
          diskMixedEol: Boolean(res.data.diskMixedEol),
          diskMtimeMs: res.data.diskMtimeMs,
          diskExists: res.data.diskExists,
        };
      }
      if (tab.id === state.activeId) {
        updateConflictBanner();
        updateStatusBar();
      }
      toast('File changed on disk — review the diff to choose how to merge', 3200);
      return false;
    }

    if (!res.ok) {
      toast(`Save failed: ${res.data?.error || res.status}`, 3000);
      if (tab.id === state.activeId) {
        updateConflictBanner();
        updateStatusBar();
      }
      return false;
    }

    // Check whether a NEWER external WS event (deletion, modification, or revert to pre-save hash)
    // arrived after our disk commit but before this PUT response reached the browser!
    const wsArrivedDuringSave =
      tab.lastWsEvent && tab.lastWsEvent.seq > seqBeforeSave ? tab.lastWsEvent : null;
    const deletedDuringSave = Boolean(wsArrivedDuringSave && !wsArrivedDuringSave.exists);
    const newerExternalWrite = Boolean(
      wsArrivedDuringSave &&
        wsArrivedDuringSave.exists &&
        wsArrivedDuringSave.hash &&
        wsArrivedDuringSave.hash !== res.data.hash
    );

    tab.eol = res.data.eol || tab.eol;
    tab.mixedEol = Boolean(res.data.mixedEol);
    tab.savedContent = tab.mixedEol ? savingContent : savingContent.replace(/\r\n|\n/g, tab.eol);
    tab.lastSavedAt = Date.now();

    if (deletedDuringSave) {
      // File was deleted externally after our save committed: keep dirty & deletedOnDisk so draft isn't closed!
      tab.exists = false;
      tab.deletedOnDisk = true;
      tab.conflict = null;
      tab.baseHash = EMPTY_FILE_SHA256;
      tab.hash = EMPTY_FILE_SHA256;
    } else {
      tab.baseHash = res.data.hash;
      tab.hash = res.data.hash;
      tab.exists = true;
      tab.deletedOnDisk = false;
      if (newerExternalWrite) {
        tab.conflict = {
          diskContent: wsArrivedDuringSave.content,
          diskHash: wsArrivedDuringSave.hash,
          diskEol: wsArrivedDuringSave.eol || '\n',
          diskMixedEol: Boolean(wsArrivedDuringSave.mixedEol),
          diskMtimeMs: wsArrivedDuringSave.mtimeMs,
          diskExists: true,
        };
      } else {
        tab.conflict = null;
      }
    }

    // Reconfigure CM6 EOL separator (preserving undo history) when mixed-EOL transitions to pure CRLF/LF on save
    if (prevEol !== tab.eol || prevMixedEol !== tab.mixedEol) {
      if (tab.id === state.activeId) {
        suppressDocChange = true;
        try {
          editorCtrl.reconfigureEol(tab.eol, tab.mixedEol);
          tab.editorState = editorCtrl.view.state;
          tab.content = editorCtrl.view.state.sliceDoc();
        } finally {
          suppressDocChange = false;
        }
      } else if (tab.editorState) {
        tab.editorState = editorCtrl.reconfigureStateEol(tab.editorState, tab.eol, tab.mixedEol);
        tab.content = tab.editorState.sliceDoc();
      }
    }

    // Recompute dirty against LIVE `tab.content` (catches any edits typed or external delete/conflict during PUT!)
    tab.dirty = tab.content !== tab.savedContent || deletedDuringSave || newerExternalWrite;

    if (tab.id === state.activeId) {
      updateConflictBanner();
      updateStatusBar(tab.dirty ? undefined : 'saved');
    }
    renderTabBar();

    if (deletedDuringSave) {
      toast(`${tab.name} was deleted on disk externally — kept local buffer`, 3200);
    } else if (newerExternalWrite) {
      toast(`${tab.name} was updated on disk externally — review diff to merge`, 3200);
    } else if (!tab.dirty) {
      toast(res.data.unchanged && !retried ? 'No changes (disk untouched)' : 'Saved to disk', 1400);
    }
    saveSucceeded = !deletedDuringSave && !newerExternalWrite;
    return saveSucceeded;
  } finally {
    tab.saveInFlight = false;
    if (tab.pendingSave) {
      tab.pendingSave = false;
      if (saveSucceeded && tab.dirty && !tab.conflict && !tab.deletedOnDisk) {
        saveTab(tab.id);
      }
    }
  }
}

function saveActiveTab(opts) {
  if (!state.activeId) return Promise.resolve(false);
  return saveTab(state.activeId, opts);
}

function acceptDiskVersion({ fromDiffModal = false } = {}) {
  const tab = getActiveTab();
  if (!tab || !tab.conflict) return;
  if (fromDiffModal) {
    const reviewed = state.reviewedConflict;
    if (!reviewed || reviewed.tabId !== tab.id) {
      closeModals();
      toast('Active tab changed — action cancelled', 2200);
      return;
    }
    if (reviewed.diskHash !== tab.conflict.diskHash) {
      showConflictDiffModal();
      toast('Disk file changed again — refreshed diff for review', 2600);
      return;
    }
  }
  const { diskContent, diskHash, diskEol, diskMixedEol } = tab.conflict;
  tab.content = diskContent;
  tab.savedContent = diskContent;
  tab.baseHash = diskHash;
  tab.hash = diskHash;
  tab.eol = diskEol || (diskContent.includes('\r\n') ? '\r\n' : '\n');
  tab.mixedEol = Boolean(diskMixedEol);
  tab.dirty = false;
  tab.deletedOnDisk = false;
  tab.conflict = null;

  suppressDocChange = true;
  try {
    tab.editorState = editorCtrl.reloadExternalState({
      content: diskContent,
      eol: tab.eol,
      mixedEol: tab.mixedEol,
      tabId: tab.id,
    });
  } finally {
    suppressDocChange = false;
  }

  closeModals();
  updateConflictBanner();
  renderTabBar();
  renderPreviewNow({ force: true });
  updateStatusBar();
  toast('Loaded latest disk version');
}

function showConflictDiffModal() {
  const tab = getActiveTab();
  if (!tab || !tab.conflict) return;
  state.reviewedConflict = {
    tabId: tab.id,
    diskHash: tab.conflict.diskHash,
  };
  const { rows, additions, deletions } = computeLineDiff(tab.conflict.diskContent, tab.content, 3);

  els.diffStats.innerHTML = `<span class="st-add">+${additions} local</span><span class="st-del">-${deletions} disk</span>`;
  els.diffMtime.textContent = tab.conflict.diskMtimeMs
    ? `Disk updated at ${formatTime(tab.conflict.diskMtimeMs)}`
    : 'File does not exist on disk';

  if (rows.length === 0) {
    els.diffView.innerHTML = '<div class="diff-skip">Both versions are identical</div>';
  } else {
    els.diffView.innerHTML = rows
      .map((r) => {
        if (r.type === 'skip') {
          return `<div class="diff-skip">⋯ ${r.count} unchanged lines hidden ⋯</div>`;
        }
        const cls = r.type === 'add' ? 'diff-add' : r.type === 'del' ? 'diff-del' : 'diff-ctx';
        const sign = r.type === 'add' ? '+' : r.type === 'del' ? '-' : ' ';
        return `<div class="diff-line ${cls}"><span class="diff-ln">${r.lineA ?? ''}</span><span class="diff-ln">${r.lineB ?? ''}</span><span class="diff-sign">${sign}</span><span>${escapeHtml(r.text)}</span></div>`;
      })
      .join('');
  }
  els.modalDiff.classList.remove('hidden');
}

// ============================================================================
// Seamless Mode Switching (Read <-> Live <-> Split) with Scroll Continuity
// ============================================================================
function setMode(nextMode, { jumpLine = null } = {}) {
  if (!['read', 'live', 'split'].includes(nextMode)) return;
  const prevMode = state.mode;
  const tab = getActiveTab();

  // Capture current visual reading line BEFORE switching panes
  let anchorLine = typeof jumpLine === 'number' ? jumpLine : null;
  if (anchorLine === null && tab && prevMode !== nextMode) {
    if (prevMode === 'read') {
      anchorLine = scrollSync.getTopVisiblePreviewLine();
    } else {
      anchorLine = editorCtrl.getTopVisibleLine();
    }
  }

  state.mode = nextMode;
  if (nextMode === 'live' || nextMode === 'split') {
    prefs.lastEditMode = nextMode;
    savePrefs(prefs);
  }

  els.workspace.classList.remove('mode-read', 'mode-live', 'mode-split');
  els.workspace.classList.add(`mode-${nextMode}`);

  document.querySelectorAll('.mode-btn').forEach((b) => {
    const active = b.dataset.mode === nextMode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });

  const isEditing = nextMode !== 'read';
  els.editTools.style.display = isEditing ? 'inline-flex' : 'none';

  if (nextMode !== 'read') {
    closeReadSearch();
  }

  editorCtrl.setLivePreview(nextMode === 'live');

  if (nextMode === 'split') {
    els.editorPane.style.flex = `0 0 ${prefs.splitRatio || 50}%`;
  } else {
    els.editorPane.style.flex = '';
  }

  if (nextMode === 'read' || nextMode === 'split') {
    renderPreviewNow({ force: false });
  }

  requestAnimationFrame(() => {
    scrollSync.invalidateAnchors();
    if (isEditing) {
      editorCtrl.view.requestMeasure();
      if (typeof jumpLine === 'number') {
        editorCtrl.jumpToLine(jumpLine);
      } else if (typeof anchorLine === 'number' && prevMode === 'read') {
        // Move cursor to visible reading line so focus never snaps back to stale line 1
        editorCtrl.scrollToLine(anchorLine, { moveCursor: true, position: 'start' });
      } else if (prevMode === 'read') {
        editorCtrl.view.focus();
      }
      if (nextMode === 'split' && typeof anchorLine === 'number') {
        scrollSync.scrollPreviewToLine(anchorLine);
      }
    } else if (typeof anchorLine === 'number' && prevMode !== 'read') {
      scrollSync.scrollPreviewToLine(anchorLine);
    }
    if (nextMode === 'live') {
      updateActiveTocForLine(editorCtrl.getTopVisibleLine());
    } else {
      updateActiveTocInPreview();
    }
  });

  updateStatusBar();
}

// ============================================================================
// Preview Rendering, Fast TOC, Checkboxes, Links, Copy Buttons
// ============================================================================
let lastRenderedHeadings = [];

function renderPreviewNow({ force = false } = {}) {
  const tab = getActiveTab();
  if (!tab) return;

  if (state.mode === 'read' || state.mode === 'split') {
    if (
      !force &&
      mountedPreviewTabId === tab.id &&
      tab.lastRenderedContent === tab.content &&
      tab.lastRenderedTheme === state.effectiveTheme
    ) {
      renderToc(lastRenderedHeadings);
      return;
    }

    const prevScroll = els.previewPane.scrollTop;
    const { html, headings, mermaidBlocks } = renderMarkdownDocument(tab.content, {
      tabId: tab.id,
    });
    lastRenderedHeadings = headings;
    tab.lastRenderedContent = tab.content;
    tab.lastRenderedTheme = state.effectiveTheme;
    mountedPreviewTabId = tab.id;

    els.previewContent.innerHTML = html;
    els.previewPane.scrollTop = prevScroll;
    scrollSync.invalidateAnchors();

    hydrateMermaidBlocks(
      els.previewContent,
      mermaidBlocks,
      state.effectiveTheme,
      openMermaidZoom,
      () => scrollSync.invalidateAnchors()
    );
    if (!els.readSearch.classList.contains('hidden') && els.readSearchInput.value) {
      runReadSearch(els.readSearchInput.value);
    }
    renderToc(headings);
  } else {
    // Live mode: extract headings in O(N) without touching mounted preview DOM
    lastRenderedHeadings = extractHeadings(tab.content);
    renderToc(lastRenderedHeadings);
  }
}

function schedulePreviewRender() {
  if (previewRenderTimer) clearTimeout(previewRenderTimer);
  previewRenderTimer = setTimeout(() => {
    previewRenderTimer = null;
    renderPreviewNow({ force: true });
  }, 100);
}

function scheduleTocUpdate() {
  if (tocTimer) clearTimeout(tocTimer);
  tocTimer = setTimeout(() => {
    const tab = getActiveTab();
    if (!tab) return;
    lastRenderedHeadings = extractHeadings(tab.content);
    renderToc(lastRenderedHeadings);
    updateActiveTocForLine(editorCtrl.getTopVisibleLine());
  }, 180);
}

function renderToc(headings) {
  if (!headings || headings.length === 0) {
    els.tocList.innerHTML = '<div class="toc-empty">No headings in this document</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const h of headings) {
    const btn = document.createElement('button');
    btn.className = `toc-item toc-l${Math.min(4, h.level)}`;
    btn.textContent = h.text;
    btn.title = h.text;
    btn.dataset.headingId = h.id;
    btn.dataset.headingLine = String(h.line);
    btn.addEventListener('click', () => {
      if (state.mode === 'live' || state.mode === 'split') {
        editorCtrl.jumpToLine(h.line);
        if (state.mode === 'split') {
          scrollSync.scrollPreviewToLine(h.line);
        }
      } else {
        scrollToPreviewHeading(h.id);
      }
      if (isNarrowViewport()) {
        prefs.tocOpen = false;
        applyPrefs();
      }
    });
    frag.appendChild(btn);
  }
  els.tocList.innerHTML = '';
  els.tocList.appendChild(frag);
  if (state.mode === 'live') updateActiveTocForLine(editorCtrl.getTopVisibleLine());
  else updateActiveTocInPreview();
}

function scrollToPreviewHeading(rawAnchor) {
  const decoded = safeDecode(rawAnchor);
  const candidates = [decoded, `${HEADING_ID_PREFIX}${decoded}`];
  for (const cid of candidates) {
    const target = els.previewContent.querySelector(`[id="${CSS.escape(cid)}"]`);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return true;
    }
  }
  return false;
}

function updateActiveTocInPreview() {
  if (state.mode === 'live' || lastRenderedHeadings.length === 0) return;
  const paneTop = els.previewPane.getBoundingClientRect().top;
  let activeId = lastRenderedHeadings[0].id;
  for (const h of lastRenderedHeadings) {
    const el = els.previewContent.querySelector(`[id="${CSS.escape(h.id)}"]`);
    if (!el) continue;
    const relTop = el.getBoundingClientRect().top - paneTop;
    if (relTop <= 80) activeId = h.id;
    else break;
  }
  highlightTocId(activeId);
}

function updateActiveTocForLine(zeroBasedLine) {
  if (lastRenderedHeadings.length === 0) return;
  let activeId = lastRenderedHeadings[0].id;
  for (const h of lastRenderedHeadings) {
    if (h.line <= zeroBasedLine + 2) activeId = h.id;
    else break;
  }
  highlightTocId(activeId);
}

function highlightTocId(activeId) {
  els.tocList.querySelectorAll('.toc-item').forEach((item) => {
    item.classList.toggle('active', item.dataset.headingId === activeId);
  });
}

async function handleMarkdownHref(href) {
  if (!href) return;
  if (/^(https?:|mailto:)/i.test(href)) {
    window.open(href, '_blank', 'noopener,noreferrer');
    return;
  }
  if (href.startsWith('#')) {
    scrollToPreviewHeading(href.slice(1));
    return;
  }
  const tab = getActiveTab();
  if (!tab) return;
  const res = await api('/api/open-relative', {
    method: 'POST',
    body: { fromId: tab.id, href },
    timeoutMs: 30000,
  });
  if (res.ok && res.data?.tab) {
    const opened = await ensureTabLoaded(res.data.tab, {
      prefetchedData: { ...res.data.tab, content: res.data.content },
    });
    if (opened) await activateTab(opened.id, { jumpLine: res.data.targetLine });
  } else {
    toast(`Cannot open link: ${res.data?.error || href}`, 2500);
  }
}

// Preview pane delegated click / dblclick
els.previewContent.addEventListener('click', async (e) => {
  // 1. Copy button on code block (honest error handling)
  const copyBtn = e.target.closest('.md-code-copy:not(.mmd-zoom):not(.mmd-copy)');
  if (copyBtn) {
    const code = copyBtn.closest('.md-code-block')?.querySelector('code')?.textContent || '';
    try {
      await navigator.clipboard.writeText(code);
      copyBtn.textContent = 'Copied';
    } catch {
      copyBtn.textContent = 'Failed';
    }
    setTimeout(() => {
      copyBtn.textContent = 'Copy';
    }, 1200);
    return;
  }

  // 2. Interactive checkbox in Read/Split preview (exact 1-char raw patch, LF & CRLF safe!)
  const cb = e.target.closest('input.md-task-cb');
  if (cb) {
    e.preventDefault();
    const lineIdx = Number(cb.getAttribute('data-checkbox-line'));
    const tab = getActiveTab();
    if (!tab || !Number.isInteger(lineIdx) || lineIdx < 0) return;

    const cmDoc = editorCtrl.view.state.doc;
    if (lineIdx + 1 > cmDoc.lines) return;
    const cmLine = cmDoc.line(lineIdx + 1);
    const m = cmLine.text.match(TASK_CHECKBOX_LINE_RE);
    if (!m) return;

    const charPos = cmLine.from + m[1].length;
    const toChar = m[2] === ' ' ? 'x' : ' ';
    const wasClean = !tab.dirty;

    suppressDocChange = true;
    try {
      editorCtrl.view.dispatch({
        changes: { from: charPos, to: charPos + 1, insert: toChar },
      });
      tab.content = editorCtrl.view.state.sliceDoc();
      tab.editorState = editorCtrl.view.state;
      tab.dirty = tab.content !== tab.savedContent || !tab.exists;
    } finally {
      suppressDocChange = false;
    }

    renderPreviewNow({ force: true });
    renderTabBar();
    updateStatusBar();

    if (wasClean && !tab.conflict) {
      saveTab(tab.id);
    } else if (prefs.autoSave && tab.dirty && !tab.conflict) {
      scheduleTabAutoSave(tab);
    }
    return;
  }

  // 3. Anchor or local .md link
  const link = e.target.closest('a');
  if (link) {
    const anchor = link.getAttribute('data-anchor');
    if (anchor) {
      e.preventDefault();
      scrollToPreviewHeading(anchor);
      return;
    }
    const localHref = link.getAttribute('data-local-href');
    if (localHref) {
      e.preventDefault();
      handleMarkdownHref(localHref);
    }
  }
});

// Double-click blank area of a block in Read mode to jump straight to editing that line,
// WITHOUT hijacking double-click word selection!
els.previewContent.addEventListener('dblclick', (e) => {
  if (state.mode !== 'read') return;
  if (e.target.closest('a, button, input, .md-code-header, .mermaid-svg-host')) return;
  const selText = window.getSelection?.()?.toString().trim() || '';
  if (selText.length > 0) return; // User double-clicked a word to copy it
  const block = e.target.closest('[data-line]');
  const line = block ? Number(block.getAttribute('data-line')) : 0;
  setMode(prefs.lastEditMode || 'live', { jumpLine: Number.isFinite(line) ? line : 0 });
});

// ============================================================================
// UI Chrome Rendering (Tabs with Parent Disambiguation, Status, Banners, Recents)
// ============================================================================
function renderTabBar() {
  const nameCounts = new Map();
  for (const id of state.tabOrder) {
    const t = state.tabs.get(id);
    if (t) nameCounts.set(t.name, (nameCounts.get(t.name) || 0) + 1);
  }

  const frag = document.createDocumentFragment();
  for (const id of state.tabOrder) {
    const tab = state.tabs.get(id);
    if (!tab) continue;
    const isActive = id === state.activeId;
    const el = document.createElement('div');
    el.className = `tab-item${isActive ? ' active' : ''}${tab.dirty ? ' is-dirty' : ''}`;
    el.title = tab.path;
    el.tabIndex = isActive ? 0 : -1;
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', String(isActive));

    const parentName = (nameCounts.get(tab.name) || 0) > 1 ? tab.dir?.split('/').filter(Boolean).pop() : '';
    const parentHtml = parentName ? `<span class="tab-parent">${escapeHtml(parentName)}</span>` : '';
    const dotHtml = tab.dirty ? '<span class="tab-dirty-dot" title="Unsaved changes"></span>' : '';

    el.innerHTML = `<span class="tab-label"><span class="tab-name">${escapeHtml(tab.name)}</span>${parentHtml}</span><span class="tab-close-slot">${dotHtml}<button type="button" class="tab-close" title="Close tab" aria-label="Close ${escapeHtml(tab.name)}">×</button></span>`;

    el.addEventListener('click', (e) => {
      if (e.target.closest('.tab-close')) {
        e.stopPropagation();
        requestCloseTab(id);
      } else {
        activateTab(id);
      }
    });
    el.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        requestCloseTab(id);
      }
    });
    el.addEventListener('keydown', (e) => {
      const idx = state.tabOrder.indexOf(id);
      if (e.key === 'ArrowRight' && state.tabOrder.length > 1) {
        e.preventDefault();
        activateTab(state.tabOrder[(idx + 1) % state.tabOrder.length]);
      } else if (e.key === 'ArrowLeft' && state.tabOrder.length > 1) {
        e.preventDefault();
        activateTab(state.tabOrder[(idx - 1 + state.tabOrder.length) % state.tabOrder.length]);
      }
    });
    frag.appendChild(el);
  }
  els.tabsList.innerHTML = '';
  els.tabsList.appendChild(frag);
}

function updateConflictBanner() {
  const tab = getActiveTab();
  if (tab && tab.conflict) {
    els.conflictBanner.classList.remove('hidden');
    const when = tab.conflict.diskMtimeMs ? ` (${formatTime(tab.conflict.diskMtimeMs)})` : '';
    els.conflictText.textContent = `"${tab.name}" was modified on disk${when} while you have unsaved edits.`;
    els.btnConflictDiff.classList.remove('hidden');
    els.btnConflictDisk.classList.remove('hidden');
    els.btnConflictForce.textContent = 'Overwrite Disk';
  } else if (tab && tab.deletedOnDisk) {
    els.conflictBanner.classList.remove('hidden');
    els.conflictText.textContent = `"${tab.name}" was deleted on disk — your content is kept here.`;
    els.btnConflictDiff.classList.add('hidden');
    els.btnConflictDisk.classList.add('hidden');
    els.btnConflictForce.textContent = 'Restore to Disk';
  } else {
    els.conflictBanner.classList.add('hidden');
  }
}

function updateStatusBar(flashState) {
  const tab = getActiveTab();
  if (!tab) {
    els.filePathLabel.textContent = 'No file open';
    els.btnCopyPath.title = 'Click to copy full path';
    els.saveStatus.textContent = 'Ready';
    els.saveStatus.className = 'status-pill';
    els.btnSave.disabled = true;
    els.statCounts.textContent = '';
    els.statCursor.textContent = '';
    return;
  }

  els.filePathLabel.textContent = formatMiddleTruncatedPath(tab.path);
  els.btnCopyPath.title = `Click to copy path: ${tab.path}`;
  els.btnSave.disabled = !tab.dirty && tab.exists && !tab.deletedOnDisk;
  els.statEol.textContent = tab.mixedEol ? 'Mixed EOL' : tab.eol === '\r\n' ? 'CRLF' : 'LF';

  if (tab.conflict) {
    els.saveStatus.textContent = 'Conflict';
    els.saveStatus.className = 'status-pill conflict';
  } else if (tab.deletedOnDisk) {
    els.saveStatus.textContent = 'Deleted';
    els.saveStatus.className = 'status-pill conflict';
  } else if (tab.dirty) {
    els.saveStatus.textContent = tab.exists ? '● Unsaved' : 'New (unsaved)';
    els.saveStatus.className = 'status-pill dirty';
  } else if (flashState === 'saved') {
    els.saveStatus.textContent = `✓ Saved ${formatTime(tab.lastSavedAt)}`;
    els.saveStatus.className = 'status-pill saved';
  } else if (flashState === 'synced') {
    els.saveStatus.textContent = 'Synced from disk';
    els.saveStatus.className = 'status-pill saved pulse';
  } else {
    els.saveStatus.textContent = 'Synced';
    els.saveStatus.className = 'status-pill';
  }

  const lineCount = editorCtrl.view.state.doc.lines;
  const chars = tab.content.length;
  els.statCounts.textContent = `${lineCount} lines · ${chars} chars`;

  if (state.mode === 'read') {
    els.statMode.textContent = 'Read · E / ⌘E to edit · ⌥1/2/3 switch views · ⌘P Quick Open';
    els.statCursor.textContent = '';
  } else if (state.mode === 'live') {
    els.statMode.textContent = 'Live Preview (lossless source) · ⌘S Save · ⌥⇧F Align Table · ⌘E Read';
  } else {
    els.statMode.textContent = 'Split (Source + Preview) · ⌘S Save · ⌥⇧F Align Table';
  }

  document.title = `${tab.dirty ? '● ' : ''}${tab.name} — mdpad`;
}

function getFilteredRecents(query = '') {
  const q = query.trim().toLowerCase();
  if (!q) return (state.recent || []).slice(0, 12);
  return (state.recent || [])
    .filter((p) => p.toLowerCase().includes(q))
    .slice(0, 12);
}

function renderRecentLists(filterQuery = '') {
  const buildList = (container, list, selectable = false) => {
    if (!list || list.length === 0) {
      container.innerHTML = filterQuery
        ? '<div class="toc-empty">No matching recent files — press Enter to open by path</div>'
        : '';
      return;
    }
    const items = list
      .map((p, idx) => {
        const name = p.split('/').pop() || p;
        const selCls = selectable && idx === state.quickSelectedIdx ? ' selected' : '';
        return `<button type="button" class="recent-item${selCls}" data-recent-path="${escapeHtml(p)}"><span class="recent-name">${escapeHtml(name)}</span><span class="recent-path">${escapeHtml(p)}</span></button>`;
      })
      .join('');
    container.innerHTML = `<div class="recent-title">${filterQuery ? 'Matching Recents' : 'Recent Files'}</div>${items}`;
    container.querySelectorAll('.recent-item').forEach((btn) => {
      btn.addEventListener('click', () => openPathInApp(btn.dataset.recentPath, { allowCreate: false }));
    });
  };
  buildList(els.emptyRecent, (state.recent || []).slice(0, 10), false);
  buildList(els.modalRecentList, getFilteredRecents(filterQuery), true);
}

// ============================================================================
// Read-Mode In-Page Search (debounced, IME-safe)
// ============================================================================
function clearReadSearchHighlights() {
  els.previewContent.querySelectorAll('mark.read-hit').forEach((mark) => {
    mark.replaceWith(document.createTextNode(mark.textContent || ''));
  });
  els.previewContent.normalize();
  state.searchHits = [];
  state.searchIdx = -1;
}

function runReadSearch(query) {
  clearReadSearchHighlights();
  const q = query.trim();
  if (!q) {
    els.readSearchCount.textContent = '0/0';
    return;
  }

  const lowerQ = q.toLowerCase();
  const walker = document.createTreeWalker(els.previewContent, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const p = node.parentElement;
      if (!p || p.closest('.katex, .mermaid-block, .md-code-header')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const textNodes = [];
  let n;
  while ((n = walker.nextNode())) textNodes.push(n);

  const hits = [];
  for (const node of textNodes) {
    const val = node.nodeValue;
    const lowerVal = val.toLowerCase();
    let start = 0;
    let idx = lowerVal.indexOf(lowerQ, start);
    if (idx === -1) continue;

    const frag = document.createDocumentFragment();
    while (idx !== -1) {
      if (idx > start) frag.appendChild(document.createTextNode(val.slice(start, idx)));
      const mark = document.createElement('mark');
      mark.className = 'read-hit';
      mark.textContent = val.slice(idx, idx + q.length);
      frag.appendChild(mark);
      hits.push(mark);
      start = idx + q.length;
      idx = lowerVal.indexOf(lowerQ, start);
    }
    if (start < val.length) frag.appendChild(document.createTextNode(val.slice(start)));
    node.replaceWith(frag);
  }

  state.searchHits = hits;
  if (hits.length > 0) {
    state.searchIdx = 0;
    focusReadHit(0);
  } else {
    els.readSearchCount.textContent = '0/0';
  }
}

function focusReadHit(idx) {
  const hits = state.searchHits;
  if (hits.length === 0) return;
  hits.forEach((h) => h.classList.remove('current'));
  state.searchIdx = ((idx % hits.length) + hits.length) % hits.length;
  const cur = hits[state.searchIdx];
  cur.classList.add('current');
  cur.scrollIntoView({ behavior: 'smooth', block: 'center' });
  els.readSearchCount.textContent = `${state.searchIdx + 1}/${hits.length}`;
}

function openReadSearch() {
  els.readSearch.classList.remove('hidden');
  els.readSearchInput.focus();
  els.readSearchInput.select();
}

function closeReadSearch() {
  if (els.readSearch.classList.contains('hidden')) return;
  els.readSearch.classList.add('hidden');
  clearReadSearchHighlights();
}

// ============================================================================
// Mermaid Zoom Modal (margin:auto + wheel zoom + drag-to-pan — zero clipping!)
// ============================================================================
function openMermaidZoom(svg) {
  state.mermaidScale = 1;
  els.mermaidModalCanvas.innerHTML = `<div class="mermaid-modal-inner" id="mermaid-modal-inner">${svg}</div>`;
  const inner = $('mermaid-modal-inner');
  const svgEl = inner?.querySelector('svg');
  if (svgEl) {
    const vb = svgEl.viewBox?.baseVal;
    state.mermaidNatW = vb?.width || svgEl.getBoundingClientRect().width || 800;
    state.mermaidNatH = vb?.height || svgEl.getBoundingClientRect().height || 500;
  }
  applyMermaidScale();
  els.modalMermaid.classList.remove('hidden');
}

function applyMermaidScale() {
  const inner = $('mermaid-modal-inner');
  const svgEl = inner?.querySelector('svg');
  if (inner && svgEl && state.mermaidNatW > 0) {
    const w = Math.round(state.mermaidNatW * state.mermaidScale);
    const h = Math.round(state.mermaidNatH * state.mermaidScale);
    svgEl.style.width = `${w}px`;
    svgEl.style.height = `${h}px`;
    svgEl.style.maxWidth = 'none';
  }
  $('btn-mz-reset').textContent = `${Math.round(state.mermaidScale * 100)}%`;
}

(() => {
  let panning = false;
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;

  els.mermaidModalCanvas.addEventListener('mousedown', (e) => {
    panning = true;
    startX = e.clientX;
    startY = e.clientY;
    startLeft = els.mermaidModalCanvas.scrollLeft;
    startTop = els.mermaidModalCanvas.scrollTop;
    els.mermaidModalCanvas.classList.add('panning');
  });
  window.addEventListener('mousemove', (e) => {
    if (!panning) return;
    els.mermaidModalCanvas.scrollLeft = startLeft - (e.clientX - startX);
    els.mermaidModalCanvas.scrollTop = startTop - (e.clientY - startY);
  });
  window.addEventListener('mouseup', () => {
    if (!panning) return;
    panning = false;
    els.mermaidModalCanvas.classList.remove('panning');
  });
  els.mermaidModalCanvas.addEventListener(
    'wheel',
    (e) => {
      if (els.modalMermaid.classList.contains('hidden')) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.15 : -0.15;
      state.mermaidScale = Math.max(0.35, Math.min(3.5, +(state.mermaidScale + delta).toFixed(2)));
      applyMermaidScale();
    },
    { passive: false }
  );
})();

function closeModals() {
  els.modalOpen.classList.add('hidden');
  els.modalCloseConfirm.classList.add('hidden');
  els.modalDiff.classList.add('hidden');
  els.modalMermaid.classList.add('hidden');
  els.modalShortcuts.classList.add('hidden');
  els.quickCreateHint.classList.add('hidden');
  state.pendingCloseTabId = null;
  state.reviewedConflict = null;
}

function anyModalOpen() {
  return ![
    els.modalOpen,
    els.modalCloseConfirm,
    els.modalDiff,
    els.modalMermaid,
    els.modalShortcuts,
  ].every((m) => m.classList.contains('hidden'));
}

// ============================================================================
// Split Pane Drag Resizer (uses docArea width so TOC never distorts ratio!)
// ============================================================================
(() => {
  let dragging = false;
  els.splitResizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    els.splitResizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });
  els.splitResizer.addEventListener('dblclick', () => {
    prefs.splitRatio = 50;
    savePrefs(prefs);
    els.editorPane.style.flex = '0 0 50%';
    scrollSync.invalidateAnchors();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging || state.mode !== 'split') return;
    const rect = els.docArea.getBoundingClientRect();
    const avail = Math.max(480, rect.width);
    const pct = Math.max(25, Math.min(75, ((e.clientX - rect.left) / avail) * 100));
    prefs.splitRatio = Math.round(pct * 10) / 10;
    els.editorPane.style.flex = `0 0 ${prefs.splitRatio}%`;
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    els.splitResizer.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    savePrefs(prefs);
    scrollSync.invalidateAnchors();
  });
})();

// ============================================================================
// WebSocket Real-Time Sync with Local Daemon
// ============================================================================
let wsRetryDelay = 500;

function connectWs() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${window.location.host}/ws`);

  ws.addEventListener('open', () => {
    wsRetryDelay = 500;
    els.statWs.className = 'ws-dot connected';
    els.statWs.textContent = '● Connected';
  });

  ws.addEventListener('close', () => {
    els.statWs.className = 'ws-dot disconnected';
    els.statWs.textContent = '○ Reconnecting…';
    setTimeout(connectWs, wsRetryDelay);
    wsRetryDelay = Math.min(4000, wsRetryDelay * 1.5);
  });

  ws.addEventListener('message', async (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }

    if (msg.type === 'hello' && msg.state) {
      await hydrateServerState(msg.state);
    } else if (msg.type === 'tab_opened' && msg.tab) {
      const tab = await ensureTabLoaded(msg.tab);
      if (tab && msg.focus !== false) {
        await activateTab(tab.id);
        toast(`Opened ${tab.name}`, 1400);
      } else {
        renderTabBar();
      }
    } else if (msg.type === 'tab_closed' && msg.id) {
      const localTab = state.tabs.get(msg.id);
      if (localTab && localTab.dirty) {
        // NEVER discard another browser's unsaved edits silently!
        localTab.detached = true;
        toast(`Another window closed ${localTab.name} — kept your unsaved draft`, 3000);
      } else {
        removeLocalTab(msg.id);
      }
    } else if (msg.type === 'file_changed' && msg.file) {
      const tab = state.tabs.get(msg.file.id);
      const eventSeq = tab ? (tab.wsEventSeq = (tab.wsEventSeq || 0) + 1) : null;
      handleExternalFileChange(msg.file, { fromWs: true, eventSeq });
    } else if (msg.type === 'file_saved' && msg.id) {
      // Ignore echoes of our own window's PUT save (eliminates redundant GET + undo-wipe races!)
      if (msg.originClientId && msg.originClientId === CLIENT_ID) return;
      const tab = state.tabs.get(msg.id);
      if (
        tab &&
        msg.hash &&
        (msg.hash !== tab.baseHash ||
          tab.conflict ||
          tab.deletedOnDisk ||
          tab.saveInFlight ||
          (tab.remoteFetchInFlight || 0) > 0)
      ) {
        // Assign monotonic sequence AT NOTIFICATION ARRIVAL so overlapping remote saves
        // B -> C (or B -> revert A) never let an earlier response overwrite a newer revision!
        const eventSeq = (tab.wsEventSeq = (tab.wsEventSeq || 0) + 1);
        tab.remoteFetchInFlight = (tab.remoteFetchInFlight || 0) + 1;
        try {
          const res = await api(`/api/file/${msg.id}`, { timeoutMs: 30000 });
          if (res.ok && res.data?.id && tab.wsEventSeq === eventSeq) {
            handleExternalFileChange(res.data, { fromWs: true, eventSeq });
          }
        } finally {
          tab.remoteFetchInFlight = Math.max(0, (tab.remoteFetchInFlight || 1) - 1);
        }
      }
    }
  });
}

async function hydrateServerState(serverState) {
  state.recent = serverState.recent || [];
  renderRecentLists();

  const urlTabId = new URLSearchParams(window.location.search).get('tab');
  const serverTabs = serverState.tabs || [];

  for (const t of serverTabs) {
    await ensureTabLoaded(t);
  }

  // If daemon restarted empty while browser still holds locally dirty tabs, keep them alive!
  const hasAnyTabs = state.tabs.size > 0;
  if (!hasAnyTabs) {
    els.workspace.classList.add('is-empty');
    applyPrefs();
    renderTabBar();
    updateStatusBar();
    return;
  }

  const serverIds = new Set(serverTabs.map((t) => t.id));
  for (const tab of state.tabs.values()) {
    if (!serverIds.has(tab.id)) {
      tab.detached = true;
    }
  }

  const targetId =
    (urlTabId && state.tabs.has(urlTabId) && urlTabId) ||
    (state.activeId && state.tabs.has(state.activeId) && state.activeId) ||
    (serverState.activeId && state.tabs.has(serverState.activeId) && serverState.activeId) ||
    state.tabOrder[state.tabOrder.length - 1];

  await activateTab(targetId, { syncUrl: true });
}

function handleExternalFileChange(file, { fromWs = true, silent = false, eventSeq = null } = {}) {
  const tab = state.tabs.get(file.id);
  if (!tab) {
    if (loadingTabs.has(file.id)) {
      pendingExternalChanges.set(file.id, file);
    }
    return;
  }

  if (fromWs) {
    const seq = eventSeq ?? (tab.wsEventSeq = (tab.wsEventSeq || 0) + 1);
    tab.lastWsEvent = {
      seq,
      exists: Boolean(file.exists),
      hash: file.hash,
      content: file.content,
      eol: file.eol,
      mixedEol: Boolean(file.mixedEol),
      mtimeMs: file.mtimeMs,
    };
  }

  // External deletion (e.g. git checkout / rm): NEVER blank the user's visible document!
  if (!file.exists) {
    clearTabAutoSave(tab);
    tab.exists = false;
    tab.deletedOnDisk = true;
    tab.conflict = null;
    tab.dirty = true;
    tab.baseHash = EMPTY_FILE_SHA256;
    if (tab.id === state.activeId) {
      updateConflictBanner();
      updateStatusBar();
    }
    renderTabBar();
    if (!silent) toast(`${tab.name} was deleted on disk — kept buffer in editor`, 3200);
    return;
  }

  const wasDeleted = Boolean(tab.deletedOnDisk);
  tab.deletedOnDisk = false;
  if (file.hash === tab.baseHash) {
    if (wasDeleted) {
      tab.exists = true;
      if (tab.content === file.content) {
        tab.dirty = false;
        tab.conflict = null;
        if (tab.id === state.activeId) {
          updateConflictBanner();
          updateStatusBar('synced');
        }
        renderTabBar();
        return;
      }
      // File was recreated empty on disk while editor still holds non-empty buffer -> raise real conflict!
    } else {
      if (tab.conflict) {
        tab.conflict = null;
        if (tab.id === state.activeId) {
          updateConflictBanner();
          updateStatusBar();
        }
      }
      return;
    }
  }

  if (!tab.dirty && !tab.saveInFlight) {
    tab.content = file.content;
    tab.savedContent = file.content;
    tab.baseHash = file.hash;
    tab.hash = file.hash;
    tab.eol = file.eol || tab.eol;
    tab.mixedEol = Boolean(file.mixedEol);
    tab.exists = true;
    tab.conflict = null;

    if (tab.id === state.activeId) {
      const prevReadScroll = els.previewPane.scrollTop;
      suppressDocChange = true;
      try {
        tab.editorState = editorCtrl.reloadExternalState({
          content: file.content,
          eol: tab.eol,
          mixedEol: tab.mixedEol,
          tabId: tab.id,
        });
      } finally {
        suppressDocChange = false;
      }
      renderPreviewNow({ force: true });
      els.previewPane.scrollTop = prevReadScroll;
      updateConflictBanner();
      updateStatusBar('synced');
      if (!silent) showThrottledSyncToast(tab.name);
    } else {
      tab.editorState = editorCtrl.createTabState({
        content: file.content,
        eol: tab.eol,
        mixedEol: tab.mixedEol,
        tabId: tab.id,
      });
    }
  } else {
    tab.exists = true;
    tab.conflict = {
      diskContent: file.content,
      diskHash: file.hash,
      diskEol: file.eol || '\n',
      diskMixedEol: Boolean(file.mixedEol),
      diskMtimeMs: file.mtimeMs,
      diskExists: true,
    };
    if (tab.id === state.activeId && !silent) {
      updateConflictBanner();
      updateStatusBar();
      toast(`${tab.name} was modified externally on disk`, 3200);
    }
  }
}

// ============================================================================
// Event Bindings & macOS-Safe Keyboard Shortcuts
// ============================================================================
document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => setMode(btn.dataset.mode));
});

document.querySelectorAll('.edit-tools .tool-btn').forEach((btn) => {
  btn.addEventListener('click', () => editorCtrl.runCommand(btn.dataset.cmd));
});

// Appearance Popover (Aa)
function closeAppearancePopover() {
  els.appearancePopover.classList.add('hidden');
  els.btnAppearance.setAttribute('aria-expanded', 'false');
}

els.btnAppearance.addEventListener('click', (e) => {
  e.stopPropagation();
  const willOpen = els.appearancePopover.classList.contains('hidden');
  els.appearancePopover.classList.toggle('hidden', !willOpen);
  els.btnAppearance.setAttribute('aria-expanded', String(willOpen));
});

document.addEventListener('click', (e) => {
  if (!els.appearancePopover.classList.contains('hidden') && !e.target.closest('.popover-anchor')) {
    closeAppearancePopover();
  }
});

document.querySelectorAll('#seg-theme button').forEach((btn) => {
  btn.addEventListener('click', () => {
    prefs.themeMode = btn.dataset.themeMode;
    savePrefs(prefs);
    applyPrefs();
    renderPreviewNow({ force: true });
  });
});

document.querySelectorAll('#seg-width button').forEach((btn) => {
  btn.addEventListener('click', () => {
    prefs.widthIdx = Number(btn.dataset.widthIdx);
    savePrefs(prefs);
    applyPrefs();
    scrollSync.invalidateAnchors();
  });
});

$('btn-font-dec').addEventListener('click', () => {
  prefs.fontSize = Math.max(13, prefs.fontSize - 1);
  savePrefs(prefs);
  applyPrefs();
  scrollSync.invalidateAnchors();
});
$('btn-font-inc').addEventListener('click', () => {
  prefs.fontSize = Math.min(24, prefs.fontSize + 1);
  savePrefs(prefs);
  applyPrefs();
  scrollSync.invalidateAnchors();
});

els.chkAutosave.addEventListener('change', () => {
  prefs.autoSave = els.chkAutosave.checked;
  savePrefs(prefs);
  toast(prefs.autoSave ? 'Auto-save enabled' : 'Switched to manual save (⌘S)', 1500);
});

els.chkSyncScroll.addEventListener('change', () => {
  prefs.syncScroll = els.chkSyncScroll.checked;
  savePrefs(prefs);
});

// Copy Path Pill with inline ✓ feedback
els.btnCopyPath.addEventListener('click', async () => {
  const tab = getActiveTab();
  if (!tab) return;
  try {
    await navigator.clipboard.writeText(tab.path);
    els.btnCopyPath.classList.add('copied');
    const prev = els.filePathLabel.textContent;
    els.filePathLabel.textContent = '✓ Path copied';
    setTimeout(() => {
      els.btnCopyPath.classList.remove('copied');
      if (getActiveTab()?.id === tab.id) {
        els.filePathLabel.textContent = prev;
      }
    }, 1200);
  } catch {
    toast('Copy failed: clipboard permission blocked', 2200);
  }
});

els.btnSave.addEventListener('click', () => saveActiveTab());

$('btn-find').addEventListener('click', () => {
  if (state.mode === 'read') openReadSearch();
  else openSearchPanel(editorCtrl.view);
});

const toggleToc = () => {
  prefs.tocOpen = !prefs.tocOpen;
  savePrefs(prefs);
  applyPrefs();
};
els.btnToc.addEventListener('click', toggleToc);
$('btn-toc-close').addEventListener('click', toggleToc);
els.tocBackdrop.addEventListener('click', () => {
  prefs.tocOpen = false;
  applyPrefs();
});

$('btn-shortcuts').addEventListener('click', () => {
  closeModals();
  els.modalShortcuts.classList.remove('hidden');
});

// Conflict & Deleted-File Actions (strictly bound to the EXACT reviewed tab & diskHash!)
const overwriteWithReviewedHash = async ({ fromDiffModal = false } = {}) => {
  const tab = getActiveTab();
  if (!tab) return;
  const reviewed = state.reviewedConflict;
  if (fromDiffModal && (!reviewed || reviewed.tabId !== tab.id || !tab.conflict)) {
    closeModals();
    toast('Active tab changed — overwrite cancelled', 2200);
    return;
  }
  closeModals();
  if (tab.conflict) {
    const expectedHash = fromDiffModal ? reviewed.diskHash : tab.conflict.diskHash;
    // If an AI wrote a newer revision R2 while user was inspecting R1, server returns 409 and reopens review!
    await saveTab(tab.id, { expectedDiskHash: expectedHash, force: false });
  } else if (tab.deletedOnDisk) {
    // Use EMPTY_FILE_SHA256 (NOT blind force: true) so if an agent recreated the file meanwhile, 409 protects it!
    await saveTab(tab.id, { expectedDiskHash: EMPTY_FILE_SHA256, force: false });
  }
};
els.btnConflictDiff.addEventListener('click', showConflictDiffModal);
els.btnConflictDisk.addEventListener('click', () => acceptDiskVersion({ fromDiffModal: false }));
els.btnConflictForce.addEventListener('click', () => overwriteWithReviewedHash({ fromDiffModal: false }));
$('btn-diff-disk').addEventListener('click', () => acceptDiskVersion({ fromDiffModal: true }));
$('btn-diff-force').addEventListener('click', () => overwriteWithReviewedHash({ fromDiffModal: true }));

// Dirty Tab Close Confirm Actions
$('btn-close-cancel').addEventListener('click', closeModals);
$('btn-close-discard').addEventListener('click', () => {
  const id = state.pendingCloseTabId;
  closeModals();
  if (id) performCloseTab(id, { allowDirty: true });
});
$('btn-close-save').addEventListener('click', async () => {
  const id = state.pendingCloseTabId;
  closeModals();
  if (!id) return;
  const ok = await saveTab(id);
  const stillTab = state.tabs.get(id);
  if (ok && stillTab && !stillTab.dirty) {
    performCloseTab(id, { allowDirty: false });
  } else if (ok && stillTab?.dirty) {
    toast('New edits detected during save — close cancelled', 2400);
  }
});

// Quick Open Modal (⌘P) with fuzzy filtering + IME-safe Enter
const openQuickModal = () => {
  closeModals();
  state.quickSelectedIdx = 0;
  els.quickOpenInput.value = '';
  els.quickCreateHint.classList.add('hidden');
  renderRecentLists('');
  els.modalOpen.classList.remove('hidden');
  els.quickOpenInput.focus();
};

$('btn-quick-open').addEventListener('click', openQuickModal);
els.quickOpenInput.addEventListener('input', () => {
  state.quickSelectedIdx = 0;
  els.quickCreateHint.classList.add('hidden');
  renderRecentLists(els.quickOpenInput.value);
});
els.quickOpenInput.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  const matches = getFilteredRecents(els.quickOpenInput.value);
  if (e.key === 'ArrowDown' && matches.length > 0) {
    e.preventDefault();
    state.quickSelectedIdx = (state.quickSelectedIdx + 1) % matches.length;
    renderRecentLists(els.quickOpenInput.value);
  } else if (e.key === 'ArrowUp' && matches.length > 0) {
    e.preventDefault();
    state.quickSelectedIdx = (state.quickSelectedIdx - 1 + matches.length) % matches.length;
    renderRecentLists(els.quickOpenInput.value);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const raw = els.quickOpenInput.value.trim();
    if (!raw.startsWith('/') && !raw.startsWith('~') && matches.length > 0) {
      openPathInApp(matches[state.quickSelectedIdx] || matches[0], { allowCreate: false });
    } else if (raw) {
      openPathInApp(raw, { allowCreate: false });
    }
  }
});
$('btn-modal-open-go').addEventListener('click', () =>
  openPathInApp(els.quickOpenInput.value, { allowCreate: false })
);
els.btnQuickCreate.addEventListener('click', () => {
  const target = els.btnQuickCreate.dataset.createPath || els.quickOpenInput.value;
  openPathInApp(target, { allowCreate: true });
});

$('btn-empty-open').addEventListener('click', () =>
  openPathInApp(els.emptyPathInput.value, { allowCreate: true })
);
els.emptyPathInput.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') openPathInApp(els.emptyPathInput.value, { allowCreate: true });
});

// Read Search bar (debounced + IME-safe)
els.readSearchInput.addEventListener('input', () => {
  if (readSearchTimer) clearTimeout(readSearchTimer);
  readSearchTimer = setTimeout(() => runReadSearch(els.readSearchInput.value), 120);
});
els.readSearchInput.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    focusReadHit(state.searchIdx + (e.shiftKey ? -1 : 1));
  } else if (e.key === 'Escape') {
    closeReadSearch();
  }
});
$('btn-search-prev').addEventListener('click', () => focusReadHit(state.searchIdx - 1));
$('btn-search-next').addEventListener('click', () => focusReadHit(state.searchIdx + 1));
$('btn-search-close').addEventListener('click', closeReadSearch);

// Mermaid Zoom Modal controls
$('btn-mz-in').addEventListener('click', () => {
  state.mermaidScale = Math.min(3.5, +(state.mermaidScale + 0.25).toFixed(2));
  applyMermaidScale();
});
$('btn-mz-out').addEventListener('click', () => {
  state.mermaidScale = Math.max(0.35, +(state.mermaidScale - 0.25).toFixed(2));
  applyMermaidScale();
});
$('btn-mz-reset').addEventListener('click', () => {
  state.mermaidScale = 1;
  applyMermaidScale();
});

// Modal close buttons & backdrop clicks
document.querySelectorAll('[data-close-modal]').forEach((btn) => {
  btn.addEventListener('click', closeModals);
});
[els.modalOpen, els.modalCloseConfirm, els.modalDiff, els.modalMermaid, els.modalShortcuts].forEach(
  (m) => {
    m.addEventListener('click', (e) => {
      if (e.target === m) closeModals();
    });
  }
);

// Global Keyboard Shortcuts (macOS Chrome / Safari / Arc safe!)
window.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();

  if (mod && key === 's') {
    e.preventDefault();
    saveActiveTab();
    return;
  }

  // Option+1 / Option+2 / Option+3 (uses e.code because macOS Option changes e.key to ¡/™/£)
  if (e.altKey && !mod && !e.shiftKey) {
    if (e.code === 'Digit1') {
      e.preventDefault();
      setMode('read');
      return;
    }
    if (e.code === 'Digit2') {
      e.preventDefault();
      setMode('live');
      return;
    }
    if (e.code === 'Digit3') {
      e.preventDefault();
      setMode('split');
      return;
    }
  }

  // ⌘E: Toggle Read <-> Edit (Obsidian convention, safe in all macOS browsers!)
  if (mod && !e.shiftKey && !e.altKey && key === 'e') {
    e.preventDefault();
    if (state.mode === 'read') setMode(prefs.lastEditMode || 'live');
    else setMode('read');
    return;
  }

  // ⌘P: Quick Open (safe in macOS browsers)
  if (mod && !e.shiftKey && !e.altKey && key === 'p') {
    e.preventDefault();
    openQuickModal();
    return;
  }

  // ⌘\: Toggle TOC
  if (mod && !e.shiftKey && key === '\\') {
    e.preventDefault();
    toggleToc();
    return;
  }

  // ⌘/: Shortcut Cheatsheet
  if (mod && key === '/') {
    e.preventDefault();
    if (els.modalShortcuts.classList.contains('hidden')) {
      closeModals();
      els.modalShortcuts.classList.remove('hidden');
    } else {
      closeModals();
    }
    return;
  }

  // ⌘F: Always routes to Read Search or CM6 Search regardless of focus pane!
  if (mod && !e.shiftKey && !e.altKey && key === 'f') {
    e.preventDefault();
    if (state.mode === 'read') openReadSearch();
    else {
      editorCtrl.view.focus();
      openSearchPanel(editorCtrl.view);
    }
    return;
  }

  // ⌥⇧F: Align table under cursor (works even when macOS Option+Shift transforms e.key)
  if (e.altKey && e.shiftKey && !mod && e.code === 'KeyF' && state.mode !== 'read') {
    e.preventDefault();
    editorCtrl.runCommand('formatTable');
    return;
  }

  if (e.key === 'Escape') {
    if (!els.appearancePopover.classList.contains('hidden')) {
      closeAppearancePopover();
      return;
    }
    if (anyModalOpen()) {
      closeModals();
      return;
    }
    if (!els.readSearch.classList.contains('hidden')) {
      closeReadSearch();
      return;
    }
  }

  // Read-mode single-key navigation (when not typing in an input or modal)
  const inInput = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName);
  if (!mod && !e.altKey && state.mode === 'read' && getActiveTab() && !inInput && !anyModalOpen()) {
    if (key === 'e') {
      e.preventDefault();
      setMode(prefs.lastEditMode || 'live');
    } else if (key === 'j') {
      els.previewPane.scrollBy({ top: 96, behavior: 'smooth' });
    } else if (key === 'k') {
      els.previewPane.scrollBy({ top: -96, behavior: 'smooth' });
    } else if (e.key === '?') {
      e.preventDefault();
      els.modalShortcuts.classList.remove('hidden');
    }
  }
});

// Warn before leaving if any tab has unsaved changes
window.addEventListener('beforeunload', (e) => {
  for (const tab of state.tabs.values()) {
    if (tab.dirty) {
      e.preventDefault();
      e.returnValue = '';
      return;
    }
  }
});

// ============================================================================
// Bootstrap
// ============================================================================
applyPrefs();
setMode('read');
connectWs();
