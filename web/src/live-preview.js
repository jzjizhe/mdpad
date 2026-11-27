import { Facet, StateField } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import {
  assetUrl,
  cloneSvgWithUniqueIds,
  escapeHtml,
  getCachedMermaidSvg,
  renderKatexString,
  renderMermaidSvg,
  renderTableHtml,
} from './markdown.js';

export const lpTabIdFacet = Facet.define({
  combine: (vals) => vals[vals.length - 1] || '',
});

export const lpThemeFacet = Facet.define({
  combine: (vals) => vals[vals.length - 1] || 'light',
});

export const lpLinkHandlerFacet = Facet.define({
  combine: (vals) => vals[vals.length - 1] || null,
});

function selectionTouchesRange(selection, from, to) {
  for (const r of selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

function selectionTouchesLines(doc, selection, startLine, endLine) {
  const from = doc.line(startLine).from;
  const to = doc.line(endLine).to;
  return selectionTouchesRange(selection, from, to);
}

function focusWidgetStart(view, dom) {
  try {
    const pos = view.posAtDOM(dom);
    view.dispatch({ selection: { anchor: pos } });
    view.focus();
  } catch {
    // detached widget
  }
}

// ============================================================================
// Block Widgets (StateField only; eq() excludes offsets so widgets NEVER flicker!)
// ============================================================================
class BlockMathWidget extends WidgetType {
  constructor(tex) {
    super();
    this.tex = tex;
  }
  eq(other) {
    return other.tex === this.tex;
  }
  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-widget-block md-math-block';
    wrap.innerHTML = renderKatexString(this.tex, true);
    wrap.title = 'Click to edit math source';
    wrap.addEventListener('mousedown', (e) => {
      e.preventDefault();
      focusWidgetStart(view, wrap);
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

class MermaidBlockWidget extends WidgetType {
  constructor(code, theme) {
    super();
    this.code = code;
    this.theme = theme;
  }
  eq(other) {
    return other.code === this.code && other.theme === this.theme;
  }
  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-widget-block mermaid-block';
    wrap.title = 'Click to edit Mermaid source';
    const cached = getCachedMermaidSvg(this.code, this.theme);
    if (cached) {
      wrap.innerHTML = cloneSvgWithUniqueIds(cached);
    } else {
      wrap.innerHTML = '<div style="color:var(--fg-subtle);font-size:12px;">Rendering Mermaid diagram...</div>';
      renderMermaidSvg(this.code, this.theme)
        .then((svg) => {
          if (wrap.isConnected) wrap.innerHTML = cloneSvgWithUniqueIds(svg);
        })
        .catch((err) => {
          if (wrap.isConnected) {
            wrap.innerHTML = `<div class="mermaid-error">Mermaid syntax error: ${escapeHtml(err?.message || String(err))}</div>`;
          }
        });
    }
    wrap.addEventListener('mousedown', (e) => {
      e.preventDefault();
      focusWidgetStart(view, wrap);
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

class TableBlockWidget extends WidgetType {
  constructor(rawTable, tabId) {
    super();
    this.rawTable = rawTable;
    this.tabId = tabId;
  }
  eq(other) {
    return other.rawTable === this.rawTable && other.tabId === this.tabId;
  }
  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-widget-block cm-lp-table-widget';
    wrap.title = 'Click any row to edit source (⌥⇧F to align table, Tab to jump cells)';
    wrap.innerHTML = renderTableHtml(this.rawTable, this.tabId);
    wrap.addEventListener('click', (e) => {
      const linkEl = e.target.closest?.('a[data-lp-href]');
      if (!linkEl) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.metaKey || e.ctrlKey) {
        const href = linkEl.getAttribute('data-lp-href');
        const handler = view.state.facet(lpLinkHandlerFacet);
        if (href && handler) handler(href);
      }
    });
    wrap.addEventListener('mousedown', (e) => {
      // Allow ⌘/Ctrl+Click on links inside rendered tables without ejecting into source;
      // actual navigation fires cleanly once in the click handler above (preventing browser double-open!).
      const linkEl = e.target.closest?.('a[data-lp-href]');
      if (linkEl && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      e.preventDefault();
      const tr = e.target.closest?.('tr');
      let rowOffset = 0;
      if (tr) {
        const tbody = tr.closest('tbody');
        if (tbody) {
          const rows = Array.from(tbody.querySelectorAll('tr'));
          const idx = rows.indexOf(tr);
          if (idx >= 0) rowOffset = idx + 2;
        }
      }
      try {
        const startPos = view.posAtDOM(wrap);
        const startLine = view.state.doc.lineAt(startPos).number;
        const targetLine = Math.min(view.state.doc.lines, startLine + rowOffset);
        const pos = view.state.doc.line(targetLine).from;
        view.dispatch({ selection: { anchor: pos } });
        view.focus();
      } catch {
        // ignore
      }
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

class ImageBlockWidget extends WidgetType {
  constructor(alt, src, tabId) {
    super();
    this.alt = alt;
    this.src = src;
    this.tabId = tabId;
  }
  eq(other) {
    return other.src === this.src && other.alt === this.alt && other.tabId === this.tabId;
  }
  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-widget-block cm-lp-img-widget';
    wrap.title = 'Click to edit image syntax';
    const img = document.createElement('img');
    img.src = assetUrl(this.tabId, this.src);
    img.alt = this.alt;
    img.loading = 'lazy';
    wrap.appendChild(img);
    wrap.addEventListener('mousedown', (e) => {
      e.preventDefault();
      focusWidgetStart(view, wrap);
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

class HrWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM(view) {
    const el = document.createElement('span');
    el.className = 'cm-lp-hr-widget';
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      focusWidgetStart(view, el);
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

// ============================================================================
// Single-pass block scanner (respects YAML frontmatter, fences & indented code)
// ============================================================================
// Accepts GFM 1+ dash separators (matching markdown-it & idempotent formatter)
const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?\s*$/;
const IMG_LINE_RE = /^\s{0,3}!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\s*$/;
const HR_LINE_RE = /^\s{0,3}(?:---+|___+|\*\*\*+)\s*$/;

function isPipeRow(lineText) {
  if (/^\s{4}/.test(lineText)) return false;
  const t = lineText.trim();
  return t.length >= 2 && t.includes('|');
}

function buildBlockDecorations(state) {
  const doc = state.doc;
  const sel = state.selection;
  const tabId = state.facet(lpTabIdFacet);
  const theme = state.facet(lpThemeFacet);
  const decos = [];

  const totalLines = doc.lines;
  let lineNum = 1;

  // Style YAML frontmatter cleanly (handling optional leading UTF-8 BOM on line 1)
  if (totalLines >= 3 && doc.line(1).text.replace(/^\uFEFF/, '').trim() === '---') {
    for (let i = 2; i <= totalLines; i++) {
      if (doc.line(i).text.trim() === '---') {
        for (let l = 1; l <= i; l++) {
          decos.push(Decoration.line({ class: 'cm-lp-frontmatter' }).range(doc.line(l).from));
        }
        lineNum = i + 1;
        break;
      }
    }
  }

  while (lineNum <= totalLines) {
    const lineObj = doc.line(lineNum);
    const rawLine = lineObj.text;
    const trimmed = rawLine.trim();

    // Skip 4-space indented code lines
    if (/^\s{4}/.test(rawLine)) {
      lineNum++;
      continue;
    }

    // 1. Fenced code blocks (for backticks, info string MUST NOT contain backticks so inline ```code``` is ignored!)
    const fenceMatch = rawLine.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch && (fenceMatch[1][0] === '~' || !fenceMatch[2].includes('`'))) {
      const marker = fenceMatch[1];
      const lang = fenceMatch[2].trim().split(/\s+/)[0].toLowerCase();
      let endLine = lineNum + 1;
      let closed = false;
      while (endLine <= totalLines) {
        const t = doc.line(endLine).text.trim();
        if (
          t.startsWith(marker[0].repeat(marker.length)) &&
          t.replace(new RegExp(`^\\${marker[0]}+`), '').trim() === ''
        ) {
          closed = true;
          break;
        }
        endLine++;
      }

      if (closed && (lang === 'mermaid' || lang === 'math' || lang === 'latex-math')) {
        if (selectionTouchesLines(doc, sel, lineNum, endLine)) {
          for (let l = lineNum; l <= endLine; l++) {
            decos.push(Decoration.line({ class: 'cm-lp-editing-block' }).range(doc.line(l).from));
          }
        } else {
          const innerLines = [];
          for (let l = lineNum + 1; l < endLine; l++) innerLines.push(doc.line(l).text);
          const content = innerLines.join('\n').trim();
          const from = lineObj.from;
          const to = doc.line(endLine).to;
          if (content) {
            const widget =
              lang === 'mermaid'
                ? new MermaidBlockWidget(content, theme)
                : new BlockMathWidget(content);
            decos.push(Decoration.replace({ widget, block: true }).range(from, to));
          }
        }
      }
      lineNum = closed ? endLine + 1 : totalLines + 1;
      continue;
    }

    // 2. Display math blocks: $$...$$ or \[...\]
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const isBracket = trimmed.startsWith('\\[');
      const closeDelim = isBracket ? '\\]' : '$$';
      const afterOpen = trimmed.slice(2);
      const sameLineClose = afterOpen.indexOf(closeDelim);

      if (sameLineClose !== -1) {
        const trailing = afterOpen.slice(sameLineClose + 2).trim();
        if (trailing === '') {
          const tex = afterOpen.slice(0, sameLineClose).trim();
          if (tex) {
            if (selectionTouchesLines(doc, sel, lineNum, lineNum)) {
              decos.push(Decoration.line({ class: 'cm-lp-editing-block' }).range(lineObj.from));
            } else {
              decos.push(
                Decoration.replace({
                  widget: new BlockMathWidget(tex),
                  block: true,
                }).range(lineObj.from, lineObj.to)
              );
            }
          }
        }
        // If trailing prose exists (`$$E=mc^2$$ 是质能方程`), skip block math so inline math handles it!
        lineNum++;
        continue;
      }

      let endLine = lineNum + 1;
      let closed = false;
      while (endLine <= totalLines) {
        if (doc.line(endLine).text.trim().endsWith(closeDelim)) {
          closed = true;
          break;
        }
        endLine++;
      }
      if (closed) {
        if (selectionTouchesLines(doc, sel, lineNum, endLine)) {
          for (let l = lineNum; l <= endLine; l++) {
            decos.push(Decoration.line({ class: 'cm-lp-editing-block' }).range(doc.line(l).from));
          }
        } else {
          const parts = [];
          for (let l = lineNum; l <= endLine; l++) {
            let txt = doc.line(l).text;
            if (l === lineNum) txt = txt.trimStart().slice(2);
            if (l === endLine) {
              const idx = txt.lastIndexOf(closeDelim);
              if (idx !== -1) txt = txt.slice(0, idx);
            }
            parts.push(txt);
          }
          const tex = parts.join('\n').trim();
          if (tex) {
            decos.push(
              Decoration.replace({
                widget: new BlockMathWidget(tex),
                block: true,
              }).range(lineObj.from, doc.line(endLine).to)
            );
          }
        }
        lineNum = endLine + 1;
        continue;
      }
    }

    // 3. GFM Pipe Table (uses monospace font while editing so ⌥⇧F alignment is visible!)
    if (
      lineNum + 1 <= totalLines &&
      isPipeRow(rawLine) &&
      TABLE_SEP_RE.test(doc.line(lineNum + 1).text)
    ) {
      let endLine = lineNum + 1;
      while (endLine + 1 <= totalLines && isPipeRow(doc.line(endLine + 1).text)) {
        endLine++;
      }
      if (selectionTouchesLines(doc, sel, lineNum, endLine)) {
        for (let l = lineNum; l <= endLine; l++) {
          decos.push(
            Decoration.line({ class: 'cm-lp-table-source cm-lp-editing-block' }).range(
              doc.line(l).from
            )
          );
        }
      } else {
        const rows = [];
        for (let l = lineNum; l <= endLine; l++) rows.push(doc.line(l).text);
        decos.push(
          Decoration.replace({
            widget: new TableBlockWidget(rows.join('\n'), tabId),
            block: true,
          }).range(lineObj.from, doc.line(endLine).to)
        );
      }
      lineNum = endLine + 1;
      continue;
    }

    // 4. Standalone Image line: ![alt](src)
    const imgMatch = rawLine.match(IMG_LINE_RE);
    if (imgMatch && !selectionTouchesLines(doc, sel, lineNum, lineNum)) {
      decos.push(
        Decoration.replace({
          widget: new ImageBlockWidget(imgMatch[1], imgMatch[2], tabId),
          block: true,
        }).range(lineObj.from, lineObj.to)
      );
      lineNum++;
      continue;
    }

    // 5. Horizontal Rule: --- / *** / ___
    if (HR_LINE_RE.test(rawLine) && !selectionTouchesLines(doc, sel, lineNum, lineNum)) {
      const prevEmpty = lineNum === 1 || doc.line(lineNum - 1).text.trim() === '';
      if (prevEmpty) {
        decos.push(
          Decoration.replace({
            widget: new HrWidget(),
            block: true,
          }).range(lineObj.from, lineObj.to)
        );
      }
    }

    lineNum++;
  }

  return Decoration.set(decos, true);
}

const blockPreviewField = StateField.define({
  create(state) {
    return buildBlockDecorations(state);
  },
  update(prev, tr) {
    if (tr.docChanged || tr.selection || tr.reconfigured) {
      return buildBlockDecorations(tr.state);
    }
    return prev;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ============================================================================
// Single-Line & Inline Widgets (ViewPlugin — strictly single-line spans!)
// ============================================================================
class InlineMathWidget extends WidgetType {
  constructor(tex) {
    super();
    this.tex = tex;
  }
  eq(other) {
    return other.tex === this.tex;
  }
  toDOM(view) {
    const span = document.createElement('span');
    span.className = 'cm-lp-math-inline';
    span.innerHTML = renderKatexString(this.tex, false);
    span.addEventListener('mousedown', (e) => {
      e.preventDefault();
      focusWidgetStart(view, span);
    });
    return span;
  }
  ignoreEvent() {
    return true;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(checked) {
    super();
    this.checked = checked;
  }
  eq(other) {
    return other.checked === this.checked;
  }
  toDOM(view) {
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'cm-lp-checkbox';
    cb.checked = this.checked;
    cb.addEventListener('mousedown', (e) => {
      e.preventDefault();
      try {
        const pos = view.posAtDOM(cb);
        const line = view.state.doc.lineAt(pos);
        const m = line.text.match(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])(\s|$)/);
        if (!m) return;
        const chPos = line.from + m[1].length;
        const next = m[2] === ' ' ? 'x' : ' ';
        view.dispatch({ changes: { from: chPos, to: chPos + 1, insert: next } });
      } catch {
        // ignore
      }
    });
    return cb;
  }
  ignoreEvent() {
    return true;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-lp-bullet';
    span.textContent = '•';
    return span;
  }
}

/**
 * Scan inline math (`$...$`, `$$...$$` inline, `\(...\)`) on a single line.
 * Exported for direct unit testing against currency/edge-case strings like `$5 到 $10`.
 */
export function scanInlineMathInLine(lineText, lineFrom, blockedRanges = []) {
  const results = [];
  const len = lineText.length;
  let i = 0;

  const isBlocked = (from, to) => blockedRanges.some((r) => from < r.to && to > r.from);

  while (i < len) {
    // \( ... \) inline math
    if (lineText[i] === '\\' && lineText[i + 1] === '(') {
      let j = i + 2;
      let matched = false;
      while (j < len - 1) {
        if (lineText[j] === '\\' && lineText[j + 1] === '\\') {
          j += 2;
          continue;
        }
        if (lineText[j] === '\\' && lineText[j + 1] === ')') {
          const tex = lineText.slice(i + 2, j);
          const from = lineFrom + i;
          const to = lineFrom + j + 2;
          if (tex.trim() && !isBlocked(from, to)) {
            results.push({ from, to, tex });
          }
          i = j + 2;
          matched = true;
          break;
        }
        j++;
      }
      if (matched) continue;
      i += 2;
      continue;
    }

    if (lineText[i] === '\\') {
      i += 2;
      continue;
    }

    // Inline $$...$$ (e.g. `$$E=mc^2$$ 是质能方程`)
    if (lineText[i] === '$' && lineText[i + 1] === '$') {
      let j = i + 2;
      let matched = false;
      while (j < len - 1) {
        if (lineText[j] === '\\') {
          j += 2;
          continue;
        }
        if (lineText[j] === '$' && lineText[j + 1] === '$') {
          const tex = lineText.slice(i + 2, j).trim();
          const from = lineFrom + i;
          const to = lineFrom + j + 2;
          if (tex && !isBlocked(from, to)) {
            results.push({ from, to, tex });
          }
          i = j + 2;
          matched = true;
          break;
        }
        j++;
      }
      if (matched) continue;
      i += 2;
      continue;
    }

    // Inline $...$ (Pandoc rules: rejects `$5 到 $10` cleanly without infinite loop!)
    if (lineText[i] === '$') {
      const next = lineText.charCodeAt(i + 1);
      if (next && next !== 0x20 && next !== 0x09) {
        let j = i + 1;
        let matched = false;
        while (j < len) {
          if (lineText[j] === '\\') {
            j += 2;
            continue;
          }
          if (lineText[j] === '$') {
            const prev = lineText.charCodeAt(j - 1);
            const after = lineText.charCodeAt(j + 1);
            const validClose =
              j > i + 1 &&
              prev !== 0x20 &&
              prev !== 0x09 &&
              !(after >= 0x30 && after <= 0x39);
            if (validClose) {
              const from = lineFrom + i;
              const to = lineFrom + j + 1;
              if (!isBlocked(from, to)) {
                results.push({ from, to, tex: lineText.slice(i + 1, j) });
              }
              i = j + 1;
              matched = true;
            }
            break;
          }
          j++;
        }
        if (matched) continue;
      }
    }
    i++;
  }
  return results;
}

/**
 * Parse a Markdown link `[label](dest "optional title")` supporting balanced
 * parentheses inside URLs (e.g. Wikipedia links).
 */
function parseMarkdownLink(raw) {
  if (!raw.startsWith('[')) return null;
  const closeBracket = raw.indexOf('](');
  // Empty label `[](url)` has closeBracket === 1; skip to avoid invalid empty CM6 Mark decoration!
  if (closeBracket <= 1 || !raw.endsWith(')')) return null;
  const inner = raw.slice(closeBracket + 2, -1).trim();
  if (!inner) return null;
  const urlMatch = inner.match(/^<?([^>\s]+)>?(?:\s+["'(].*)?$/);
  const href = urlMatch ? urlMatch[1] : inner;
  return {
    labelStartOffset: 1,
    labelEndOffset: closeBracket,
    href,
  };
}

function buildInlineDecorations(view) {
  const state = view.state;
  const doc = state.doc;
  const sel = state.selection;

  const lineDecos = [];
  const markDecos = [];
  const replaceCandidates = [];
  const codeRanges = [];
  const fenceLines = new Set();

  const sameLine = (a, b) => doc.lineAt(a).number === doc.lineAt(b).number;

  // If line 1 begins with a UTF-8 BOM (`\uFEFF`) followed by an ATX heading (`\uFEFF# Title`),
  // Lezer parses it as Paragraph; style it cleanly as a heading while keeping BOM bytes intact.
  if (doc.lines >= 1) {
    const line1 = doc.line(1);
    const bomHeading = line1.text.match(/^(\uFEFF\s{0,3}(#{1,6})\s+)/);
    if (bomHeading) {
      const level = bomHeading[2].length;
      lineDecos.push(Decoration.line({ class: `cm-lp-h${level}` }).range(line1.from));
      if (!selectionTouchesRange(sel, line1.from, line1.to)) {
        replaceCandidates.push({
          from: line1.from,
          to: line1.from + bomHeading[1].length,
          deco: Decoration.replace({}),
        });
      } else {
        markDecos.push(
          Decoration.mark({ class: 'cm-lp-mark-dim' }).range(
            line1.from,
            line1.from + bomHeading[1].length
          )
        );
      }
    }
  }

  const tree = syntaxTree(state);
  for (const { from, to } of view.visibleRanges) {
    const visStartLine = doc.lineAt(from).number;
    const visEndLine = doc.lineAt(to).number;

    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        const nFrom = node.from;
        const nTo = node.to;

        // Track fenced code blocks & inline code so inline math ignores them
        if (name === 'FencedCode' || name === 'CodeBlock') {
          codeRanges.push({ from: nFrom, to: nTo });
          const startL = doc.lineAt(nFrom).number;
          const endL = doc.lineAt(Math.max(nFrom, nTo - 1)).number;
          const firstTrim = doc.line(startL).text.trim();
          if (/^(`{3,}|~{3,})\s*(mermaid|math|latex-math)\b/i.test(firstTrim)) {
            return false;
          }
          // Clamp iteration to visible viewport lines (smooth on multi-thousand-line blocks)
          const loL = Math.max(startL, visStartLine);
          const hiL = Math.min(endL, visEndLine);
          for (let l = loL; l <= hiL; l++) {
            fenceLines.add(l);
            const lo = doc.line(l);
            const isEdge = l === startL || l === endL;
            lineDecos.push(
              Decoration.line({
                class: isEdge ? 'cm-lp-codeblock cm-lp-codeblock-fence' : 'cm-lp-codeblock',
              }).range(lo.from)
            );
          }
          return false;
        }

        if (name === 'InlineCode') {
          codeRanges.push({ from: nFrom, to: nTo });
          if (sameLine(nFrom, nTo)) {
            markDecos.push(Decoration.mark({ class: 'cm-lp-code' }).range(nFrom, nTo));
            if (!selectionTouchesRange(sel, nFrom, nTo)) {
              const text = doc.sliceString(nFrom, nTo);
              const openTicks = text.match(/^`+/)?.[0].length || 0;
              const closeTicks = text.match(/`+$/)?.[0].length || 0;
              if (openTicks > 0 && closeTicks > 0 && nTo - nFrom > openTicks + closeTicks) {
                replaceCandidates.push({ from: nFrom, to: nFrom + openTicks, deco: Decoration.replace({}) });
                replaceCandidates.push({ from: nTo - closeTicks, to: nTo, deco: Decoration.replace({}) });
              }
            }
          }
          return false;
        }

        // ATX Headings (ATXHeading1..6)
        if (name.startsWith('ATXHeading')) {
          const level = Number(name.slice('ATXHeading'.length)) || 1;
          const line = doc.lineAt(nFrom);
          lineDecos.push(Decoration.line({ class: `cm-lp-h${level}` }).range(line.from));
          const m = line.text.match(/^(\s*#{1,6}\s+)/);
          if (m) {
            if (!selectionTouchesRange(sel, line.from, line.to)) {
              replaceCandidates.push({
                from: line.from,
                to: line.from + m[1].length,
                deco: Decoration.replace({}),
              });
            } else {
              markDecos.push(
                Decoration.mark({ class: 'cm-lp-mark-dim' }).range(
                  line.from,
                  line.from + m[1].length
                )
              );
            }
          }
          return;
        }

        // Setext Headings (SetextHeading1..2)
        if (name === 'SetextHeading1' || name === 'SetextHeading2') {
          const level = name === 'SetextHeading1' ? 1 : 2;
          const startL = doc.lineAt(nFrom).number;
          const endL = doc.lineAt(Math.max(nFrom, nTo - 1)).number;
          for (let l = Math.max(startL, visStartLine); l <= Math.min(endL - 1, visEndLine); l++) {
            lineDecos.push(Decoration.line({ class: `cm-lp-h${level}` }).range(doc.line(l).from));
          }
          if (endL >= visStartLine && endL <= visEndLine) {
            lineDecos.push(
              Decoration.line({ class: 'cm-lp-mark-dim' }).range(doc.line(endL).from)
            );
          }
          return;
        }

        // Blockquotes & GitHub Alerts (> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION])
        if (name === 'Blockquote') {
          const startL = doc.lineAt(nFrom).number;
          const endL = doc.lineAt(Math.max(nFrom, nTo - 1)).number;
          const firstQuoteText = doc.line(startL).text.replace(/^\s*>\s?/, '').trim();
          const alertMatch = firstQuoteText.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i);
          const alertCls = alertMatch ? `cm-lp-alert-${alertMatch[1].toLowerCase()}` : '';

          const loL = Math.max(startL, visStartLine);
          const hiL = Math.min(endL, visEndLine);
          for (let l = loL; l <= hiL; l++) {
            const lo = doc.line(l);
            lineDecos.push(
              Decoration.line({
                class: alertCls ? `cm-lp-quote cm-lp-alert ${alertCls}` : 'cm-lp-quote',
              }).range(lo.from)
            );
            if (!selectionTouchesRange(sel, lo.from, lo.to)) {
              const qm = lo.text.match(/^(\s*>\s?)/);
              if (qm) {
                replaceCandidates.push({
                  from: lo.from,
                  to: lo.from + qm[1].length,
                  deco: Decoration.replace({}),
                });
              }
            }
          }
          return;
        }

        // StrongEmphasis (**...** / __...__)
        if (name === 'StrongEmphasis' && sameLine(nFrom, nTo)) {
          markDecos.push(Decoration.mark({ class: 'cm-lp-strong' }).range(nFrom, nTo));
          if (!selectionTouchesRange(sel, nFrom, nTo) && nTo - nFrom > 4) {
            replaceCandidates.push({ from: nFrom, to: nFrom + 2, deco: Decoration.replace({}) });
            replaceCandidates.push({ from: nTo - 2, to: nTo, deco: Decoration.replace({}) });
          }
          return;
        }

        // Emphasis (*...* / _..._)
        if (name === 'Emphasis' && sameLine(nFrom, nTo)) {
          markDecos.push(Decoration.mark({ class: 'cm-lp-em' }).range(nFrom, nTo));
          if (!selectionTouchesRange(sel, nFrom, nTo) && nTo - nFrom > 2) {
            replaceCandidates.push({ from: nFrom, to: nFrom + 1, deco: Decoration.replace({}) });
            replaceCandidates.push({ from: nTo - 1, to: nTo, deco: Decoration.replace({}) });
          }
          return;
        }

        // Strikethrough (~~...~~)
        if (name === 'Strikethrough' && sameLine(nFrom, nTo)) {
          markDecos.push(Decoration.mark({ class: 'cm-lp-strike' }).range(nFrom, nTo));
          if (!selectionTouchesRange(sel, nFrom, nTo) && nTo - nFrom > 4) {
            replaceCandidates.push({ from: nFrom, to: nFrom + 2, deco: Decoration.replace({}) });
            replaceCandidates.push({ from: nTo - 2, to: nTo, deco: Decoration.replace({}) });
          }
          return;
        }

        // Links [label](url "title")
        if (name === 'Link' && sameLine(nFrom, nTo)) {
          const raw = doc.sliceString(nFrom, nTo);
          const parsed = parseMarkdownLink(raw);
          if (parsed) {
            const labelStart = nFrom + parsed.labelStartOffset;
            const labelEnd = nFrom + parsed.labelEndOffset;
            markDecos.push(
              Decoration.mark({
                class: 'cm-lp-link',
                attributes: {
                  'data-lp-href': parsed.href,
                  title: `⌘/Ctrl + Click to open: ${parsed.href}`,
                },
              }).range(labelStart, labelEnd)
            );
            if (!selectionTouchesRange(sel, nFrom, nTo)) {
              replaceCandidates.push({ from: nFrom, to: labelStart, deco: Decoration.replace({}) });
              replaceCandidates.push({ from: labelEnd, to: nTo, deco: Decoration.replace({}) });
            }
          }
          return;
        }

        // Task list checkbox [ ] / [x]
        if (name === 'TaskMarker' && sameLine(nFrom, nTo)) {
          if (!selectionTouchesRange(sel, nFrom, nTo)) {
            const txt = doc.sliceString(nFrom, nTo);
            const checked = txt.toLowerCase() === '[x]';
            replaceCandidates.push({
              from: nFrom,
              to: nTo,
              deco: Decoration.replace({ widget: new CheckboxWidget(checked) }),
            });
          }
          return;
        }

        // Unordered list bullet (- / * / +)
        if (name === 'ListMark' && sameLine(nFrom, nTo)) {
          const txt = doc.sliceString(nFrom, nTo);
          if (txt === '-' || txt === '*' || txt === '+') {
            const line = doc.lineAt(nFrom);
            const after = doc.sliceString(nTo, Math.min(line.to, nTo + 5));
            const isTask = /^\s+\[[ xX]\]/.test(after);
            if (!selectionTouchesRange(sel, nFrom, nTo + 1)) {
              if (isTask) {
                replaceCandidates.push({
                  from: nFrom,
                  to: Math.min(line.to, nTo + 1),
                  deco: Decoration.replace({}),
                });
              } else {
                replaceCandidates.push({
                  from: nFrom,
                  to: nTo,
                  deco: Decoration.replace({ widget: new BulletWidget() }),
                });
              }
            }
          }
        }
      },
    });
  }

  // Scan visible lines for inline math ($...$, \(...\), inline $$...$$) outside code ranges
  const visitedLines = new Set();
  for (const { from, to } of view.visibleRanges) {
    let l = doc.lineAt(from).number;
    const endL = doc.lineAt(to).number;
    while (l <= endL) {
      if (!visitedLines.has(l) && !fenceLines.has(l)) {
        visitedLines.add(l);
        const lo = doc.line(l);
        const matches = scanInlineMathInLine(lo.text, lo.from, codeRanges);
        for (const m of matches) {
          if (!selectionTouchesRange(sel, m.from, m.to)) {
            replaceCandidates.push({
              from: m.from,
              to: m.to,
              deco: Decoration.replace({ widget: new InlineMathWidget(m.tex) }),
            });
          }
        }
      }
      l++;
    }
  }

  // Deduplicate overlapping replace spans deterministically so CM6 never throws
  replaceCandidates.sort((a, b) => a.from - b.from || b.to - a.to);
  const finalDecos = [...lineDecos, ...markDecos];
  let lastReplaceTo = -1;
  for (const cand of replaceCandidates) {
    if (cand.from >= cand.to) continue;
    if (!sameLine(cand.from, cand.to)) continue;
    if (cand.from < lastReplaceTo) continue;
    finalDecos.push(cand.deco.range(cand.from, cand.to));
    lastReplaceTo = cand.to;
  }

  return Decoration.set(finalDecos, true);
}

const inlinePreviewPlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.wasComposing = view.composing;
      this.decorations = buildInlineDecorations(view);
    }
    update(update) {
      const composingChanged = this.wasComposing !== update.view.composing;
      this.wasComposing = update.view.composing;
      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        composingChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.decorations = buildInlineDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
    eventHandlers: {
      mousedown(e, view) {
        if (!(e.metaKey || e.ctrlKey)) return false;
        const linkEl = e.target.closest?.('[data-lp-href]');
        if (!linkEl) return false;
        const href = linkEl.getAttribute('data-lp-href');
        const handler = view.state.facet(lpLinkHandlerFacet);
        if (href && handler) {
          e.preventDefault();
          handler(href);
          return true;
        }
        return false;
      },
    },
  }
);

export function livePreviewExtension() {
  return [blockPreviewField, inlinePreviewPlugin];
}
