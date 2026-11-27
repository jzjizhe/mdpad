import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { HighlightStyle, syntaxHighlighting, bracketMatching } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { tags } from '@lezer/highlight';
import {
  livePreviewExtension,
  lpLinkHandlerFacet,
  lpTabIdFacet,
  lpThemeFacet,
} from './live-preview.js';
import { TASK_CHECKBOX_LINE_RE } from './markdown.js';

const mdHighlightStyle = HighlightStyle.define([
  { tag: tags.heading1, fontWeight: '700', color: 'var(--heading-fg, var(--fg))' },
  { tag: tags.heading2, fontWeight: '650', color: 'var(--heading-fg, var(--fg))' },
  { tag: tags.heading3, fontWeight: '650', color: 'var(--heading-fg, var(--fg))' },
  { tag: tags.heading, fontWeight: '600', color: 'var(--heading-fg, var(--fg))' },
  { tag: tags.strong, fontWeight: '680', color: 'var(--strong-fg, inherit)' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through', color: 'var(--fg-muted)' },
  { tag: tags.link, color: 'var(--accent)' },
  { tag: tags.url, color: 'var(--fg-subtle)' },
  { tag: tags.monospace, fontFamily: 'var(--font-mono)', color: 'var(--code-inline-fg)' },
  { tag: tags.processingInstruction, color: 'var(--fg-subtle)' },
  { tag: tags.quote, color: 'var(--quote-fg)' },
  { tag: tags.keyword, color: 'var(--hl-kw)' },
  { tag: tags.string, color: 'var(--hl-str)' },
  { tag: tags.number, color: 'var(--hl-num)' },
  { tag: tags.comment, color: 'var(--hl-com)', fontStyle: 'italic' },
  { tag: tags.function(tags.variableName), color: 'var(--hl-fn)' },
  { tag: tags.typeName, color: 'var(--hl-type)' },
  { tag: tags.attributeName, color: 'var(--hl-attr)' },
]);

// ============================================================================
// Markdown Editing Commands (100% CRLF-safe via state.lineBreak & state.sliceDoc)
// ============================================================================
export function toggleWrap(view, prefix, suffix = prefix) {
  const { state } = view;
  const changes = state.changeByRange((range) => {
    const selected = state.sliceDoc(range.from, range.to);
    const before = state.sliceDoc(Math.max(0, range.from - prefix.length), range.from);
    const after = state.sliceDoc(range.to, Math.min(state.doc.length, range.to + suffix.length));

    if (before === prefix && after === suffix) {
      return {
        changes: [
          { from: range.from - prefix.length, to: range.from, insert: '' },
          { from: range.to, to: range.to + suffix.length, insert: '' },
        ],
        range: EditorSelection.range(range.from - prefix.length, range.to - prefix.length),
      };
    }

    if (
      selected.length >= prefix.length + suffix.length &&
      selected.startsWith(prefix) &&
      selected.endsWith(suffix)
    ) {
      const inner = selected.slice(prefix.length, selected.length - suffix.length);
      const innerCmLen = state.toText(inner).length;
      return {
        changes: { from: range.from, to: range.to, insert: inner },
        range: EditorSelection.range(range.from, range.from + innerCmLen),
      };
    }

    const inserted = `${prefix}${selected}${suffix}`;
    const cmInsertedLen = state.toText(inserted).length;
    return {
      changes: { from: range.from, to: range.to, insert: inserted },
      range: EditorSelection.range(range.from + prefix.length, range.from + cmInsertedLen - suffix.length),
    };
  });

  view.dispatch(changes);
  view.focus();
  return true;
}

export function insertLink(view) {
  const { state } = view;
  const sel = state.selection.main;
  const text = state.sliceDoc(sel.from, sel.to);
  const placeholder = 'link text';
  if (/^https?:\/\//i.test(text.trim())) {
    const insert = `[${placeholder}](${text.trim()})`;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: EditorSelection.range(sel.from + 1, sel.from + 1 + placeholder.length),
    });
  } else {
    const label = text || placeholder;
    const insert = `[${label}](https://)`;
    const labelCmLen = state.toText(label).length;
    const urlStart = sel.from + labelCmLen + 3;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: EditorSelection.range(urlStart, urlStart + 8),
    });
  }
  view.focus();
  return true;
}

export function toggleCheckboxCommand(view) {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const text = line.text;

  const taskMatch = text.match(TASK_CHECKBOX_LINE_RE);
  if (taskMatch) {
    const pos = line.from + taskMatch[1].length;
    const next = taskMatch[2] === ' ' ? 'x' : ' ';
    view.dispatch({ changes: { from: pos, to: pos + 1, insert: next } });
    return true;
  }

  const listMatch = text.match(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)/);
  if (listMatch) {
    const pos = line.from + listMatch[1].length;
    view.dispatch({ changes: { from: pos, to: pos, insert: '[ ] ' } });
    return true;
  }

  const indent = text.match(/^\s*/)[0].length;
  view.dispatch({ changes: { from: line.from + indent, to: line.from + indent, insert: '- [ ] ' } });
  return true;
}

// Check if lineNumber (1-based) sits inside a fenced code block
function isLineInsideFence(doc, targetLine) {
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 1; i < targetLine; i++) {
    const raw = doc.line(i).text;
    const trimmed = raw.trim();
    if (fenceChar) {
      if (
        trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
        trimmed.replace(new RegExp(`^\\${fenceChar}+`), '').trim() === ''
      ) {
        fenceChar = '';
        fenceLen = 0;
      }
    } else {
      const fm = raw.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
      if (fm && (fm[1][0] === '~' || !fm[2].includes('`'))) {
        fenceChar = fm[1][0];
        fenceLen = fm[1].length;
      }
    }
  }
  return Boolean(fenceChar);
}

// ============================================================================
// Smart Enter for Lists, Task Lists, Blockquotes & Pipe Tables (CRLF-safe!)
// ============================================================================
export function smartMarkdownEnter(view) {
  const { state } = view;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  if (pos < line.from || isLineInsideFence(state.doc, line.number)) return false;

  const br = state.lineBreak; // '\r\n' for CRLF docs, '\n' for LF docs!
  const beforeCursor = line.text.slice(0, pos - line.from);
  const afterCursor = line.text.slice(pos - line.from);

  // 1. Task list item: - [ ] foo / 1. [x] foo
  let m = beforeCursor.match(/^(\s*(?:>\s*)*)([-*+]|\d+[.)])(\s+\[[ xX]\]\s+)(.*)$/);
  if (m) {
    const [, indent, marker, , content] = m;
    if (content.trim() === '' && afterCursor.trim() === '') {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: '' },
        selection: { anchor: line.from },
      });
      return true;
    }
    const nextMarker = /^\d+/.test(marker)
      ? `${parseInt(marker, 10) + 1}${marker.slice(-1)}`
      : marker;
    const prefix = `${br}${indent}${nextMarker} [ ] `;
    const insertLen = state.toText(prefix).length;
    view.dispatch({
      changes: { from: pos, to: pos, insert: prefix },
      selection: { anchor: pos + insertLen },
      scrollIntoView: true,
    });
    return true;
  }

  // 2. Unordered or ordered list item
  m = beforeCursor.match(/^(\s*(?:>\s*)*)([-*+]|\d+[.)])(\s+)(.*)$/);
  if (m) {
    const [, indent, marker, space, content] = m;
    if (content.trim() === '' && afterCursor.trim() === '') {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: '' },
        selection: { anchor: line.from },
      });
      return true;
    }
    const nextMarker = /^\d+/.test(marker)
      ? `${parseInt(marker, 10) + 1}${marker.slice(-1)}`
      : marker;
    const prefix = `${br}${indent}${nextMarker}${space}`;
    const insertLen = state.toText(prefix).length;
    view.dispatch({
      changes: { from: pos, to: pos, insert: prefix },
      selection: { anchor: pos + insertLen },
      scrollIntoView: true,
    });
    return true;
  }

  // 3. Blockquote continuation (`> text`)
  m = beforeCursor.match(/^(\s*(?:>\s*)+)(.*)$/);
  if (m) {
    const [, qPrefix, content] = m;
    if (content.trim() === '' && afterCursor.trim() === '') {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: '' },
        selection: { anchor: line.from },
      });
      return true;
    }
    const normPrefix = qPrefix.endsWith(' ') ? qPrefix : `${qPrefix} `;
    const prefix = `${br}${normPrefix}`;
    const insertLen = state.toText(prefix).length;
    view.dispatch({
      changes: { from: pos, to: pos, insert: prefix },
      selection: { anchor: pos + insertLen },
      scrollIntoView: true,
    });
    return true;
  }

  // 4. Pipe table row: Enter at end of row appends a clean matching empty row
  if (
    afterCursor.trim() === '' &&
    /^\s*(?:>\s*)*\|.*\|\s*$/.test(line.text) &&
    !isTableSeparatorLine(line.text)
  ) {
    const { prefix: rowPfx, cells } = parseTableRow(line.text);
    if (cells.length >= 2) {
      const newRow = `${rowPfx}| ${cells.map(() => ' ').join(' | ')} |`;
      const insertText = `${br}${newRow}`;
      const cursorPos = pos + 1 + rowPfx.length + 2; // inside first cell
      view.dispatch({
        changes: { from: pos, to: pos, insert: insertText },
        selection: { anchor: cursorPos },
        scrollIntoView: true,
      });
      return true;
    }
  }

  return false;
}

// ============================================================================
// CJK-aware, Idempotent, Surgical Table Formatter & Cell Tab Navigation
// ============================================================================
function displayWidth(str) {
  let w = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3ffff)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function parseTableRow(line) {
  // Preserve leading indentation and optional blockquote `> ` prefix
  const pfxMatch = line.match(/^(\s*(?:>\s*)*)(.*)$/);
  const prefix = pfxMatch ? pfxMatch[1] : '';
  let body = (pfxMatch ? pfxMatch[2] : line).trim();
  const hasLeadingPipe = body.startsWith('|');
  const hasTrailingPipe = body.endsWith('|') && !body.endsWith('\\|');
  if (hasLeadingPipe) body = body.slice(1);
  if (hasTrailingPipe) body = body.slice(0, -1);

  // Split on unescaped pipes OUTSIDE inline code spans (`a | b`)
  const cells = [];
  let cur = '';
  let inCodeTicks = 0;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\\' && body[i + 1] === '|' && inCodeTicks === 0) {
      cur += '\\|';
      i++;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (body[i + ticks] === '`') ticks++;
      if (inCodeTicks === 0) inCodeTicks = ticks;
      else if (inCodeTicks === ticks) inCodeTicks = 0;
      cur += '`'.repeat(ticks);
      i += ticks - 1;
      continue;
    }
    if (ch === '|' && inCodeTicks === 0) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return { prefix, cells, hasLeadingPipe, hasTrailingPipe };
}

function isTableSeparatorLine(line) {
  if (!line.includes('|')) return false;
  const { cells } = parseTableRow(line);
  return cells.length >= 1 && cells.every((c) => /^:?-{1,}:?$/.test(c));
}

function isCandidateTableRow(line, expectedPrefix, expectedCols) {
  if (!line.includes('|')) return false;
  const { prefix, cells, hasLeadingPipe } = parseTableRow(line);
  if (prefix !== expectedPrefix) return false;
  if (hasLeadingPipe) return true;
  // Without a leading pipe, require matching column count so adjacent prose `A | B` isn't absorbed!
  return expectedCols > 0 && cells.length === expectedCols;
}

export function formatTableUnderCursor(view) {
  const { state } = view;
  const doc = state.doc;
  const curLineNum = doc.lineAt(state.selection.main.head).number;

  if (isLineInsideFence(doc, curLineNum)) return false;
  if (!doc.line(curLineNum).text.includes('|')) return false;

  // Locate the table separator row near cursor (either curLineNum, curLineNum+1, or scanning up)
  let sepLine = -1;
  if (isTableSeparatorLine(doc.line(curLineNum).text)) {
    sepLine = curLineNum;
  } else if (curLineNum + 1 <= doc.lines && isTableSeparatorLine(doc.line(curLineNum + 1).text)) {
    sepLine = curLineNum + 1;
  } else {
    let scan = curLineNum - 1;
    while (scan >= 2 && doc.line(scan).text.includes('|')) {
      if (isTableSeparatorLine(doc.line(scan).text)) {
        sepLine = scan;
        break;
      }
      scan--;
    }
  }
  if (sepLine < 2) return false;

  const sepParsed = parseTableRow(doc.line(sepLine).text);
  const tablePrefix = sepParsed.prefix;
  const headerLine = sepLine - 1;
  const headerParsed = parseTableRow(doc.line(headerLine).text);
  if (headerParsed.prefix !== tablePrefix) return false;

  const baseColCount = Math.max(headerParsed.cells.length, sepParsed.cells.length);
  if (baseColCount < 1) return false;

  let end = sepLine;
  while (
    end + 1 <= doc.lines &&
    isCandidateTableRow(doc.line(end + 1).text, tablePrefix, baseColCount)
  ) {
    end++;
  }
  if (curLineNum < headerLine || curLineNum > end) return false;

  const parsedRows = [];
  for (let i = headerLine; i <= end; i++) {
    parsedRows.push(parseTableRow(doc.line(i).text).cells);
  }
  // Preserve surplus cells in wider body rows — NEVER truncate user data!
  const colCount = Math.max(baseColCount, ...parsedRows.map((r) => r.length));

  const alignments = Array.from({ length: colCount }, (_, c) => {
    const s = sepParsed.cells[c] || '---';
    const left = s.startsWith(':');
    const right = s.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return 'none';
  });

  // Guarantee minimum width so aligned separators ALWAYS keep >= 3 dashes (100% idempotent!)
  const widths = alignments.map((a) => (a === 'center' ? 5 : a === 'none' ? 3 : 4));
  for (let r = 0; r < parsedRows.length; r++) {
    if (r === 1) continue;
    for (let c = 0; c < colCount; c++) {
      const cell = parsedRows[r][c] || '';
      widths[c] = Math.max(widths[c], displayWidth(cell));
    }
  }

  const formattedLines = parsedRows.map((row, r) => {
    const out = [];
    for (let c = 0; c < colCount; c++) {
      const w = widths[c];
      if (r === 1) {
        const align = alignments[c];
        if (align === 'center') out.push(`:${'-'.repeat(Math.max(3, w - 2))}:`);
        else if (align === 'right') out.push(`${'-'.repeat(Math.max(3, w - 1))}:`);
        else if (align === 'left') out.push(`:${'-'.repeat(Math.max(3, w - 1))}`);
        else out.push('-'.repeat(Math.max(3, w)));
      } else {
        const cell = row[c] || '';
        const pad = Math.max(0, w - displayWidth(cell));
        out.push(cell + ' '.repeat(pad));
      }
    }
    return `${tablePrefix}| ${out.join(' | ')} |`;
  });

  const from = doc.line(headerLine).from;
  const to = doc.line(end).to;
  const replacement = formattedLines.join(state.lineBreak);
  if (state.sliceDoc(from, to) === replacement) return true;

  // Preserve cursor on the same logical row after formatting
  const relRow = curLineNum - headerLine;
  view.dispatch({
    changes: { from, to, insert: replacement },
  });
  const nextLineObj = view.state.doc.line(Math.min(view.state.doc.lines, headerLine + relRow));
  view.dispatch({
    selection: { anchor: Math.min(nextLineObj.to, nextLineObj.from + tablePrefix.length + 2) },
  });
  return true;
}

function findPipePositions(line) {
  const pipes = [];
  let inTicks = 0;
  for (let i = 0; i < line.text.length; i++) {
    const ch = line.text[i];
    if (ch === '`') {
      let t = 1;
      while (line.text[i + t] === '`') t++;
      if (inTicks === 0) inTicks = t;
      else if (inTicks === t) inTicks = 0;
      i += t - 1;
    } else if (ch === '|' && line.text[i - 1] !== '\\' && inTicks === 0) {
      pipes.push(line.from + i);
    }
  }
  return pipes;
}

function jumpTableCell(view, dir) {
  const { state } = view;
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  if (!/^\s*(?:>\s*)*\|/.test(line.text)) return false;

  const pipes = findPipePositions(line);
  if (pipes.length < 2) return false;

  if (dir > 0) {
    const nextPipe = pipes.find((p) => p > head);
    if (nextPipe !== undefined && nextPipe < pipes[pipes.length - 1]) {
      view.dispatch({ selection: { anchor: Math.min(line.to, nextPipe + 2) } });
      return true;
    }
    // Move to next non-separator table row
    let nextNum = line.number + 1;
    while (nextNum <= state.doc.lines && isTableSeparatorLine(state.doc.line(nextNum).text)) {
      nextNum++;
    }
    if (nextNum <= state.doc.lines) {
      const nextLine = state.doc.line(nextNum);
      const nextPipes = findPipePositions(nextLine);
      if (nextPipes.length >= 2) {
        view.dispatch({ selection: { anchor: Math.min(nextLine.to, nextPipes[0] + 2) } });
        return true;
      }
    }
  } else {
    const prevPipes = pipes.filter((p) => p < head - 1);
    if (prevPipes.length >= 2) {
      view.dispatch({ selection: { anchor: prevPipes[prevPipes.length - 2] + 2 } });
      return true;
    }
    // Wrap backward to last cell of previous non-separator table row
    let prevNum = line.number - 1;
    while (prevNum >= 1 && isTableSeparatorLine(state.doc.line(prevNum).text)) {
      prevNum--;
    }
    if (prevNum >= 1) {
      const prevLine = state.doc.line(prevNum);
      const prevPipes = findPipePositions(prevLine);
      if (prevPipes.length >= 2) {
        const lastCellStart = prevPipes[prevPipes.length - 2] + 2;
        view.dispatch({ selection: { anchor: Math.min(prevLine.to, lastCellStart) } });
        return true;
      }
    }
  }
  return false;
}

// ============================================================================
// Editor Controller (one shared EditorView, per-tab EditorState + Compartments)
// ============================================================================
export function createEditorController(hostEl, callbacks) {
  const eolComp = new Compartment();
  const liveComp = new Compartment();
  const gutterComp = new Compartment();
  const tabIdComp = new Compartment();
  const themeComp = new Compartment();

  let currentLiveEnabled = false;
  let currentTheme = 'light';
  let currentTabId = '';

  const mdKeymap = keymap.of([
    { key: 'Mod-b', run: (v) => toggleWrap(v, '**') },
    { key: 'Mod-i', run: (v) => toggleWrap(v, '*') },
    { key: 'Mod-Shift-e', run: (v) => toggleWrap(v, '`') },
    { key: "Mod-'", run: (v) => toggleWrap(v, '`') },
    { key: 'Mod-k', run: (v) => insertLink(v) },
    { key: 'Mod-Enter', run: (v) => toggleCheckboxCommand(v) },
    { key: 'Alt-Shift-f', run: (v) => formatTableUnderCursor(v) },
    { key: 'Enter', run: (v) => smartMarkdownEnter(v) },
    {
      key: 'Tab',
      run: (v) => {
        if (jumpTableCell(v, 1)) return true;
        return indentMore(v);
      },
    },
    {
      key: 'Shift-Tab',
      run: (v) => {
        if (jumpTableCell(v, -1)) return true;
        return indentLess(v);
      },
    },
  ]);

  const pasteHandler = EditorView.domEventHandlers({
    paste(event, view) {
      const items = event.clipboardData?.items;
      if (items && callbacks.onPasteImage) {
        for (const item of Array.from(items)) {
          if (item.type && item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (!file) continue;
            event.preventDefault();
            const originTabId = currentTabId;
            const originPos = view.state.selection.main.head;
            const reader = new FileReader();
            reader.onload = async () => {
              const dataUrl = String(reader.result || '');
              const base64 = dataUrl.split(',')[1];
              if (!base64) return;
              const relPath = await callbacks.onPasteImage({
                tabId: originTabId,
                base64,
                mimeType: item.type,
              });
              if (!relPath) return;
              const mdImg = `![](${relPath})`;
              if (currentTabId === originTabId) {
                const safePos = Math.min(originPos, view.state.doc.length);
                view.dispatch({
                  changes: { from: safePos, to: safePos, insert: mdImg },
                  selection: { anchor: safePos + mdImg.length },
                });
              } else {
                callbacks.onDeferredInsert?.(originTabId, originPos, mdImg);
              }
            };
            reader.readAsDataURL(file);
            return true;
          }
        }
      }

      // Normalize multiline plain-text clipboard line breaks inside pure CRLF or pure LF documents
      // so pasting mismatched EOLs never embeds literal `\n` in CRLF or literal `\r` in LF lines!
      const pureSep = view.state.facet(EditorState.lineSeparator);
      if (pureSep === '\r\n' || pureSep === '\n') {
        const plain = event.clipboardData?.getData('text/plain');
        const needsNorm =
          plain && (pureSep === '\r\n' ? /[\r\n]/.test(plain) : plain.includes('\r'));
        if (needsNorm) {
          event.preventDefault();
          const normalized = plain.replace(/\r\n|\r|\n/g, pureSep);
          view.dispatch(
            view.state.replaceSelection(normalized),
            { scrollIntoView: true, userEvent: 'input.paste' }
          );
          return true;
        }
      }
      return false;
    },
    drop(event, view) {
      const files = event.dataTransfer?.files;
      if (files && files.length > 0) {
        // Intercept file drops ourselves so async FileReader never inserts into a switched tab,
        // all dropped files are processed in order, and text drops normalize EOLs to the active doc!
        event.preventDefault();
        const originTabId = currentTabId;
        let insertPos =
          view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
        const droppedFiles = Array.from(files);

        const readAsDataUrl = (f) =>
          new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => resolve('');
            reader.readAsDataURL(f);
          });
        const readAsText = (f) =>
          new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => resolve('');
            reader.readAsText(f);
          });

        (async () => {
          let insertedCount = 0;
          for (const file of droppedFiles) {
            if (!file) continue;

            if (file.type?.startsWith('image/') && callbacks.onPasteImage) {
              const dataUrl = await readAsDataUrl(file);
              const base64 = dataUrl.split(',')[1];
              if (!base64) continue;
              const relPath = await callbacks.onPasteImage({
                tabId: originTabId,
                base64,
                mimeType: file.type,
              });
              if (!relPath) continue;
              if (currentTabId === originTabId) {
                const sep = view.state.facet(EditorState.lineSeparator) || '\n';
                const mdImg = `${insertedCount > 0 ? sep : ''}![](${relPath})`;
                const safePos = Math.min(insertPos, view.state.doc.length);
                const insertLen = view.state.toText(mdImg).length;
                view.dispatch({
                  changes: { from: safePos, to: safePos, insert: mdImg },
                  selection: { anchor: safePos + insertLen },
                  scrollIntoView: true,
                  userEvent: 'input.drop',
                });
                insertPos = safePos + insertLen;
              } else {
                const mdImg = `${insertedCount > 0 ? '\n' : ''}![](${relPath})`;
                const nextPos = callbacks.onDeferredInsert?.(originTabId, insertPos, mdImg);
                insertPos = typeof nextPos === 'number' ? nextPos : insertPos + mdImg.length;
              }
              insertedCount++;
              continue;
            }

            if (file.size > 5 * 1024 * 1024) {
              callbacks.onNotify?.(`Skipped ${file.name || 'file'}: exceeds 5 MB limit`);
              continue;
            }
            const raw = await readAsText(file);
            // Abort text insertion if the user switched tabs while the file was being read!
            if (currentTabId !== originTabId) return;
            if (!raw) continue;
            if (raw.includes('\u0000')) {
              callbacks.onNotify?.(`Skipped binary file: ${file.name || 'file'}`);
              continue;
            }
            const sep = view.state.facet(EditorState.lineSeparator);
            const normalized = sep ? raw.replace(/\r\n|\r|\n/g, sep) : raw;
            const joiner = insertedCount > 0 ? sep || '\n' : '';
            const payload = joiner + normalized;
            const safePos = Math.min(insertPos, view.state.doc.length);
            const insertLen = view.state.toText(payload).length;
            view.dispatch({
              changes: { from: safePos, to: safePos, insert: payload },
              selection: { anchor: safePos + insertLen },
              scrollIntoView: true,
              userEvent: 'input.drop',
            });
            insertPos = safePos + insertLen;
            insertedCount++;
          }
          if (insertedCount > 0 && currentTabId === originTabId) {
            view.focus();
          }
        })();
        return true;
      }

      // Normalize external multiline plain-text drag-and-drop with mismatched EOLs in pure CRLF/LF docs
      // (matching EOL drops — including internal drags within the same doc — pass through to native CM6 move!)
      const pureSep = view.state.facet(EditorState.lineSeparator);
      if (pureSep !== '\r\n' && pureSep !== '\n') return false;
      const plain = event.dataTransfer?.getData('text/plain');
      if (!plain) return false;
      const mismatched =
        pureSep === '\r\n' ? /[\r\n]/.test(plain.replace(/\r\n/g, '')) : plain.includes('\r');
      if (!mismatched) return false;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return false;
      event.preventDefault();
      const normalized = plain.replace(/\r\n|\r|\n/g, pureSep);
      const insertLen = view.state.toText(normalized).length;
      view.dispatch({
        changes: { from: pos, to: pos, insert: normalized },
        selection: { anchor: pos + insertLen },
        scrollIntoView: true,
        userEvent: 'input.drop',
      });
      view.focus();
      return true;
    },
  });

  const updateListener = EditorView.updateListener.of((update) => {
    if (update.docChanged) {
      callbacks.onDocChange?.(update.state.sliceDoc());
    }
    if (update.selectionSet || update.docChanged) {
      const head = update.state.selection.main.head;
      const line = update.state.doc.lineAt(head);
      callbacks.onCursorChange?.({
        line: line.number,
        col: head - line.from + 1,
        lines: update.state.doc.lines,
      });
    }
  });

  function eolExt(eol, mixedEol = false) {
    // For mixed-EOL files, leave CM6 default splitter active so BOTH \r\n and \n split into logical lines;
    // the server's `reconcileMixedEol` preserves original per-line endings on save!
    if (mixedEol) return [];
    return EditorState.lineSeparator.of(eol || '\n');
  }

  function buildExtensions({ eol = '\n', mixedEol = false, tabId = '', live = false, theme = 'light' }) {
    return [
      eolComp.of(eolExt(eol, mixedEol)),
      EditorState.tabSize.of(2),
      history(),
      drawSelection(),
      bracketMatching(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      EditorView.lineWrapping,
      markdown({ base: markdownLanguage, codeLanguages: languages }),
      syntaxHighlighting(mdHighlightStyle),
      mdKeymap,
      keymap.of([...searchKeymap, ...defaultKeymap, ...historyKeymap]),
      pasteHandler,
      updateListener,
      lpLinkHandlerFacet.of((href) => callbacks.onLinkClick?.(href)),
      tabIdComp.of(lpTabIdFacet.of(tabId)),
      themeComp.of(lpThemeFacet.of(theme)),
      gutterComp.of(live ? [] : [lineNumbers(), highlightActiveLineGutter()]),
      liveComp.of(live ? livePreviewExtension() : []),
    ];
  }

  const view = new EditorView({
    state: EditorState.create({
      doc: '',
      extensions: buildExtensions({ eol: '\n', mixedEol: false, tabId: '', live: false, theme: 'light' }),
    }),
    parent: hostEl,
  });

  function createTabState({ content, eol, mixedEol = false, tabId }) {
    return EditorState.create({
      doc: content,
      extensions: buildExtensions({
        eol: eol || '\n',
        mixedEol: Boolean(mixedEol),
        tabId,
        live: currentLiveEnabled,
        theme: currentTheme,
      }),
    });
  }

  function setActiveState(editorState, tabId, eol, mixedEol = false) {
    currentTabId = tabId;
    view.setState(editorState);
    const effects = [
      tabIdComp.reconfigure(lpTabIdFacet.of(tabId)),
      themeComp.reconfigure(lpThemeFacet.of(currentTheme)),
      gutterComp.reconfigure(currentLiveEnabled ? [] : [lineNumbers(), highlightActiveLineGutter()]),
      liveComp.reconfigure(currentLiveEnabled ? livePreviewExtension() : []),
    ];
    if (eol || mixedEol) {
      effects.push(eolComp.reconfigure(eolExt(eol, mixedEol)));
    }
    view.dispatch({ effects });
  }

  function setLivePreview(enabled) {
    currentLiveEnabled = enabled;
    view.dispatch({
      effects: [
        gutterComp.reconfigure(enabled ? [] : [lineNumbers(), highlightActiveLineGutter()]),
        liveComp.reconfigure(enabled ? livePreviewExtension() : []),
      ],
    });
  }

  function setTheme(theme) {
    currentTheme = theme;
    view.dispatch({
      effects: themeComp.reconfigure(lpThemeFacet.of(theme)),
    });
  }

  /**
   * Replace document from an external disk update WITHOUT polluting undo history,
   * preserving cursor by logical line number and restoring exact EOL separator.
   */
  function reloadExternalState({ content, eol, mixedEol = false, tabId }) {
    const prevScroll = view.scrollDOM.scrollTop;
    const prevHead = view.state.selection.main.head;
    const prevLineNum = view.state.doc.lineAt(prevHead).number;
    const prevCol = prevHead - view.state.doc.line(prevLineNum).from;

    const freshState = createTabState({ content, eol: eol || '\n', mixedEol: Boolean(mixedEol), tabId });
    const clampedLine = Math.max(1, Math.min(freshState.doc.lines, prevLineNum));
    const lineObj = freshState.doc.line(clampedLine);
    const newAnchor = Math.min(lineObj.to, lineObj.from + prevCol);
    const positioned = freshState.update({ selection: { anchor: newAnchor } }).state;

    currentTabId = tabId;
    view.setState(positioned);
    requestAnimationFrame(() => {
      view.scrollDOM.scrollTop = prevScroll;
    });
    return positioned;
  }

  function getTopVisibleLine() {
    const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop + 12);
    return view.state.doc.lineAt(block.from).number - 1;
  }

  function scrollToLine(zeroBasedLine, { moveCursor = false, position = 'start' } = {}) {
    const target = Math.max(1, Math.min(view.state.doc.lines, zeroBasedLine + 1));
    const lineObj = view.state.doc.line(target);
    const spec = {
      effects: EditorView.scrollIntoView(lineObj.from, { y: position }),
    };
    if (moveCursor) {
      spec.selection = { anchor: lineObj.from };
    }
    view.dispatch(spec);
    if (moveCursor) view.focus();
  }

  function jumpToLine(zeroBasedLine) {
    scrollToLine(zeroBasedLine, { moveCursor: true, position: 'center' });
  }

  function runCommand(name) {
    if (name === 'bold') return toggleWrap(view, '**');
    if (name === 'italic') return toggleWrap(view, '*');
    if (name === 'code') return toggleWrap(view, '`');
    if (name === 'link') return insertLink(view);
    if (name === 'checkbox') return toggleCheckboxCommand(view);
    if (name === 'formatTable') return formatTableUnderCursor(view);
    return false;
  }

  function reconfigureEol(eol, mixedEol = false) {
    view.dispatch({
      effects: eolComp.reconfigure(eolExt(eol, mixedEol)),
    });
  }

  function reconfigureStateEol(editorState, eol, mixedEol = false) {
    return editorState.update({
      effects: eolComp.reconfigure(eolExt(eol, mixedEol)),
    }).state;
  }

  function insertIntoState(editorState, pos, rawText) {
    const sep = editorState.facet(EditorState.lineSeparator);
    const normalized = sep ? rawText.replace(/\r\n|\r|\n/g, sep) : rawText;
    const safePos = Math.min(pos, editorState.doc.length);
    const insertLen = editorState.toText(normalized).length;
    const nextState = editorState.update({
      changes: { from: safePos, to: safePos, insert: normalized },
    }).state;
    return { state: nextState, nextPos: safePos + insertLen };
  }

  return {
    view,
    createTabState,
    setActiveState,
    setLivePreview,
    setTheme,
    reconfigureEol,
    reconfigureStateEol,
    insertIntoState,
    reloadExternalState,
    getTopVisibleLine,
    scrollToLine,
    jumpToLine,
    runCommand,
    getCurrentTabId: () => currentTabId,
  };
}
