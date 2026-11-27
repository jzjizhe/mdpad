# mdpad

**Fast, CLI-launched, offline-bundled Markdown reader & source-preserving web editor with zero `git diff` pollution.**

Launch any local or remote Markdown file straight from your terminal (`md path/to/file.md`) and read or edit it in your browser with Read, Live Preview (Typora/Obsidian-style), and Split views—while every untouched byte, line ending, and UTF-8 BOM stays intact on disk.

---

## Key Features

- **Zero `git diff` pollution**: Built directly on CodeMirror 6's raw text buffer (never AST-to-Markdown re-serialization). Preserves untouched lines byte-for-byte, UTF-8 BOM, CRLF/LF and mixed-EOL files (via Patience-LIS + DP LCS alignment), file permissions (`0600` safe atomic writes), and symlink chains.
- **Three seamless views**: **Read** (clean typography + clickable task checkboxes), **Live Preview** (inline Markdown rendering, KaTeX math, tables, images, Mermaid blocks), and **Split** (cached scroll-synced editor + preview).
- **Rich technical Markdown**: GFM tables & alerts (`[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`), YAML frontmatter, syntax-highlighted code blocks, KaTeX math (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`), and lazy-loaded Mermaid diagrams with zoom modal.
- **Safe concurrent editing**: Optimistic concurrency via `baseHash`, per-save `saveId` idempotency with auto-retry, live `fs.watch` + WebSocket multi-window sync, visual LCS conflict diff modal, and optional VS Code-style `Auto-save (1.2s idle)`.
- **Themes & ergonomics**: `Auto`, `Light`, `Winter` (inspired by VS Code *Winter is Coming (Light)*), and `Dark` themes; adjustable font size & reading measure; instant TOC outline; quick-open recent files; drag-and-drop image/file insertion; macOS-safe shortcuts.
- **Offline & remote-friendly**: All assets bundled locally via Vite with gzip compression, lazy-loaded Mermaid chunks, strict loopback `Host`/`Origin` + CSRF checks, and clean `Connection: close` semantics over SSH or Rex port forwarding.

---

## Quick Start

### Requirements
- **Node.js >= 20**

### Install & Build

```bash
git clone https://github.com/jzjizhe/mdpad.git
cd mdpad
npm install
npm run build
```

Symlink the `md` CLI onto your `PATH`:

```bash
mkdir -p ~/.local/bin
ln -sf "$(pwd)/bin/md" ~/.local/bin/md
```

*(Make sure `~/.local/bin` is on your `PATH`, or run `npm link`.)*

---

## CLI Usage

```bash
md report.md              # Open a single file (starts background daemon automatically)
md a.md b.md              # Open multiple files as tabs
md                        # Open browser to active/recent tabs
md status                 # Show daemon status, browser connections & open tabs
md stop                   # Stop the background daemon
md restart                # Restart the background daemon
md --port 4200 doc.md     # Run on a custom port (or set $MD_PORT)
md --no-open doc.md       # Register tab and print URL without launching browser
```

### Remote Server / Container Port Forwarding

When running `mdpad` on a remote Linux host or dev container, forward port `4193` once from your local machine:

- **SSH tunnel**: `ssh -L 4193:127.0.0.1:4193 <user>@<host>`
- **Rex**: `Forward Port…` → `4193 -> 127.0.0.1:4193` (when running inside Rex, `md` also auto-opens the URL on your local browser).

Then open `http://127.0.0.1:4193` in your browser.

---

## Keyboard Shortcuts (macOS-Browser Safe)

| Shortcut | Action |
| :--- | :--- |
| `⌥1` / `⌥2` / `⌥3` | Switch **Read** / **Live** / **Split** view |
| `⌘E` (or `E` in Read mode) | Toggle Read ↔ Edit |
| `⌘S` | Save to disk (enable `Auto-save` in `Aa` menu) |
| `⌘B` / `⌘I` / `⌘K` / `⌘⇧E` | Bold / Italic / Link / Inline code |
| `⌘↵` | Toggle task checkbox on current line |
| `⌥⇧F` | Format Markdown table under cursor (only touches that table) |
| `⌘F` | Find in document |
| `⌘\` | Toggle Table of Contents sidebar |
| `⌘P` | Quick Open / Recent files |
| `⌘/` | Show keyboard shortcuts reference |

*(Use `Ctrl` in place of `⌘` and `Alt` in place of `⌥` on Linux/Windows.)*

---

## Architecture

- **`bin/md` & `bin/md-cli.mjs`**: Lightweight CLI launcher that manages the per-user background HTTP/WebSocket daemon (`127.0.0.1:4193`).
- **`server/server.mjs`**: Localhost-only HTTP + WebSocket server with strict `Host`/`Origin` + `X-MD-Client` CSRF guards, RFC 9110 gzip negotiation, static bundle serving, and sandboxed local image/asset streaming.
- **`server/file-store.mjs`**: Atomic file store with per-target serialization, POSIX component-by-component symlink resolution, `saveId` retry idempotency, Patience-LIS mixed-EOL preservation, strict UTF-8 validation, and debounced `fs.watch`.
- **`web/`**: Vanilla JS + CodeMirror 6 + `markdown-it` + KaTeX + highlight.js + DOMPurify + lazy Mermaid, bundled offline with Vite.

---

## Development & Testing

```bash
npm run build     # Build production frontend bundle into dist/
npm test          # Run end-to-end server, CLI, and frontend engine tests
npm run dev       # Start Vite dev server (proxies /api and /ws to local daemon)
```

---

## License

[MIT](./LICENSE)
