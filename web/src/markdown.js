import MarkdownIt from 'markdown-it';
import katex from 'katex';
import hljs from 'highlight.js/lib/common';
import DOMPurify from 'dompurify';

export const KATEX_MACROS = {
  '\\coloneqq': '\\mathrel{\\mathop:}=',
  '\\eqqcolon': '=\\mathrel{\\mathop:}',
  '\\argmax': '\\operatorname*{arg\\,max}',
  '\\argmin': '\\operatorname*{arg\\,min}',
  '\\mathbbm': '\\mathbf{#1}',
};

export const HEADING_ID_PREFIX = 'md-h-';

export const DOMPURIFY_CONFIG = {
  USE_PROFILES: { html: true, mathMl: true, svg: true },
  FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form'],
  ADD_ATTR: [
    'data-line',
    'data-line-end',
    'data-checkbox-line',
    'data-local-href',
    'data-anchor',
    'data-mermaid-idx',
    'data-code-lang',
    'target',
    'rel',
    'open',
    'loading',
    'checked',
    'type',
    'aria-hidden',
  ],
  ALLOW_UNKNOWN_PROTOCOLS: false,
};

let activeSanitizeTabId = '';
const hasBrowserPurify = typeof window !== 'undefined' && typeof DOMPurify?.sanitize === 'function';

if (hasBrowserPurify && typeof DOMPurify.addHook === 'function') {
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'IMG' && activeSanitizeTabId) {
      const src = node.getAttribute('src') || '';
      if (src && !/^(https?:|data:|blob:|\/api\/)/i.test(src)) {
        node.setAttribute('src', assetUrl(activeSanitizeTabId, src));
      }
      if (!node.getAttribute('loading')) {
        node.setAttribute('loading', 'lazy');
      }
    }
    if (node.tagName === 'A' && node.getAttribute('target') === '_blank') {
      node.setAttribute('rel', 'noopener noreferrer');
    }
    // Prevent untrusted raw HTML inline styles from overlaying app chrome (`position: fixed`, high z-index)
    if (
      activeSanitizeTabId &&
      node.hasAttribute?.('style') &&
      !node.closest?.('.katex, .katex-display, svg')
    ) {
      const st = node.getAttribute('style') || '';
      const safe = st
        .replace(/\bposition\s*:\s*(?:fixed|sticky|absolute)\b[^;]*;?/gi, '')
        .replace(/\bz-index\s*:[^;]*;?/gi, '');
      if (safe.trim()) node.setAttribute('style', safe);
      else node.removeAttribute('style');
    }
  });
}

function sanitizeHtml(html, tabId = '') {
  if (!hasBrowserPurify) {
    // Non-browser unit-test environment fallback: still strip forbidden tags deterministically
    return html
      .replace(/<(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  }
  activeSanitizeTabId = tabId;
  try {
    return DOMPurify.sanitize(html, DOMPURIFY_CONFIG);
  } finally {
    activeSanitizeTabId = '';
  }
}

export const SVG_PURIFY_CONFIG = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true },
  ADD_TAGS: ['foreignObject'],
  HTML_INTEGRATION_POINTS: { foreignobject: true },
  ADD_ATTR: ['dominant-baseline', 'text-anchor', 'xmlns', 'xmlns:xlink'],
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form'],
};

export function sanitizeSvg(svg) {
  if (!hasBrowserPurify) return svg;
  return DOMPurify.sanitize(svg, SVG_PURIFY_CONFIG);
}

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function assetUrl(tabId, src) {
  if (!src) return '';
  if (/^(https?:|data:|blob:|\/api\/)/i.test(src)) return src;
  return `/api/asset?id=${encodeURIComponent(tabId)}&src=${encodeURIComponent(src)}`;
}

export function renderKatexString(tex, displayMode = false) {
  try {
    return katex.renderToString(tex.trim(), {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
      macros: { ...KATEX_MACROS },
    });
  } catch (err) {
    return `<span class="katex-error" title="${escapeHtml(String(err))}">${escapeHtml(tex)}</span>`;
  }
}

// ============================================================================
// Canonical 1-character checkbox patcher (LF & CRLF safe, zero diff pollution)
// ============================================================================
export const TASK_CHECKBOX_LINE_RE = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])(\s|$)/;

export function toggleCheckboxAtLine(rawText, lineIndex) {
  let line = 0;
  let pos = 0;
  const len = rawText.length;

  while (line < lineIndex && pos < len) {
    const nl = rawText.indexOf('\n', pos);
    if (nl === -1) return null;
    pos = nl + 1;
    line++;
  }
  if (line !== lineIndex) return null;

  let lineEnd = rawText.indexOf('\n', pos);
  if (lineEnd === -1) lineEnd = len;
  const lineStr = rawText.slice(pos, lineEnd).replace(/\r$/, '');

  const m = lineStr.match(TASK_CHECKBOX_LINE_RE);
  if (!m) return null;

  const charOffset = pos + m[1].length;
  const fromChar = m[2];
  const toChar = fromChar === ' ' ? 'x' : ' ';
  const nextText = rawText.slice(0, charOffset) + toChar + rawText.slice(charOffset + 1);
  return { nextText, charOffset, fromChar, toChar };
}

// ============================================================================
// Slugify & Fast Heading Extractor (O(N), zero KaTeX/DOMPurify overhead for TOC)
// ============================================================================
export function slugify(text) {
  return (
    String(text)
      .toLowerCase()
      .trim()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-') || 'section'
  );
}

export function extractHeadings(rawText) {
  // Strip single leading UTF-8 BOM for parsing only (preserves line 0 alignment & raw buffer bytes)
  const src = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const lines = src.split(/\r?\n/);
  const headings = [];
  const slugCounts = new Map();
  let i = 0;

  // Skip YAML frontmatter
  if (lines.length >= 3 && lines[0].trim() === '---') {
    for (let j = 1; j < lines.length; j++) {
      if (lines[j].trim() === '---') {
        i = j + 1;
        break;
      }
    }
  }

  let fenceChar = '';
  let fenceLen = 0;

  for (; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (fenceChar) {
      if (
        trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
        trimmed.replace(new RegExp(`^\\${fenceChar}+`), '').trim() === ''
      ) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    // Fenced code opening (for backtick fences, info string cannot contain backticks)
    const fm = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fm && (fm[1][0] === '~' || !fm[2].includes('`'))) {
      fenceChar = fm[1][0];
      fenceLen = fm[1].length;
      continue;
    }

    // ATX heading
    const hm = line.match(/^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/);
    if (hm) {
      const level = hm[1].length;
      const text = hm[2]
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[*_~`]/g, '')
        .trim();
      const baseSlug = slugify(text);
      const n = slugCounts.get(baseSlug) || 0;
      slugCounts.set(baseSlug, n + 1);
      const slug = n === 0 ? baseSlug : `${baseSlug}-${n}`;
      headings.push({
        level,
        text: text || slug,
        slug,
        id: `${HEADING_ID_PREFIX}${slug}`,
        line: i,
      });
      continue;
    }

    // Setext heading (non-empty line followed by === or ---)
    if (
      i + 1 < lines.length &&
      trimmed.length > 0 &&
      !/^\s{4}/.test(line) &&
      !/^\s*(?:>|-|\*|\+|\d+[.)])/.test(line)
    ) {
      const nextTrim = lines[i + 1].trim();
      if (/^={2,}$/.test(nextTrim) || /^-{2,}$/.test(nextTrim)) {
        const level = nextTrim[0] === '=' ? 1 : 2;
        const text = trimmed.replace(/[*_~`]/g, '').trim();
        const baseSlug = slugify(text);
        const n = slugCounts.get(baseSlug) || 0;
        slugCounts.set(baseSlug, n + 1);
        const slug = n === 0 ? baseSlug : `${baseSlug}-${n}`;
        headings.push({
          level,
          text: text || slug,
          slug,
          id: `${HEADING_ID_PREFIX}${slug}`,
          line: i,
        });
        i++;
      }
    }
  }

  return headings;
}

// ============================================================================
// Extract YAML frontmatter while preserving exact line numbering
// ============================================================================
function extractFrontmatter(src) {
  const clean = src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
  const m = clean.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { frontmatter: null, body: clean };
  const matched = m[0];
  const lineCount = (matched.match(/\n/g) || []).length;
  return {
    frontmatter: m[1],
    body: '\n'.repeat(lineCount) + clean.slice(matched.length),
  };
}

// ============================================================================
// Pandoc-compatible Math Plugin for markdown-it
// ============================================================================
function isValidInlineDollarOpen(src, pos) {
  const next = src.charCodeAt(pos + 1);
  return Boolean(next) && next !== 0x20 && next !== 0x09 && next !== 0x0a && next !== 0x0d;
}

function isValidInlineDollarClose(src, pos) {
  const prev = src.charCodeAt(pos - 1);
  if (!prev || prev === 0x20 || prev === 0x09 || prev === 0x0a || prev === 0x0d) return false;
  const next = src.charCodeAt(pos + 1);
  if (next >= 0x30 && next <= 0x39) return false; // Avoid $5 ... $10
  return true;
}

function mathPlugin(md) {
  // Block rule: $$...$$, \[...\], and standalone \begin{env}...\end{env}
  md.block.ruler.before('fence', 'math_block', (state, startLine, endLine, silent) => {
    // Respect 4-space indented code blocks
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;

    const startPos = state.bMarks[startLine] + state.tShift[startLine];
    const startMax = state.eMarks[startLine];
    const firstLine = state.src.slice(startPos, startMax).trim();

    let closeDelim = null;
    let openLen = 0;
    let envName = null;

    if (firstLine.startsWith('$$')) {
      closeDelim = '$$';
      openLen = 2;
    } else if (firstLine.startsWith('\\[')) {
      closeDelim = '\\]';
      openLen = 2;
    } else {
      const envMatch = firstLine.match(
        /^\\begin\{(align\*?|equation\*?|gather\*?|multline\*?|eqnarray\*?|aligned|cases)\}/
      );
      if (envMatch) {
        envName = envMatch[1];
        closeDelim = `\\end{${envName}}`;
      }
    }
    if (!closeDelim) return false;

    // Single-line display math check
    if (!envName) {
      const afterOpen = firstLine.slice(openLen);
      const closeIdx = afterOpen.indexOf(closeDelim);
      if (closeIdx !== -1) {
        const trailing = afterOpen.slice(closeIdx + closeDelim.length).trim();
        // If there is trailing prose on the same line (e.g. `$$E=mc^2$$ 是质能方程`),
        // let the inline parser handle it instead of swallowing the rest of the document!
        if (trailing !== '') return false;
        if (silent) return true;
        const token = state.push('math_block', 'div', 0);
        token.block = true;
        token.content = afterOpen.slice(0, closeIdx).trim();
        token.map = [startLine, startLine + 1];
        state.line = startLine + 1;
        return true;
      }
    } else if (firstLine.includes(closeDelim)) {
      if (silent) return true;
      const token = state.push('math_block', 'div', 0);
      token.block = true;
      token.content = firstLine;
      token.map = [startLine, startLine + 1];
      state.line = startLine + 1;
      return true;
    }

    // Multi-line block math
    let nextLine = startLine;
    let found = false;
    while (++nextLine < endLine) {
      const p = state.bMarks[nextLine] + state.tShift[nextLine];
      const m = state.eMarks[nextLine];
      const lineText = state.src.slice(p, m).trim();
      if (envName ? lineText.includes(closeDelim) : lineText.endsWith(closeDelim)) {
        found = true;
        break;
      }
    }
    if (!found) return false;
    if (silent) return true;

    const lines = [];
    for (let l = startLine; l <= nextLine; l++) {
      const p = state.bMarks[l] + state.tShift[l];
      const m = state.eMarks[l];
      let text = state.src.slice(p, m);
      if (!envName) {
        if (l === startLine) text = text.trimStart().slice(openLen);
        if (l === nextLine) {
          const idx = text.lastIndexOf(closeDelim);
          if (idx !== -1) text = text.slice(0, idx);
        }
      }
      lines.push(text);
    }

    const token = state.push('math_block', 'div', 0);
    token.block = true;
    token.content = lines.join('\n').trim();
    token.map = [startLine, nextLine + 1];
    state.line = nextLine + 1;
    return true;
  });

  // Register BEFORE 'escape' so \( ... \) is matched before markdown-it escapes \( into literal (
  md.inline.ruler.before('escape', 'math_inline', (state, silent) => {
    const src = state.src;
    const pos = state.pos;
    const max = state.posMax;

    // \( ... \)
    if (src.charCodeAt(pos) === 0x5c && src.charCodeAt(pos + 1) === 0x28) {
      let end = pos + 2;
      while (end < max - 1) {
        if (src.charCodeAt(end) === 0x5c && src.charCodeAt(end + 1) === 0x5c) {
          end += 2;
          continue;
        }
        if (src.charCodeAt(end) === 0x5c && src.charCodeAt(end + 1) === 0x29) {
          const content = src.slice(pos + 2, end);
          if (!content.trim()) return false;
          if (!silent) {
            const token = state.push('math_inline', 'span', 0);
            token.content = content;
          }
          state.pos = end + 2;
          return true;
        }
        end++;
      }
      return false;
    }

    if (src.charCodeAt(pos) !== 0x24) return false; // '$'

    // Inline $$...$$
    if (src.charCodeAt(pos + 1) === 0x24) {
      let end = pos + 2;
      while (end < max - 1) {
        if (src.charCodeAt(end) === 0x5c) {
          end += 2;
          continue;
        }
        if (src.charCodeAt(end) === 0x24 && src.charCodeAt(end + 1) === 0x24) {
          const content = src.slice(pos + 2, end).trim();
          if (!content) return false;
          if (!silent) {
            const token = state.push('math_block_inline', 'span', 0);
            token.content = content;
          }
          state.pos = end + 2;
          return true;
        }
        end++;
      }
      return false;
    }

    // Inline $...$
    if (!isValidInlineDollarOpen(src, pos)) return false;

    let end = pos + 1;
    while (end < max) {
      const ch = src.charCodeAt(end);
      if (ch === 0x5c) {
        end += 2;
        continue;
      }
      if (ch === 0x0a) return false;
      if (ch === 0x24) {
        if (end > pos + 1 && isValidInlineDollarClose(src, end)) {
          if (!silent) {
            const token = state.push('math_inline', 'span', 0);
            token.content = src.slice(pos + 1, end);
          }
          state.pos = end + 1;
          return true;
        }
        return false;
      }
      end++;
    }
    return false;
  });

  md.renderer.rules.math_block = (tokens, idx) => {
    const token = tokens[idx];
    const lineAttr = token.map ? ` data-line="${token.map[0]}" data-line-end="${token.map[1]}"` : '';
    return `<div class="md-math-block"${lineAttr}>${renderKatexString(token.content, true)}</div>\n`;
  };

  md.renderer.rules.math_block_inline = (tokens, idx) => {
    return `<span class="md-math-inline">${renderKatexString(tokens[idx].content, false)}</span>`;
  };

  md.renderer.rules.math_inline = (tokens, idx) => {
    return `<span class="md-math-inline">${renderKatexString(tokens[idx].content, false)}</span>`;
  };
}

// ============================================================================
// GitHub-style Alerts (> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION])
// ============================================================================
const ALERT_META = {
  NOTE: { cls: 'md-alert-note', label: 'Note', icon: 'ℹ' },
  TIP: { cls: 'md-alert-tip', label: 'Tip', icon: '✦' },
  IMPORTANT: { cls: 'md-alert-important', label: 'Important', icon: '◈' },
  WARNING: { cls: 'md-alert-warning', label: 'Warning', icon: '⚠' },
  CAUTION: { cls: 'md-alert-caution', label: 'Caution', icon: '⛔' },
};

function alertsPlugin(md) {
  md.core.ruler.after('block', 'github_alerts', (state) => {
    const tokens = state.tokens;
    let i = 0;
    while (i < tokens.length - 3) {
      if (
        tokens[i].type !== 'blockquote_open' ||
        tokens[i + 1].type !== 'paragraph_open' ||
        tokens[i + 2].type !== 'inline'
      ) {
        i++;
        continue;
      }

      const inline = tokens[i + 2];
      const match = inline.content.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r?\n|$)/i);
      if (!match) {
        i++;
        continue;
      }

      const kind = match[1].toUpperCase();
      const meta = ALERT_META[kind];
      if (!meta) {
        i++;
        continue;
      }

      let depth = 0;
      let closeIdx = -1;
      for (let j = i; j < tokens.length; j++) {
        if (tokens[j].type === 'blockquote_open') depth++;
        else if (tokens[j].type === 'blockquote_close') {
          depth--;
          if (depth === 0) {
            closeIdx = j;
            break;
          }
        }
      }
      if (closeIdx === -1) {
        i++;
        continue;
      }

      inline.content = inline.content.slice(match[0].length);
      tokens[i].tag = 'div';
      tokens[i].attrSet('class', `md-alert ${meta.cls}`);
      tokens[closeIdx].tag = 'div';

      const titleToken = new state.Token('html_block', '', 0);
      titleToken.content = `<div class="md-alert-title"><span>${meta.icon}</span><span>${meta.label}</span></div>\n`;

      if (inline.content.trim() === '' && tokens[i + 3]?.type === 'paragraph_close') {
        tokens.splice(i + 1, 3, titleToken);
        i += 2;
      } else {
        tokens.splice(i + 1, 0, titleToken);
        i += 2;
      }
    }
  });
}

// ============================================================================
// Task list plugin (keeps exact 0-based source line number for 1-char toggling)
// ============================================================================
function taskListPlugin(md) {
  md.core.ruler.after('inline', 'task_lists', (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length - 2; i++) {
      if (tokens[i].type !== 'list_item_open') continue;
      let inlineIdx = i + 1;
      while (inlineIdx < tokens.length && tokens[inlineIdx].type === 'paragraph_open') {
        inlineIdx++;
      }
      if (inlineIdx >= tokens.length || tokens[inlineIdx].type !== 'inline') continue;

      const inline = tokens[inlineIdx];
      const children = inline.children;
      if (!children || children.length === 0) continue;
      const first = children[0];
      if (first.type !== 'text') continue;

      const m = first.content.match(/^\[([ xX])\](\s+|$)/);
      if (!m) continue;

      const checked = m[1].toLowerCase() === 'x';
      const line = tokens[i].map ? tokens[i].map[0] : -1;
      first.content = first.content.slice(m[0].length);

      const cbToken = new state.Token('html_inline', '', 0);
      cbToken.content = `<input type="checkbox" class="md-task-cb" data-checkbox-line="${line}"${checked ? ' checked' : ''} />`;
      children.unshift(cbToken);

      tokens[i].attrJoin('class', checked ? 'task-list-item is-checked' : 'task-list-item');
    }
  });
}

// ============================================================================
// Singleton configured MarkdownIt instance (reused across every render via env!)
// ============================================================================
function createDocumentRenderer() {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: false,
    breaks: false,
  });

  md.use(mathPlugin);
  md.use(alertsPlugin);
  md.use(taskListPlugin);

  const lineTrackedRules = [
    'paragraph_open',
    'heading_open',
    'list_item_open',
    'blockquote_open',
    'table_open',
    'hr',
  ];
  for (const ruleName of lineTrackedRules) {
    const orig =
      md.renderer.rules[ruleName] ||
      ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
    md.renderer.rules[ruleName] = (tokens, idx, options, env, self) => {
      const t = tokens[idx];
      if (t.map && t.map.length >= 2) {
        t.attrSet('data-line', String(t.map[0]));
        t.attrSet('data-line-end', String(t.map[1]));
      }
      return orig(tokens, idx, options, env, self);
    };
  }

  const origTableOpen = md.renderer.rules.table_open;
  md.renderer.rules.table_open = (tokens, idx, options, env, self) => {
    const t = tokens[idx];
    const lineAttr = t.map ? ` data-line="${t.map[0]}" data-line-end="${t.map[1]}"` : '';
    return `<div class="md-table-wrap"${lineAttr}>${origTableOpen(tokens, idx, options, env, self)}`;
  };
  const origTableClose =
    md.renderer.rules.table_close ||
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.table_close = (tokens, idx, options, env, self) => {
    return `${origTableClose(tokens, idx, options, env, self)}</div>`;
  };

  // Prefixed heading IDs (`md-h-...`) avoid colliding with app chrome element IDs
  const origHeadingOpen = md.renderer.rules.heading_open;
  md.renderer.rules.heading_open = (tokens, idx, options, env, self) => {
    const t = tokens[idx];
    const level = Number(t.tag.slice(1)) || 1;
    const inline = tokens[idx + 1];
    const text = inline
      ? inline.children
          ?.map((c) => {
            if (c.type === 'text' || c.type === 'code_inline') return c.content;
            if (c.type === 'math_inline' || c.type === 'math_block_inline') return c.content;
            return '';
          })
          .join('') || inline.content
      : '';
    const baseSlug = slugify(text);
    const slugCounts = env.slugCounts || new Map();
    const n = slugCounts.get(baseSlug) || 0;
    slugCounts.set(baseSlug, n + 1);
    const slug = n === 0 ? baseSlug : `${baseSlug}-${n}`;
    const id = `${HEADING_ID_PREFIX}${slug}`;
    t.attrSet('id', id);
    if (env.headings) {
      env.headings.push({
        level,
        text: text.trim() || slug,
        slug,
        id,
        line: t.map ? t.map[0] : 0,
      });
    }
    return origHeadingOpen(tokens, idx, options, env, self);
  };

  md.renderer.rules.fence = (tokens, idx, _options, env) => {
    const token = tokens[idx];
    const lang = (token.info || '').trim().split(/\s+/)[0].toLowerCase();
    const code = token.content;
    const lineAttr = token.map ? ` data-line="${token.map[0]}" data-line-end="${token.map[1]}"` : '';

    if (lang === 'math' || lang === 'latex-math') {
      return `<div class="md-math-block"${lineAttr}>${renderKatexString(code, true)}</div>\n`;
    }

    if (lang === 'mermaid') {
      const blocks = env.mermaidBlocks || [];
      const mIdx = blocks.length;
      blocks.push(code.trim());
      return `<div class="mermaid-block"${lineAttr} data-mermaid-idx="${mIdx}"><pre class="mermaid-src">${escapeHtml(code)}</pre></div>\n`;
    }

    let highlighted;
    if (lang && hljs.getLanguage(lang)) {
      try {
        highlighted = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
      } catch {
        highlighted = escapeHtml(code);
      }
    } else {
      highlighted = escapeHtml(code);
    }

    const langLabel = lang || 'text';
    return `<div class="md-code-block"${lineAttr} data-code-lang="${escapeHtml(langLabel)}"><div class="md-code-header"><span>${escapeHtml(langLabel)}</span><button type="button" class="md-code-copy">Copy</button></div><pre><code class="hljs language-${escapeHtml(langLabel)}">${highlighted}</code></pre></div>\n`;
  };

  const origImage =
    md.renderer.rules.image ||
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const src = token.attrGet('src') || '';
    if (src && !/^(https?:|data:|blob:|\/api\/)/i.test(src)) {
      token.attrSet('src', assetUrl(env.tabId || '', src));
    }
    token.attrSet('loading', 'lazy');
    return origImage(tokens, idx, options, env, self);
  };

  const origLinkOpen =
    md.renderer.rules.link_open ||
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const href = token.attrGet('href') || '';
    if (/^(https?:|mailto:)/i.test(href)) {
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
    } else if (href.startsWith('#')) {
      token.attrSet('data-anchor', href.slice(1));
    } else if (href) {
      token.attrSet('data-local-href', href);
    }
    return origLinkOpen(tokens, idx, options, env, self);
  };

  return md;
}

const sharedDocMd = createDocumentRenderer();

export function renderMarkdownDocument(rawText, { tabId = '' } = {}) {
  const { frontmatter, body } = extractFrontmatter(rawText);
  const env = {
    tabId,
    headings: [],
    slugCounts: new Map(),
    mermaidBlocks: [],
  };

  const renderedBody = sharedDocMd.render(body, env);
  let frontmatterHtml = '';
  if (frontmatter !== null) {
    frontmatterHtml = `<details class="md-frontmatter" data-line="0"><summary>Frontmatter (YAML)</summary><pre>${escapeHtml(frontmatter)}</pre></details>\n`;
  }

  return {
    html: sanitizeHtml(frontmatterHtml + renderedBody, tabId),
    headings: env.headings,
    mermaidBlocks: env.mermaidBlocks,
  };
}

// ============================================================================
// Small Markdown fragment renderer (used by Live Preview table widgets)
// ============================================================================
const tableMd = new MarkdownIt({ html: false, linkify: true });
tableMd.use(mathPlugin);
{
  const origImg =
    tableMd.renderer.rules.image ||
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  tableMd.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const src = token.attrGet('src') || '';
    if (src && !/^(https?:|data:|blob:|\/api\/)/i.test(src)) {
      token.attrSet('src', assetUrl(env?.tabId || '', src));
    }
    return origImg(tokens, idx, options, env, self);
  };
  const origLink =
    tableMd.renderer.rules.link_open ||
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  tableMd.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const href = token.attrGet('href') || '';
    if (href) {
      token.attrSet('data-lp-href', href);
      token.attrSet('title', `⌘/Ctrl + Click to open: ${href}`);
    }
    return origLink(tokens, idx, options, env, self);
  };
}

export function renderTableHtml(tableMarkdown, tabId = '') {
  return sanitizeHtml(tableMd.render(tableMarkdown, { tabId }), tabId);
}

// ============================================================================
// True LCS Line Diff (for Conflict Diff Modal — zero deps)
// ============================================================================
export function computeLineDiff(diskText, localText, context = 3) {
  const a = diskText === '' ? [] : diskText.split(/\r?\n/);
  const b = localText === '' ? [] : localText.split(/\r?\n/);

  // Trim common prefix & suffix for O((M+N)*D) speed on large docs
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  const ops = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'eq', lineA: i + 1, lineB: i + 1, text: a[i] });
  }

  // DP LCS when middle slice is reasonable (<= 1200x1200), fallback to clean block swap otherwise
  if (midA.length * midB.length <= 1_440_000) {
    const m = midA.length;
    const n = midB.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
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
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'eq', lineA: prefix + i + 1, lineB: prefix + j + 1, text: midA[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ type: 'del', lineA: prefix + i + 1, lineB: null, text: midA[i] });
        i++;
      } else {
        ops.push({ type: 'add', lineA: null, lineB: prefix + j + 1, text: midB[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: 'del', lineA: prefix + i + 1, lineB: null, text: midA[i] });
      i++;
    }
    while (j < n) {
      ops.push({ type: 'add', lineA: null, lineB: prefix + j + 1, text: midB[j] });
      j++;
    }
  } else {
    for (let i = 0; i < midA.length; i++) {
      ops.push({ type: 'del', lineA: prefix + i + 1, lineB: null, text: midA[i] });
    }
    for (let j = 0; j < midB.length; j++) {
      ops.push({ type: 'add', lineA: null, lineB: prefix + j + 1, text: midB[j] });
    }
  }

  for (let i = 0; i < suffix; i++) {
    const ai = a.length - suffix + i;
    const bi = b.length - suffix + i;
    ops.push({ type: 'eq', lineA: ai + 1, lineB: bi + 1, text: a[ai] });
  }

  // Collapse long unchanged spans outside ±context
  const visible = new Uint8Array(ops.length);
  let additions = 0;
  let deletions = 0;
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== 'eq') {
      if (ops[idx].type === 'add') additions++;
      else deletions++;
      const lo = Math.max(0, idx - context);
      const hi = Math.min(ops.length - 1, idx + context);
      for (let k = lo; k <= hi; k++) visible[k] = 1;
    }
  }

  const rows = [];
  let idx = 0;
  while (idx < ops.length) {
    if (visible[idx]) {
      rows.push(ops[idx]);
      idx++;
    } else {
      let end = idx;
      while (end < ops.length && !visible[end]) end++;
      rows.push({ type: 'skip', count: end - idx });
      idx = end;
    }
  }

  return { rows, additions, deletions };
}

// ============================================================================
// Serialized, Lazy-loaded Mermaid renderer with SVG cache & unique ID cloning
// ============================================================================
let mermaidPromise = null;
let lastMermaidTheme = null;
let mermaidSeq = 0;
let mermaidRenderQueue = Promise.resolve();
const mermaidSvgCache = new Map();

export function getCachedMermaidSvg(code, theme) {
  return mermaidSvgCache.get(`${theme}::${code}`) || null;
}

/**
 * Rewrite root Mermaid SVG id references before cloning into another DOM slot
 * (e.g. two identical diagrams or the zoom modal) so `url(#...)` never collides.
 */
export function cloneSvgWithUniqueIds(svg) {
  const uniq = `c${++mermaidSeq}`;
  return svg.replace(/mmd-(\d+)/g, `mmd-$1-${uniq}`);
}

async function getMermaid(theme) {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid')
      .then((m) => m.default || m)
      .catch((err) => {
        mermaidPromise = null;
        throw err;
      });
  }
  const mermaid = await mermaidPromise;
  const mTheme = theme === 'dark' ? 'dark' : 'default';
  if (lastMermaidTheme !== mTheme) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: mTheme,
      fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
    });
    lastMermaidTheme = mTheme;
  }
  return mermaid;
}

export function renderMermaidSvg(code, theme) {
  const key = `${theme}::${code}`;
  if (mermaidSvgCache.has(key)) {
    return Promise.resolve(mermaidSvgCache.get(key));
  }

  const task = mermaidRenderQueue
    .catch(() => {})
    .then(async () => {
      if (mermaidSvgCache.has(key)) return mermaidSvgCache.get(key);
      const mermaid = await getMermaid(theme);
      const id = `mmd-${++mermaidSeq}`;
      try {
        const { svg } = await mermaid.render(id, code);
        const cleanSvg = sanitizeSvg(svg);
        if (mermaidSvgCache.size > 120) {
          const firstKey = mermaidSvgCache.keys().next().value;
          mermaidSvgCache.delete(firstKey);
        }
        mermaidSvgCache.set(key, cleanSvg);
        return cleanSvg;
      } finally {
        // Mermaid v11 can leave orphan error wrapper nodes attached to document.body
        if (typeof document !== 'undefined') {
          document.getElementById(`d${id}`)?.remove();
          document.getElementById(id)?.remove();
        }
      }
    });

  mermaidRenderQueue = task.catch(() => {});
  return task;
}

export async function hydrateMermaidBlocks(container, mermaidBlocks, theme, onZoom, onComplete) {
  if (!mermaidBlocks || mermaidBlocks.length === 0) return;
  const nodes = container.querySelectorAll('.mermaid-block[data-mermaid-idx]');
  for (const el of nodes) {
    const idx = Number(el.getAttribute('data-mermaid-idx'));
    const code = mermaidBlocks[idx];
    if (!code) continue;
    try {
      const rawSvg = await renderMermaidSvg(code, theme);
      if (!el.isConnected) continue;
      const mountedSvg = cloneSvgWithUniqueIds(rawSvg);
      el.innerHTML = `<div class="mermaid-toolbar"><button type="button" class="md-code-copy mmd-zoom" title="Zoom fullscreen">Zoom</button><button type="button" class="md-code-copy mmd-copy" title="Copy Mermaid source">Source</button></div><div class="mermaid-svg-host" title="Click to zoom">${mountedSvg}</div>`;
      const openZoom = (e) => {
        e.stopPropagation();
        if (onZoom) onZoom(cloneSvgWithUniqueIds(rawSvg));
      };
      el.querySelector('.mmd-zoom')?.addEventListener('click', openZoom);
      el.querySelector('.mermaid-svg-host')?.addEventListener('click', openZoom);
      el.querySelector('.mmd-copy')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const btn = e.currentTarget;
        try {
          await navigator.clipboard.writeText(code);
          btn.textContent = 'Copied';
        } catch {
          btn.textContent = 'Failed';
        }
        setTimeout(() => {
          btn.textContent = 'Source';
        }, 1200);
      });
    } catch (err) {
      if (!el.isConnected) continue;
      el.innerHTML = `<div class="mermaid-error">Mermaid render error:\n${escapeHtml(err?.message || String(err))}\n\n${escapeHtml(code)}</div>`;
    }
  }
  onComplete?.();
}
