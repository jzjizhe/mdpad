/**
 * Bidirectional piecewise-linear scroll synchronization between CodeMirror 6
 * and the rendered Markdown preview using cached `[data-line]` anchors.
 */
export function createScrollSync({ getEditorView, getPreviewPane, isEnabled }) {
  let lockSource = null;
  let lockTimer = null;
  let cachedAnchors = null;
  let rafEditor = 0;
  let rafPreview = 0;

  function acquireLock(source) {
    lockSource = source;
    if (lockTimer) clearTimeout(lockTimer);
    lockTimer = setTimeout(() => {
      lockSource = null;
    }, 160);
  }

  function invalidateAnchors() {
    cachedAnchors = null;
  }

  function getAnchors(previewPane) {
    if (cachedAnchors) return cachedAnchors;
    const els = previewPane.querySelectorAll('[data-line]');
    const paneRect = previewPane.getBoundingClientRect();
    const scrollTop = previewPane.scrollTop;
    const anchors = [];
    let lastLine = -1;

    for (const el of els) {
      const line = Number(el.getAttribute('data-line'));
      if (!Number.isFinite(line) || line <= lastLine) continue;
      const top = el.getBoundingClientRect().top - paneRect.top + scrollTop;
      anchors.push({ line, top });
      lastLine = line;
    }
    cachedAnchors = anchors;
    return anchors;
  }

  function getTopVisiblePreviewLine() {
    const preview = getPreviewPane();
    if (!preview) return 0;
    const anchors = getAnchors(preview);
    if (anchors.length === 0) return 0;
    const targetTop = preview.scrollTop + 20;
    let best = anchors[0].line;
    for (const a of anchors) {
      if (a.top <= targetTop) best = a.line;
      else break;
    }
    return best;
  }

  function scrollPreviewToLine(zeroBasedLine) {
    const preview = getPreviewPane();
    if (!preview) return;
    const maxPreviewScroll = preview.scrollHeight - preview.clientHeight;
    if (maxPreviewScroll <= 0) return;
    const anchors = getAnchors(preview);
    if (anchors.length === 0) return;

    let prev = { line: 0, top: 0 };
    let next = { line: anchors[anchors.length - 1].line + 1, top: preview.scrollHeight };
    for (const a of anchors) {
      if (a.line <= zeroBasedLine) prev = a;
      else {
        next = a;
        break;
      }
    }
    const span = Math.max(1, next.line - prev.line);
    const ratio = (zeroBasedLine - prev.line) / span;
    preview.scrollTop = Math.max(0, Math.min(maxPreviewScroll, prev.top + ratio * (next.top - prev.top)));
  }

  function syncPreviewFromEditor() {
    if (!isEnabled() || lockSource === 'preview') return;
    if (rafEditor) return;
    rafEditor = requestAnimationFrame(() => {
      rafEditor = 0;
      if (!isEnabled() || lockSource === 'preview') return;
      const view = getEditorView();
      const preview = getPreviewPane();
      if (!view || !preview) return;

      const scroller = view.scrollDOM;
      const maxEditorScroll = scroller.scrollHeight - scroller.clientHeight;
      const maxPreviewScroll = preview.scrollHeight - preview.clientHeight;
      if (maxEditorScroll <= 0 || maxPreviewScroll <= 0) return;

      acquireLock('editor');

      if (scroller.scrollTop <= 2) {
        preview.scrollTop = 0;
        return;
      }
      if (scroller.scrollTop >= maxEditorScroll - 2) {
        preview.scrollTop = maxPreviewScroll;
        return;
      }

      const block = view.lineBlockAtHeight(scroller.scrollTop + 12);
      const topLine = view.state.doc.lineAt(block.from).number - 1;
      const lineFraction = block.height > 0 ? (scroller.scrollTop + 12 - block.top) / block.height : 0;
      const exactLine = topLine + Math.max(0, Math.min(1, lineFraction));

      const anchors = getAnchors(preview);
      if (anchors.length < 2) {
        preview.scrollTop = (scroller.scrollTop / maxEditorScroll) * maxPreviewScroll;
        return;
      }

      let prev = { line: 0, top: 0 };
      let next = { line: view.state.doc.lines, top: preview.scrollHeight };
      for (const a of anchors) {
        if (a.line <= exactLine) prev = a;
        else {
          next = a;
          break;
        }
      }
      const span = Math.max(1, next.line - prev.line);
      const ratio = (exactLine - prev.line) / span;
      preview.scrollTop = Math.max(0, Math.min(maxPreviewScroll, prev.top + ratio * (next.top - prev.top)));
    });
  }

  function syncEditorFromPreview() {
    if (!isEnabled() || lockSource === 'editor') return;
    if (rafPreview) return;
    rafPreview = requestAnimationFrame(() => {
      rafPreview = 0;
      if (!isEnabled() || lockSource === 'editor') return;
      const view = getEditorView();
      const preview = getPreviewPane();
      if (!view || !preview) return;

      const scroller = view.scrollDOM;
      const maxEditorScroll = scroller.scrollHeight - scroller.clientHeight;
      const maxPreviewScroll = preview.scrollHeight - preview.clientHeight;
      if (maxEditorScroll <= 0 || maxPreviewScroll <= 0) return;

      acquireLock('preview');

      if (preview.scrollTop <= 2) {
        scroller.scrollTop = 0;
        return;
      }
      if (preview.scrollTop >= maxPreviewScroll - 2) {
        scroller.scrollTop = maxEditorScroll;
        return;
      }

      const anchors = getAnchors(preview);
      if (anchors.length < 2) {
        scroller.scrollTop = (preview.scrollTop / maxPreviewScroll) * maxEditorScroll;
        return;
      }

      const targetTop = preview.scrollTop + 12;
      let prev = { line: 0, top: 0 };
      let next = { line: view.state.doc.lines - 1, top: preview.scrollHeight };
      for (const a of anchors) {
        if (a.top <= targetTop) prev = a;
        else {
          next = a;
          break;
        }
      }

      const topSpan = Math.max(1, next.top - prev.top);
      const ratio = (targetTop - prev.top) / topSpan;
      const targetLine = Math.max(
        1,
        Math.min(view.state.doc.lines, Math.round(prev.line + ratio * (next.line - prev.line)) + 1)
      );
      const lineObj = view.state.doc.line(targetLine);
      const block = view.lineBlockAt(lineObj.from);
      scroller.scrollTop = Math.max(0, Math.min(maxEditorScroll, block.top));
    });
  }

  return {
    invalidateAnchors,
    getTopVisiblePreviewLine,
    scrollPreviewToLine,
    syncPreviewFromEditor,
    syncEditorFromPreview,
  };
}
