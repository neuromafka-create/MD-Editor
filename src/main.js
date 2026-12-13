import './style.css';
import 'highlight.js/styles/github-dark.css';
import { marked } from 'marked';
import hljs from 'highlight.js';
import { version as appVersion } from '../package.json';
import { markdownToDocxBytes } from './exportDocx.js';
import {
  initInterfaceSettingsDialog,
  isCodeWrapEnabled,
  toggleCodeWrap
} from './interfaceSettings.js';
import { initToolbarCustomization } from './toolbarLayout.js';
import { initUpdateDialog } from './appUpdater.js';
import { extractHeadings, insertOrUpdateToc, findTocRange } from './toc.js';
import { isWrappedByMarker, toggleInlineMarker } from './inlineFormat.mjs';
import { computeScrollToReveal, matchOrdinal, nthIndexOf } from './scrollReveal.mjs';
import { wrapCodeBlock } from './codeFence.mjs';
import {
  blankMarkdownTable,
  delimitersFromChoice,
  placeMarkdownBlock,
  textToMarkdownTable
} from './markdownTable.mjs';

marked.use({
  extensions: [{
    name: 'highlight',
    level: 'inline',
    start(src) { return src.indexOf('=='); },
    tokenizer(src) {
      const match = src.match(/^==([^=]+)==/);
      if (match) {
        return {
          type: 'highlight',
          raw: match[0],
          tokens: this.lexer.inlineTokens(match[1])
        };
      }
    },
    renderer(token) {
      return `<mark>${this.parser.parseInline(token.tokens)}</mark>`;
    }
  }],
  renderer: {
    code({ text, lang }) {
      const language = lang?.trim().split(/\s+/)[0] || '';
      let highlighted;
      if (language && hljs.getLanguage(language)) {
        highlighted = hljs.highlight(text, { language }).value;
      } else {
        highlighted = hljs.highlightAuto(text).value;
      }
      return `<pre><code class="language-${language}">${highlighted}</code></pre>`;
    }
  }
});

const DEFAULT_CONTENT = '# Заголовок\n\nНачните писать...';
const DEFAULT_TITLE = 'Новый';
const MAX_HISTORY = 100;
const SESSION_KEY = 'md-editor-session';
const AUTOSAVE_INTERVAL = 3000;

/** @type {{ id: string, title: string, content: string, dirty: boolean, filePath: string|null, fileHandle: FileSystemFileHandle|null, history: object[], redoStack: object[], selectionStart: number, selectionEnd: number, scrollTop: number }[]} */
let tabs = [];
let activeTabId = null;
let autosaveTimer = null;
const tabUsageOrder = [];

function trackTabUsage(id) {
  const idx = tabUsageOrder.indexOf(id);
  if (idx !== -1) tabUsageOrder.splice(idx, 1);
  tabUsageOrder.push(id);
}

const MARKDOWN_ACCEPT = {
  'text/markdown': ['.md', '.markdown', '.mdown'],
  'text/plain': ['.txt']
};

function createTabId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function getActiveTab() {
  return tabs.find((tab) => tab.id === activeTabId) || null;
}

function createTabState(content = DEFAULT_CONTENT, title = DEFAULT_TITLE) {
  return {
    id: createTabId(),
    title,
    content,
    dirty: false,
    filePath: null,
    fileHandle: null,
    history: [],
    redoStack: [],
    selectionStart: 0,
    selectionEnd: 0,
    scrollTop: 0
  };
}

/* ——— Session autosave / restore ——— */
function saveSession() {
  const serializable = tabs.map((tab) => ({
    id: tab.id,
    title: tab.title,
    content: tab.content,
    dirty: tab.dirty,
    filePath: tab.filePath,
    selectionStart: tab.selectionStart,
    selectionEnd: tab.selectionEnd,
    scrollTop: tab.scrollTop
  }));
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ tabs: serializable, activeTabId }));
  } catch {
    // localStorage full — silently ignore
  }
}

function restoreSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return false;
    const data = JSON.parse(raw);
    if (!data?.tabs?.length) return false;

    tabs = data.tabs.map((saved) => {
      const tab = createTabState(saved.content, saved.title);
      tab.id = saved.id;
      tab.dirty = saved.dirty;
      tab.filePath = saved.filePath;
      tab.selectionStart = saved.selectionStart || 0;
      tab.selectionEnd = saved.selectionEnd || 0;
      tab.scrollTop = saved.scrollTop || 0;
      ensureHistorySeed(tab, tab.content);
      return tab;
    });
    activeTabId = data.activeTabId || tabs[0]?.id || null;
    return true;
  } catch {
    return false;
  }
}

function scheduleAutosave() {
  if (autosaveTimer) clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    const markdownInput = document.getElementById('markdownInput');
    if (markdownInput) persistActiveTabFromEditor(markdownInput);
    saveSession();
  }, AUTOSAVE_INTERVAL);
}

function isTauriRuntime() {
  return Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
}

async function tauriInvoke(command, args = {}) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(command, args);
}

function basename(pathOrName) {
  if (!pathOrName) return DEFAULT_TITLE;
  const parts = String(pathOrName).split(/[/\\]/);
  return parts[parts.length - 1] || DEFAULT_TITLE;
}

/** Case-insensitive path compare (Windows Explorer / CLI). */
function pathsEqual(a, b) {
  if (!a || !b) return false;
  const norm = (p) => String(p).replace(/\//g, '\\').replace(/^\\\\\?\\/, '').toLowerCase();
  return norm(a) === norm(b);
}

function isPristineDefaultTab(tab) {
  return Boolean(
    tab
    && !tab.dirty
    && !tab.filePath
    && !tab.fileHandle
    && tab.title === DEFAULT_TITLE
    && tab.content === DEFAULT_CONTENT
  );
}

/**
 * Open a markdown file by absolute path (Explorer / single-instance / CLI).
 * Activates an existing tab if the same path is already open.
 */
async function openMarkdownFilePath(path) {
  if (!path || !isTauriRuntime()) return null;

  const existing = tabs.find((tab) => tab.filePath && pathsEqual(tab.filePath, path));
  if (existing) {
    activateTab(existing.id);
    trackTabUsage(existing.id);
    return existing;
  }

  const result = await tauriInvoke('read_markdown_path', { path });
  if (!result?.path) return null;

  // Drop a single empty welcome tab so Explorer open feels natural
  if (tabs.length === 1 && isPristineDefaultTab(tabs[0])) {
    tabs = [];
    activeTabId = null;
  }

  return openNewTab(result.content, basename(result.path), {
    dirty: false,
    filePath: result.path,
    fileHandle: null
  });
}

async function openMarkdownFilePaths(paths) {
  if (!Array.isArray(paths) || !paths.length) return;
  for (const path of paths) {
    try {
      await openMarkdownFilePath(path);
    } catch (error) {
      console.warn('Failed to open file from shell', path, error);
      reportFileError(`Не удалось открыть файл:\n${path}`, error);
    }
  }
  saveSession();
}

/**
 * Handle files passed from Explorer on cold start and via single-instance.
 * Must run after session restore / default tab creation.
 */
async function initShellFileOpen() {
  if (!isTauriRuntime()) return;

  // Listen first so second-instance events during startup are not missed
  try {
    const { listen } = await import('@tauri-apps/api/event');
    await listen('cli-open-files', (event) => {
      const paths = event?.payload;
      if (Array.isArray(paths) && paths.length) {
        void openMarkdownFilePaths(paths);
      }
    });
  } catch (error) {
    console.warn('cli-open-files listener failed', error);
  }

  const collected = [];
  try {
    const cli = await tauriInvoke('get_cli_file_paths');
    if (Array.isArray(cli)) collected.push(...cli);
  } catch (error) {
    console.warn('get_cli_file_paths failed', error);
  }
  try {
    const pending = await tauriInvoke('take_pending_open_paths');
    if (Array.isArray(pending)) collected.push(...pending);
  } catch (error) {
    console.warn('take_pending_open_paths failed', error);
  }

  // De-dupe case-insensitively
  const unique = [];
  for (const path of collected) {
    if (!unique.some((p) => pathsEqual(p, path))) unique.push(path);
  }
  if (unique.length) {
    await openMarkdownFilePaths(unique);
  }
}

function defaultMarkdownName(tab) {
  if (tab?.title && tab.title !== DEFAULT_TITLE) return tab.title.endsWith('.md') ? tab.title : `${tab.title}.md`;
  return 'document.md';
}

async function ensureFileHandlePermission(handle, mode = 'readwrite') {
  if (!handle?.queryPermission || !handle?.requestPermission) return true;
  const options = { mode };
  if ((await handle.queryPermission(options)) === 'granted') return true;
  return (await handle.requestPermission(options)) === 'granted';
}

async function writeToFileHandle(handle, content) {
  const permitted = await ensureFileHandlePermission(handle, 'readwrite');
  if (!permitted) {
    throw new Error('Нет разрешения на запись в файл');
  }
  const writable = await handle.createWritable();
  await writable.write(content);
  await writable.close();
}

function markTabSaved(tab, { title, filePath, fileHandle } = {}) {
  if (!tab) return;
  tab.dirty = false;
  if (title) tab.title = title;
  if (filePath !== undefined) tab.filePath = filePath;
  if (fileHandle !== undefined) tab.fileHandle = fileHandle;
  renderTabs();
  updateTitle();
  saveSession();
}

function reportFileError(action, error) {
  console.error(action, error);
  const message = error?.message || String(error);
  window.alert(`${action}: ${message}`);
}

/**
 * CommonMark requires angle brackets for destinations with spaces.
 * Wrap local image paths so `![](Screenshot 2026-07-21.png)` becomes an <img>.
 */
function normalizeMarkdownImagePaths(markdown) {
  return String(markdown || '').replace(
    /!\[([^\]]*)\]\((<[^>\n]+>|[^)\n]+)\)/g,
    (full, alt, destRaw) => {
      const dest = String(destRaw || '').trim();
      if (!dest || dest.startsWith('<')) return full;
      if (/^(?:https?:|data:|blob:|asset:)/i.test(dest)) return full;
      if (!/\s/.test(dest)) return full;
      return `![${alt}](<${dest}>)`;
    }
  );
}

function renderPreview(markdownInput, previewOutput) {
  const content = markdownInput.value || '';
  previewOutput.innerHTML = marked.parse(normalizeMarkdownImagePaths(content));
  applyHeadingAnchors(previewOutput, content);
  addCopyButtonsToCodeBlocks(previewOutput);
  addCopyButtonsToTables(previewOutput);
  enhancePreviewTocLinks(previewOutput);
  void resolvePreviewImages(previewOutput);
}

/** Remote / already-inlined sources that do not need local FS resolution. */
function isRemoteOrInlineImageSrc(src) {
  if (!src) return true;
  // data/blob already displayable
  if (/^(?:data:|blob:)/i.test(src)) return true;
  // Broken Tauri asset-protocol URLs must be re-resolved via IPC
  if (isTauriAssetUrl(src)) return false;
  // Ordinary http(s)
  if (/^https?:\/\//i.test(src)) return true;
  if (/^(?:tauri:)/i.test(src)) return true;
  return false;
}

function isTauriAssetUrl(src) {
  return /^https?:\/\/asset\.localhost\//i.test(src) || /^asset:/i.test(src);
}

function pathDirname(filePath) {
  if (!filePath) return null;
  const normalized = String(filePath).replace(/[/\\]+$/, '');
  const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (idx < 0) return null;
  const dir = normalized.slice(0, idx);
  // "C:\file.md" → "C:\"
  if (/^[a-zA-Z]:$/i.test(dir)) return `${dir}\\`;
  return dir || null;
}

function isWindowsPathContext(path) {
  return /^[a-zA-Z]:/i.test(path) || path.startsWith('\\\\') || path.includes('\\');
}

function isAbsoluteLocalPath(path) {
  const value = String(path || '');
  return /^[a-zA-Z]:[\\/]/.test(value)
    || value.startsWith('\\\\')
    || (value.startsWith('/') && !/^\/\/[^/]/.test(value));
}

/**
 * marked / HTML / convertFileSrc often percent-encode paths (spaces → %20 → %2520).
 * Decode until stable (max 3 passes).
 */
function decodeFsPath(path) {
  if (!path) return path;
  let result = String(path);
  for (let i = 0; i < 3; i += 1) {
    if (!/%[0-9A-Fa-f]{2}/.test(result)) break;
    try {
      const next = decodeURIComponent(result);
      if (next === result) break;
      result = next;
    } catch {
      break;
    }
  }
  return result;
}

/** Recover filesystem path from http://asset.localhost/C%3A%5C... or asset://... */
function pathFromTauriAssetUrl(src) {
  try {
    const normalized = String(src)
      .replace(/^asset:\/\/(?:localhost)?\/?/i, 'http://asset.localhost/')
      .replace(/^asset:/i, 'http://asset.localhost/');
    const parsed = new URL(normalized);
    // encodeURIComponent(fullPath) puts everything in pathname
    let encoded = parsed.pathname || '';
    if (encoded.startsWith('/')) encoded = encoded.slice(1);
    // Prefer raw href tail if pathname over-decoded oddly
    if (!encoded && parsed.href.includes('asset.localhost/')) {
      encoded = parsed.href.split('asset.localhost/')[1] || '';
    }
    let path = decodeFsPath(encoded);
    // Windows drive paths may arrive as C:/... after URL parsing
    if (/^[a-zA-Z]:\//.test(path)) {
      path = path.replace(/\//g, '\\');
    }
    return path || null;
  } catch {
    return null;
  }
}

function fileUrlToPath(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:') return null;
    let pathname = decodeFsPath(parsed.pathname || '');
    // Windows: /C:/Users/... → C:\Users\...
    if (/^\/[a-zA-Z]:/.test(pathname)) {
      pathname = pathname.slice(1).replace(/\//g, '\\');
    }
    return pathname;
  } catch {
    return null;
  }
}

function joinBaseAndRelative(baseDir, relativePath) {
  const isWin = isWindowsPathContext(baseDir);
  const sep = isWin ? '\\' : '/';
  const parts = isWin
    ? baseDir.replace(/[/\\]+$/, '').split(/[/\\]/).filter(Boolean)
    : baseDir.replace(/\/+$/, '').split('/').filter(Boolean);

  for (const segment of relativePath.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (isWin) {
        if (parts.length > 1) parts.pop();
      } else if (parts.length > 0) {
        parts.pop();
      }
      continue;
    }
    // Decode each segment: Screenshot%202026... → Screenshot 2026...
    parts.push(decodeFsPath(segment));
  }

  if (isWin) return parts.join(sep);
  return `/${parts.join('/')}`;
}

function resolveLocalImagePath(baseDir, src) {
  if (!src) return null;
  const raw = String(src).trim();
  if (!raw) return null;

  if (isTauriAssetUrl(raw)) {
    return pathFromTauriAssetUrl(raw);
  }

  if (/^file:/i.test(raw)) {
    return fileUrlToPath(raw);
  }

  // Prefer attribute value; if browser already resolved to page origin, strip it
  let candidate = raw;
  try {
    if (/^https?:\/\//i.test(raw) && !isTauriAssetUrl(raw)) {
      const pageOrigin = typeof location !== 'undefined' ? location.origin : '';
      if (pageOrigin && raw.startsWith(pageOrigin + '/')) {
        candidate = decodeFsPath(raw.slice(pageOrigin.length + 1));
      } else {
        return null;
      }
    }
  } catch {
    // ignore
  }

  const trimmed = decodeFsPath(candidate);
  if (!trimmed) return null;

  if (isAbsoluteLocalPath(trimmed)) {
    if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
      return trimmed.replace(/\//g, '\\');
    }
    return trimmed;
  }

  // Relative path needs the open document directory
  if (!baseDir) return null;
  return joinBaseAndRelative(baseDir, trimmed);
}

/** @type {Map<string, string>} absolute path → data URL */
const localImageDataUrlCache = new Map();
/** @type {Map<string, Promise<string>>} in-flight loads */
const localImageDataUrlPending = new Map();

async function loadLocalImageDataUrl(absolutePath) {
  if (localImageDataUrlCache.has(absolutePath)) {
    return localImageDataUrlCache.get(absolutePath);
  }
  if (localImageDataUrlPending.has(absolutePath)) {
    return localImageDataUrlPending.get(absolutePath);
  }

  const pending = tauriInvoke('read_local_image_data_url', { path: absolutePath })
    .then((dataUrl) => {
      localImageDataUrlCache.set(absolutePath, dataUrl);
      localImageDataUrlPending.delete(absolutePath);
      return dataUrl;
    })
    .catch((error) => {
      localImageDataUrlPending.delete(absolutePath);
      throw error;
    });

  localImageDataUrlPending.set(absolutePath, pending);
  return pending;
}

/**
 * Load local / relative images into the preview via Rust (data URL).
 * Never uses convertFileSrc / asset.localhost (broken with %20 → %2520 on Windows).
 * Relative paths resolve against the active tab's open .md file directory.
 */
async function resolvePreviewImages(previewOutput) {
  if (!previewOutput || !isTauriRuntime()) return;

  const tab = getActiveTab();
  const baseDir = pathDirname(tab?.filePath);
  const images = [...previewOutput.querySelectorAll('img[src]')];
  if (!images.length) return;

  const generation = previewOutput.dataset.imgResolveGen
    ? Number(previewOutput.dataset.imgResolveGen) + 1
    : 1;
  previewOutput.dataset.imgResolveGen = String(generation);

  await Promise.all(images.map(async (img) => {
    if (!img.isConnected) return;
    if (Number(previewOutput.dataset.imgResolveGen) !== generation) return;

    // getAttribute keeps the raw markdown path; .src may already be resolved/encoded
    const original = img.getAttribute('src') || img.getAttribute('data-local-src') || '';
    if (!original || isRemoteOrInlineImageSrc(original)) return;

    const absolute = resolveLocalImagePath(baseDir, original);
    if (!absolute) {
      img.title = baseDir
        ? `Не удалось разрешить путь: ${decodeFsPath(original)}`
        : 'Откройте .md файл с диска (Файл → Открыть), чтобы показывать локальные изображения';
      return;
    }

    img.dataset.localSrc = original;
    img.dataset.localPath = absolute;

    try {
      const dataUrl = await loadLocalImageDataUrl(absolute);
      if (!img.isConnected) return;
      if (Number(previewOutput.dataset.imgResolveGen) !== generation) return;
      img.src = dataUrl;
      img.removeAttribute('title');
    } catch (error) {
      console.warn('Local image load failed', absolute, error);
      if (img.isConnected) {
        img.title = `Не удалось загрузить: ${absolute} (${error?.message || error})`;
      }
    }
  }));
}

function applyHeadingAnchors(previewOutput, markdown) {
  if (!previewOutput) return;
  const headingEls = previewOutput.querySelectorAll('h1, h2, h3, h4, h5, h6');
  const slugQueue = extractHeadings(markdown, { skipTocBlock: true }).map((item) => item.slug);
  let slugIndex = 0;

  headingEls.forEach((el) => {
    const text = (el.textContent || '').trim();
    if (text === 'Оглавление') {
      el.id = 'оглавление';
      return;
    }
    if (slugIndex < slugQueue.length) {
      el.id = slugQueue[slugIndex];
      slugIndex += 1;
    } else {
      el.id = text.toLowerCase().replace(/\s+/g, '-') || `heading-${slugIndex}`;
    }
  });
}

function enhancePreviewTocLinks(previewOutput) {
  if (!previewOutput) return;
  previewOutput.querySelectorAll('a[href^="#"]').forEach((anchor) => {
    anchor.addEventListener('click', (event) => {
      const href = anchor.getAttribute('href') || '';
      const id = decodeURIComponent(href.slice(1));
      if (!id) return;
      const target = previewOutput.querySelector(`#${CSS.escape(id)}`);
      if (!target) return;
      event.preventDefault();
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      target.classList.add('toc-target-flash');
      setTimeout(() => target.classList.remove('toc-target-flash'), 1200);
    });
  });
}

/* ——— In-app link viewer (Back returns to document without unloading the editor) ——— */
const linkViewerState = {
  stack: [],
  loadTimer: null,
  bound: false
};

function getLinkViewerEls() {
  return {
    root: document.getElementById('linkViewer'),
    frame: document.getElementById('linkViewerFrame'),
    urlEl: document.getElementById('linkViewerUrl'),
    fallback: document.getElementById('linkViewerFallback'),
    fallbackUrl: document.querySelector('.link-viewer-fallback-url')
  };
}

async function openUrlExternally(url) {
  if (!url) return false;
  if (/^(?:mailto:|tel:)/i.test(url)) {
    window.location.href = url;
    return true;
  }
  if (isTauriRuntime() && /^https?:\/\//i.test(url)) {
    try {
      await tauriInvoke('open_external_url', { url });
      return true;
    } catch (error) {
      console.warn('open_external_url failed', error);
    }
  }
  const opened = window.open(url, '_blank', 'noopener,noreferrer');
  return Boolean(opened);
}

function showLinkViewerFallback(url) {
  const { frame, fallback, fallbackUrl } = getLinkViewerEls();
  if (frame) {
    frame.hidden = true;
    try { frame.src = 'about:blank'; } catch { /* ignore */ }
  }
  if (fallback) fallback.hidden = false;
  if (fallbackUrl) fallbackUrl.textContent = url || '';
}

function loadLinkViewerUrl(url) {
  const { frame, urlEl, fallback } = getLinkViewerEls();
  if (urlEl) {
    urlEl.textContent = url;
    urlEl.title = url;
  }
  if (fallback) fallback.hidden = true;
  if (!frame) return;

  frame.hidden = false;
  if (linkViewerState.loadTimer) {
    clearTimeout(linkViewerState.loadTimer);
    linkViewerState.loadTimer = null;
  }

  // Non-http(s) schemes cannot load in iframe — offer external open UI
  if (!/^https?:\/\//i.test(url)) {
    showLinkViewerFallback(url);
    return;
  }

  let settled = false;
  const onLoad = () => {
    if (settled) return;
    settled = true;
    if (linkViewerState.loadTimer) {
      clearTimeout(linkViewerState.loadTimer);
      linkViewerState.loadTimer = null;
    }
    frame.removeEventListener('load', onLoad);
  };
  frame.addEventListener('load', onLoad);
  try {
    frame.src = url;
  } catch {
    showLinkViewerFallback(url);
    return;
  }

  // Many sites block embedding (X-Frame-Options / CSP). After a short wait,
  // if we still cannot read the frame document, show fallback with Back.
  linkViewerState.loadTimer = setTimeout(() => {
    linkViewerState.loadTimer = null;
    frame.removeEventListener('load', onLoad);
    try {
      const doc = frame.contentDocument;
      // Same-origin blank/error-ish
      if (!doc || !doc.location || doc.location.href === 'about:blank') {
        // still loading or blocked — keep iframe; user can use «В браузере»
        return;
      }
    } catch {
      // cross-origin: frame is likely showing content (or a browser block page)
    }
  }, 2500);
}

function openLinkViewer(url) {
  const resolved = String(url || '').trim();
  if (!resolved) return;
  const { root } = getLinkViewerEls();
  if (!root) {
    void openUrlExternally(resolved);
    return;
  }
  linkViewerState.stack.push(resolved);
  root.hidden = false;
  document.body.classList.add('link-viewer-open', 'modal-open');
  loadLinkViewerUrl(resolved);
  document.getElementById('linkViewerBack')?.focus?.();
}

function closeLinkViewer() {
  const { root, frame, fallback, urlEl } = getLinkViewerEls();
  linkViewerState.stack = [];
  if (linkViewerState.loadTimer) {
    clearTimeout(linkViewerState.loadTimer);
    linkViewerState.loadTimer = null;
  }
  if (frame) {
    try { frame.src = 'about:blank'; } catch { /* ignore */ }
    frame.hidden = false;
  }
  if (fallback) fallback.hidden = true;
  if (urlEl) {
    urlEl.textContent = '';
    urlEl.title = '';
  }
  if (root) root.hidden = true;
  document.body.classList.remove('link-viewer-open');
  if (!document.querySelector('.modal:not([hidden])')) {
    document.body.classList.remove('modal-open');
  }
}

function linkViewerBack() {
  if (linkViewerState.stack.length <= 1) {
    closeLinkViewer();
    return;
  }
  linkViewerState.stack.pop();
  const prev = linkViewerState.stack[linkViewerState.stack.length - 1];
  if (prev) loadLinkViewerUrl(prev);
  else closeLinkViewer();
}

function resolvePreviewLinkHref(href, anchor) {
  const raw = String(href || '').trim();
  if (!raw || raw.startsWith('#')) return null;
  if (/^(?:javascript:|data:)/i.test(raw)) return null;

  // Already absolute-ish
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw;

  try {
    return new URL(raw, window.location.href).href;
  } catch {
    return anchor?.href || raw;
  }
}

function initLinkViewer() {
  if (linkViewerState.bound) return;
  const { root } = getLinkViewerEls();
  if (!root) return;
  linkViewerState.bound = true;

  document.getElementById('linkViewerBack')?.addEventListener('click', () => linkViewerBack());
  document.getElementById('linkViewerClose')?.addEventListener('click', () => closeLinkViewer());
  document.getElementById('linkViewerFallbackBack')?.addEventListener('click', () => closeLinkViewer());

  const openExternal = () => {
    const url = linkViewerState.stack[linkViewerState.stack.length - 1];
    if (url) void openUrlExternally(url);
  };
  document.getElementById('linkViewerExternal')?.addEventListener('click', openExternal);
  document.getElementById('linkViewerFallbackOpen')?.addEventListener('click', openExternal);

  document.addEventListener('keydown', (event) => {
    if (root.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeLinkViewer();
    }
  });
}

/**
 * Handle clicks on non-anchor-hash links inside the preview so the editor
 * window is never navigated away (Tauri has no browser chrome / Back).
 */
function handlePreviewLinkClick(event, previewOutput) {
  const anchor = event.target.closest?.('a[href]');
  if (!(anchor instanceof HTMLAnchorElement)) return false;
  if (!previewOutput.contains(anchor)) return false;

  const hrefAttr = anchor.getAttribute('href') || '';
  if (!hrefAttr || hrefAttr.startsWith('#')) return false;

  // Modifier-click: let the user open in a real new tab when available
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button === 1) {
    event.preventDefault();
    const url = resolvePreviewLinkHref(hrefAttr, anchor);
    if (url) void openUrlExternally(url);
    return true;
  }

  event.preventDefault();
  event.stopPropagation();
  const url = resolvePreviewLinkHref(hrefAttr, anchor);
  if (url) openLinkViewer(url);
  return true;
}

function renderOutline(markdownInput) {
  const nav = document.getElementById('outlineNav');
  const empty = document.getElementById('outlineEmpty');
  if (!nav) return;

  const headings = extractHeadings(markdownInput?.value || '', { skipTocBlock: true });
  nav.innerHTML = '';

  if (!headings.length) {
    if (empty) empty.hidden = false;
    nav.hidden = true;
    return;
  }

  if (empty) empty.hidden = true;
  nav.hidden = false;

  const baseLevel = Math.min(...headings.map((item) => item.level));
  const fragment = document.createDocumentFragment();

  headings.forEach((item, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `outline-item outline-level-${item.level}`;
    button.dataset.lineIndex = String(item.lineIndex);
    button.dataset.charOffset = String(item.charOffset);
    button.dataset.slug = item.slug;
    button.dataset.index = String(index);
    button.style.setProperty('--outline-depth', String(item.level - baseLevel));
    button.title = item.text;

    const level = document.createElement('span');
    level.className = 'outline-item-level';
    level.textContent = `H${item.level}`;

    const label = document.createElement('span');
    label.className = 'outline-item-label';
    label.textContent = item.text;

    button.appendChild(level);
    button.appendChild(label);
    fragment.appendChild(button);
  });

  nav.appendChild(fragment);
  updateOutlineActive(markdownInput);
}

function updateOutlineActive(markdownInput) {
  const nav = document.getElementById('outlineNav');
  if (!nav || !markdownInput) return;

  const headings = extractHeadings(markdownInput.value || '', { skipTocBlock: true });
  if (!headings.length) return;

  const cursor = markdownInput.selectionStart ?? 0;
  let activeIndex = 0;
  for (let i = 0; i < headings.length; i += 1) {
    if (headings[i].charOffset <= cursor) activeIndex = i;
    else break;
  }

  nav.querySelectorAll('.outline-item').forEach((item, index) => {
    item.classList.toggle('is-active', index === activeIndex);
  });
}

function jumpToHeading(markdownInput, previewOutput, heading) {
  if (!markdownInput || !heading) return;

  const text = markdownInput.value || '';
  const lineStart = heading.charOffset;
  const lineEnd = text.indexOf('\n', lineStart);
  const end = lineEnd === -1 ? text.length : lineEnd;

  markdownInput.focus();
  markdownInput.setSelectionRange(lineStart, end);

  // Approximate line height used by editor
  const lineHeight = 22;
  const targetScroll = Math.max(0, heading.lineIndex * lineHeight - markdownInput.clientHeight / 3);
  markdownInput.scrollTop = targetScroll;

  const lineNumbers = document.getElementById('lineNumbers');
  if (lineNumbers) lineNumbers.scrollTop = markdownInput.scrollTop;

  updateLineNumbers(markdownInput);
  updateCursorPosition(markdownInput);
  updateFormatToolbar(markdownInput);
  updateOutlineActive(markdownInput);

  if (previewOutput && heading.slug) {
    const target = previewOutput.querySelector(`#${CSS.escape(heading.slug)}`);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      target.classList.add('toc-target-flash');
      setTimeout(() => target.classList.remove('toc-target-flash'), 1200);
    }
  }
}

function applyTocToDocument(markdownInput, previewOutput, { onlyUpdate = false } = {}) {
  if (!markdownInput) return;
  const current = markdownInput.value || '';
  const existing = findTocRange(current);

  if (onlyUpdate && !existing) {
    window.alert('Блок оглавления не найден. Сначала нажмите «Вставить».');
    return;
  }

  recordHistory(markdownInput);
  const result = insertOrUpdateToc(current);
  markdownInput.value = result.content;
  markdownInput.setSelectionRange(result.start, result.start);
  afterEdit(markdownInput, previewOutput);
  renderOutline(markdownInput);
  markdownInput.focus();
}

function setOutlineVisible(visible) {
  const layout = document.getElementById('editorLayout');
  const toggle = document.getElementById('outlineToggle');
  if (!layout) return;
  layout.classList.toggle('outline-collapsed', !visible);
  localStorage.setItem('md-editor-outline', visible ? '1' : '0');
  if (toggle) {
    toggle.classList.toggle('is-active', visible);
    toggle.setAttribute('aria-pressed', visible ? 'true' : 'false');
  }
}

const SPLIT_STORAGE_KEY = 'md-editor-split';
const SPLIT_MIN = 0.2;
const SPLIT_MAX = 0.8;
const SPLIT_DEFAULT = 0.5;

function clampSplitRatio(ratio) {
  const value = Number(ratio);
  if (!Number.isFinite(value)) return SPLIT_DEFAULT;
  return Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, value));
}

function isVerticalSplitLayout() {
  return window.matchMedia('(max-width: 960px)').matches;
}

function applySplitRatio(ratio) {
  const splitPanes = document.getElementById('splitPanes');
  const gutter = document.getElementById('splitGutter');
  if (!splitPanes) return;

  const safe = clampSplitRatio(ratio);
  const editorShare = safe;
  const previewShare = 1 - safe;

  splitPanes.style.setProperty('--split-editor', String(editorShare));
  splitPanes.style.setProperty('--split-preview', String(previewShare));

  if (gutter) {
    gutter.setAttribute('aria-valuenow', String(Math.round(safe * 100)));
    gutter.setAttribute(
      'aria-orientation',
      isVerticalSplitLayout() ? 'horizontal' : 'vertical'
    );
  }
}

function saveSplitRatio(ratio) {
  localStorage.setItem(SPLIT_STORAGE_KEY, String(clampSplitRatio(ratio)));
}

function loadSplitRatio() {
  return clampSplitRatio(localStorage.getItem(SPLIT_STORAGE_KEY) ?? SPLIT_DEFAULT);
}

function initSplitPane() {
  const splitPanes = document.getElementById('splitPanes');
  const gutter = document.getElementById('splitGutter');
  if (!splitPanes || !gutter) return;

  let ratio = loadSplitRatio();
  applySplitRatio(ratio);

  const stopDrag = (event) => {
    if (gutter.hasPointerCapture?.(event.pointerId)) {
      try {
        gutter.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
    }
    gutter.classList.remove('is-dragging');
    document.body.classList.remove('is-resizing-split');
    saveSplitRatio(ratio);
  };

  gutter.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();

    const vertical = isVerticalSplitLayout();
    const rect = splitPanes.getBoundingClientRect();
    const size = vertical ? rect.height : rect.width;
    if (size <= 0) return;

    const startPos = vertical ? event.clientY : event.clientX;
    const startRatio = ratio;

    gutter.classList.add('is-dragging');
    document.body.classList.add('is-resizing-split');
    gutter.setPointerCapture(event.pointerId);

    const onMove = (moveEvent) => {
      const currentPos = vertical ? moveEvent.clientY : moveEvent.clientX;
      const delta = currentPos - startPos;
      ratio = clampSplitRatio(startRatio + delta / size);
      applySplitRatio(ratio);
    };

    const onUp = (upEvent) => {
      gutter.removeEventListener('pointermove', onMove);
      gutter.removeEventListener('pointerup', onUp);
      gutter.removeEventListener('pointercancel', onUp);
      stopDrag(upEvent);
    };

    gutter.addEventListener('pointermove', onMove);
    gutter.addEventListener('pointerup', onUp);
    gutter.addEventListener('pointercancel', onUp);
  });

  gutter.addEventListener('dblclick', () => {
    ratio = SPLIT_DEFAULT;
    applySplitRatio(ratio);
    saveSplitRatio(ratio);
  });

  gutter.addEventListener('keydown', (event) => {
    const step = event.shiftKey ? 0.1 : 0.02;
    let next = ratio;
    const vertical = isVerticalSplitLayout();

    if (event.key === 'ArrowLeft' || (vertical && event.key === 'ArrowUp')) {
      next = ratio - step;
    } else if (event.key === 'ArrowRight' || (vertical && event.key === 'ArrowDown')) {
      next = ratio + step;
    } else if (event.key === 'Home') {
      next = SPLIT_MIN;
    } else if (event.key === 'End') {
      next = SPLIT_MAX;
    } else if (event.key === 'Enter' || event.key === ' ') {
      next = SPLIT_DEFAULT;
    } else {
      return;
    }

    event.preventDefault();
    ratio = clampSplitRatio(next);
    applySplitRatio(ratio);
    saveSplitRatio(ratio);
  });

  window.addEventListener('resize', () => {
    applySplitRatio(ratio);
  });
}

function addCopyButtonsToCodeBlocks(previewOutput) {
  if (!previewOutput) return;
  const wrapEnabled = isCodeWrapEnabled();
  const codeBlocks = previewOutput.querySelectorAll('pre');
  codeBlocks.forEach((pre) => {
    const code = pre.querySelector('code');
    if (code && !pre.querySelector('.code-lang-label')) {
      const cls = code.className || '';
      const match = cls.match(/language-(\S+)/);
      if (match) {
        const label = document.createElement('span');
        label.className = 'code-lang-label';
        label.textContent = match[1];
        pre.appendChild(label);
      }
    }
    if (!pre.querySelector('.code-block-actions')) {
      pre.classList.add('has-copy-button');
      const actions = document.createElement('div');
      actions.className = 'code-block-actions';

      const wrapButton = document.createElement('button');
      wrapButton.type = 'button';
      wrapButton.className = 'wrap-code-button';
      wrapButton.textContent = 'Wrap';
      wrapButton.title = wrapEnabled
        ? 'Отключить перенос строк'
        : 'Переносить длинные строки по ширине окна';
      wrapButton.setAttribute('aria-pressed', wrapEnabled ? 'true' : 'false');
      if (wrapEnabled) wrapButton.classList.add('is-active');
      actions.appendChild(wrapButton);

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'copy-code-button';
      button.textContent = 'Copy';
      button.title = 'Копировать код';
      actions.appendChild(button);

      pre.insertBefore(actions, pre.firstChild);
    }
  });
}

function addCopyButtonsToTables(previewOutput) {
  if (!previewOutput) return;
  const tables = previewOutput.querySelectorAll('table');
  tables.forEach((table) => {
    if (table.closest('.table-wrapper')) return;
    const div = document.createElement('div');
    div.className = 'table-wrapper';
    table.parentElement.insertBefore(div, table);
    div.appendChild(table);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-table-button';
    button.textContent = 'Copy';
    div.appendChild(button);
  });
}

async function copyTextToClipboard(text) {
  if (!text) return false;
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  document.body.appendChild(textarea);
  textarea.select();
  const success = document.execCommand('copy');
  document.body.removeChild(textarea);
  return success;
}

function updateTitle() {
  const tab = getActiveTab();
  const title = tab?.title || DEFAULT_TITLE;
  const dirtyMark = tab?.dirty ? ' •' : '';
  document.title = `MD Editor — ${title}${dirtyMark}`;
}

function applyTheme(theme, themeToggle) {
  document.body.setAttribute('data-theme', theme);
  localStorage.setItem('md-editor-theme', theme);
  if (themeToggle) {
    themeToggle.textContent = theme === 'light' ? 'Тёмная' : 'Светлая';
    themeToggle.title = theme === 'light' ? 'Включить тёмную тему' : 'Включить светлую тему';
  }
}

function snapshotEditor(markdownInput) {
  return {
    value: markdownInput.value,
    selectionStart: markdownInput.selectionStart,
    selectionEnd: markdownInput.selectionEnd
  };
}

function recordHistory(markdownInput) {
  const tab = getActiveTab();
  if (!tab) return;
  const state = snapshotEditor(markdownInput);
  const last = tab.history[tab.history.length - 1];
  if (!last || last.value !== state.value) {
    tab.history.push(state);
    if (tab.history.length > MAX_HISTORY) tab.history.shift();
  }
  tab.redoStack.length = 0;
}

function markDirty(markdownInput) {
  const tab = getActiveTab();
  if (!tab) return;
  tab.content = markdownInput.value;
  if (!tab.dirty) {
    tab.dirty = true;
    renderTabs();
    updateTitle();
  }
  scheduleAutosave();
}

function refreshEditorUi(markdownInput, previewOutput) {
  renderPreview(markdownInput, previewOutput);
  updateEditorStats(markdownInput);
  updateLineNumbers(markdownInput);
  updateCursorPosition(markdownInput);
  updateFormatToolbar(markdownInput);
  renderOutline(markdownInput);
}

function getLineBounds(text, pos) {
  const lineStart = text.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
  let lineEnd = text.indexOf('\n', pos);
  if (lineEnd === -1) lineEnd = text.length;
  return {
    lineStart,
    lineEnd,
    line: text.slice(lineStart, lineEnd)
  };
}

function isInsideCodeFence(text, pos) {
  let inFence = false;
  let offset = 0;
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineStart = offset;
    const lineEnd = offset + line.length;
    const trimmed = line.trimStart();
    const isFence = trimmed.startsWith('```') || trimmed.startsWith('~~~');

    if (isFence) {
      if (pos >= lineStart && pos <= lineEnd + (i < lines.length - 1 ? 1 : 0)) {
        return true;
      }
      inFence = !inFence;
    } else if (inFence && pos >= lineStart && pos <= lineEnd) {
      return true;
    }

    offset = lineEnd + 1;
  }

  return false;
}

function isWrappedByBold(text, start, end) {
  return isWrappedByMarker(text, start, end, '**') || isWrappedByMarker(text, start, end, '__');
}

function isWrappedByItalic(text, start, end) {
  // Prefer dedicated single-marker italics; avoid counting bold ** as italic
  if (isWrappedByMarker(text, start, end, '*') || isWrappedByMarker(text, start, end, '_')) {
    return true;
  }
  // Inside bold+italic ***text*** — still treat as italic-ish if * wrapping exists
  return false;
}

function isInsideInlineCode(text, start, end) {
  if (isInsideCodeFence(text, start)) return false;
  return isWrappedByMarker(text, start, end, '`', { singleLine: true });
}

function isInsideLinkOrImage(text, start, end) {
  // Match [label](url) or ![alt](url) spanning the caret/selection
  const windowStart = Math.max(0, start - 400);
  const windowEnd = Math.min(text.length, end + 400);
  const slice = text.slice(windowStart, windowEnd);
  const offset = windowStart;
  const pattern = /(!?\[[^\]]*]\([^)]*\))/g;
  let match = pattern.exec(slice);
  let image = false;
  let link = false;

  while (match) {
    const matchStart = offset + match.index;
    const matchEnd = matchStart + match[0].length;
    if (matchStart <= start && matchEnd >= end) {
      if (match[0].startsWith('!')) image = true;
      else link = true;
    }
    match = pattern.exec(slice);
  }

  return { link, image };
}

function detectActiveFormats(markdownInput) {
  const text = markdownInput.value || '';
  const start = markdownInput.selectionStart ?? 0;
  const end = markdownInput.selectionEnd ?? start;
  const caret = start;
  const { line } = getLineBounds(text, caret);

  const headingMatch = line.match(/^(#{1,6})\s+/);
  const heading = headingMatch ? headingMatch[1].length : 0;

  const unorderedList = /^\s*[-*+]\s+/.test(line);
  const orderedList = /^\s*\d+\.\s+/.test(line);
  const quote = /^\s*>\s?/.test(line);
  const hr = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line);
  const codeBlock = isInsideCodeFence(text, caret);

  const rangeStart = Math.min(start, end);
  const rangeEnd = Math.max(start, end);

  // For empty selection, treat a single caret position
  const probeEnd = rangeStart === rangeEnd ? rangeStart : rangeEnd;

  const bold = !codeBlock && isWrappedByBold(text, rangeStart, probeEnd);
  const italic = !codeBlock && isWrappedByItalic(text, rangeStart, probeEnd);
  const inlineCode = !codeBlock && isInsideInlineCode(text, rangeStart, probeEnd);
  const superscript = !codeBlock && isInsideHtmlTag(text, rangeStart, probeEnd, 'sup');
  const subscript = !codeBlock && isInsideHtmlTag(text, rangeStart, probeEnd, 'sub');
  const { link, image } = codeBlock
    ? { link: false, image: false }
    : isInsideLinkOrImage(text, rangeStart, probeEnd);

  return {
    bold,
    italic,
    inlineCode,
    superscript,
    subscript,
    heading,
    unorderedList: unorderedList && !orderedList,
    orderedList,
    quote,
    codeBlock,
    link,
    image,
    hr
  };
}

function setButtonActive(button, active) {
  if (!button) return;
  button.classList.toggle('is-active', Boolean(active));
  button.setAttribute('aria-pressed', active ? 'true' : 'false');
}

function updateFormatToolbar(markdownInput) {
  if (!markdownInput) return;
  const formats = detectActiveFormats(markdownInput);

  setButtonActive(document.getElementById('boldButton'), formats.bold);
  setButtonActive(document.getElementById('italicButton'), formats.italic);
  setButtonActive(document.getElementById('inlineCodeButton'), formats.inlineCode);
  setButtonActive(document.getElementById('superscriptButton'), formats.superscript);
  setButtonActive(document.getElementById('subscriptButton'), formats.subscript);
  setButtonActive(document.getElementById('heading1Button'), formats.heading === 1);
  setButtonActive(document.getElementById('heading2Button'), formats.heading === 2);
  setButtonActive(document.getElementById('heading3Button'), formats.heading === 3);
  setButtonActive(document.getElementById('heading4Button'), formats.heading === 4);
  setButtonActive(document.getElementById('unorderedListButton'), formats.unorderedList);
  setButtonActive(document.getElementById('orderedListButton'), formats.orderedList);
  setButtonActive(document.getElementById('quoteButton'), formats.quote);
  setButtonActive(document.getElementById('codeButton'), formats.codeBlock);
  setButtonActive(document.getElementById('hrButton'), formats.hr);
  setButtonActive(document.getElementById('linkButton'), formats.link);
  setButtonActive(document.getElementById('imageButton'), formats.image);
}

function restoreHistory(markdownInput, previewOutput, state) {
  markdownInput.value = state.value;
  markdownInput.setSelectionRange(state.selectionStart, state.selectionEnd);
  markDirty(markdownInput);
  refreshEditorUi(markdownInput, previewOutput);
  markdownInput.focus();
}

function undoEdit(markdownInput, previewOutput) {
  const tab = getActiveTab();
  if (!tab || tab.history.length < 2) return;
  const current = tab.history.pop();
  tab.redoStack.push(current);
  const previous = tab.history[tab.history.length - 1];
  restoreHistory(markdownInput, previewOutput, previous);
  tab.content = markdownInput.value;
}

function redoEdit(markdownInput, previewOutput) {
  const tab = getActiveTab();
  if (!tab || !tab.redoStack.length) return;
  const next = tab.redoStack.pop();
  tab.history.push(next);
  restoreHistory(markdownInput, previewOutput, next);
  tab.content = markdownInput.value;
}

function getSelectionData(markdownInput) {
  const start = markdownInput.selectionStart;
  const end = markdownInput.selectionEnd;
  const value = markdownInput.value;
  return {
    start,
    end,
    before: value.slice(0, start),
    selected: value.slice(start, end),
    after: value.slice(end)
  };
}

function pushHistoryState(markdownInput) {
  const tab = getActiveTab();
  if (!tab) return;
  const state = snapshotEditor(markdownInput);
  const last = tab.history[tab.history.length - 1];
  if (!last || last.value !== state.value) {
    tab.history.push(state);
    if (tab.history.length > MAX_HISTORY) tab.history.shift();
  }
}

function afterEdit(markdownInput, previewOutput) {
  markDirty(markdownInput);
  pushHistoryState(markdownInput);
  refreshEditorUi(markdownInput, previewOutput);
}

function replaceSelection(markdownInput, previewOutput, beforeText, afterText, placeholder = 'текст') {
  recordHistory(markdownInput);
  const { start, end, before, selected, after } = getSelectionData(markdownInput);
  const selStart = Math.min(start, end);
  const text = selected || placeholder;
  markdownInput.value = `${before}${beforeText}${text}${afterText}${after}`;
  const selectionStart = selStart + beforeText.length;
  const selectionEnd = selectionStart + text.length;
  markdownInput.setSelectionRange(selectionStart, selectionEnd);
  afterEdit(markdownInput, previewOutput);
  markdownInput.focus();
}

function applyMarkerToggle(markdownInput, previewOutput, marker, placeholder, options) {
  recordHistory(markdownInput);
  const { start, end } = getSelectionData(markdownInput);
  const result = toggleInlineMarker(markdownInput.value, start, end, marker, placeholder, options);
  markdownInput.value = result.value;
  markdownInput.setSelectionRange(result.selectionStart, result.selectionEnd);
  afterEdit(markdownInput, previewOutput);
  markdownInput.focus();
}

function applyInlineFormat(markdownInput, previewOutput, marker, placeholder = 'текст') {
  applyMarkerToggle(markdownInput, previewOutput, marker, placeholder);
}

function applyInlineCode(markdownInput, previewOutput) {
  applyMarkerToggle(markdownInput, previewOutput, '`', 'код', { singleLine: true });
}

function applySuperscript(markdownInput, previewOutput) {
  replaceSelection(markdownInput, previewOutput, '<sup>', '</sup>', 'текст');
}

function applySubscript(markdownInput, previewOutput) {
  replaceSelection(markdownInput, previewOutput, '<sub>', '</sub>', 'текст');
}

function applyStrikethrough(markdownInput, previewOutput) {
  applyMarkerToggle(markdownInput, previewOutput, '~~', 'текст');
}

function applyHighlight(markdownInput, previewOutput) {
  applyMarkerToggle(markdownInput, previewOutput, '==', 'текст');
}

function applyTaskList(markdownInput, previewOutput) {
  recordHistory(markdownInput);
  const { start, before, selected, after } = getSelectionData(markdownInput);
  const content = selected || 'задача';
  const lines = content.split('\n');
  const formatted = lines.map((line) => `- [ ] ${line.replace(/^[-*]\s*\[.\]\s*/, '')}`).join('\n');
  markdownInput.value = `${before}${formatted}${after}`;
  markdownInput.setSelectionRange(start, start + formatted.length);
  afterEdit(markdownInput, previewOutput);
  markdownInput.focus();
}

function isInsideHtmlTag(text, start, end, tagName) {
  const open = `<${tagName}>`;
  const close = `</${tagName}>`;
  const openLower = open.toLowerCase();
  const closeLower = close.toLowerCase();
  const lower = text.toLowerCase();

  // Selection already wrapped: <sup>|text|</sup>
  const before = text.slice(Math.max(0, start - open.length), start);
  const after = text.slice(end, end + close.length);
  if (before.toLowerCase() === openLower && after.toLowerCase() === closeLower) {
    return true;
  }

  let from = 0;
  while (from < text.length) {
    const openIdx = lower.indexOf(openLower, from);
    if (openIdx === -1) break;
    const contentStart = openIdx + openLower.length;
    const closeIdx = lower.indexOf(closeLower, contentStart);
    if (closeIdx === -1) break;

    // Caret/selection inside the tag contents
    if (start >= contentStart && end <= closeIdx) {
      return true;
    }

    from = openIdx + 1;
  }

  return false;
}

function getCurrentLineIndex(markdownInput) {
  const cursorPos = markdownInput.selectionStart;
  const beforeCursor = markdownInput.value.slice(0, cursorPos);
  return beforeCursor.split('\n').length - 1;
}

function getCursorColumn(markdownInput) {
  const cursorPos = markdownInput.selectionStart;
  const beforeCursor = markdownInput.value.slice(0, cursorPos);
  const lineStart = beforeCursor.lastIndexOf('\n') + 1;
  return cursorPos - lineStart + 1;
}

function updateCursorPosition(markdownInput) {
  const cursorPosition = document.getElementById('cursorPosition');
  if (!cursorPosition) return;
  const line = getCurrentLineIndex(markdownInput) + 1;
  const column = getCursorColumn(markdownInput);
  cursorPosition.textContent = `Строка ${line}, позиция ${column}`;
}

function updateLineNumbers(markdownInput) {
  const lineNumbers = document.getElementById('lineNumbers');
  if (!lineNumbers) return;
  const lines = markdownInput.value.split('\n');
  const currentLine = getCurrentLineIndex(markdownInput);
  // Replacing the gutter contents resets its scroll position.
  const keepScroll = lineNumbers.scrollTop;
  lineNumbers.innerHTML = lines
    .map((_, index) => `<span class="line-number${index === currentLine ? ' active' : ''}">${index + 1}</span>`)
    .join('');
  lineNumbers.scrollTop = keepScroll;
}

async function copySelection(markdownInput) {
  const { selected } = getSelectionData(markdownInput);
  const text = selected || markdownInput.value;
  if (!text) return;
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const start = markdownInput.selectionStart;
  const end = markdownInput.selectionEnd;
  markdownInput.select();
  document.execCommand('copy');
  markdownInput.setSelectionRange(start, end);
}

async function cutSelection(markdownInput) {
  const { start, end, before, selected, after } = getSelectionData(markdownInput);
  const text = selected || '';
  if (!text) return;
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
  } else {
    markdownInput.setSelectionRange(start, end);
    document.execCommand('cut');
  }
  recordHistory(markdownInput);
  markdownInput.value = `${before}${after}`;
  markdownInput.setSelectionRange(start, start);
}

async function pasteClipboard(markdownInput, previewOutput) {
  let clipboardText = '';
  if (navigator.clipboard?.readText) {
    clipboardText = await navigator.clipboard.readText();
  } else {
    markdownInput.focus();
    document.execCommand('paste');
    return;
  }
  if (clipboardText == null) return;
  recordHistory(markdownInput);
  const { start, before, after } = getSelectionData(markdownInput);
  markdownInput.value = `${before}${clipboardText}${after}`;
  const pos = start + clipboardText.length;
  markdownInput.setSelectionRange(pos, pos);
  afterEdit(markdownInput, previewOutput);
}

function applyLinePrefix(markdownInput, previewOutput, prefix) {
  recordHistory(markdownInput);
  const { start, before, selected, after } = getSelectionData(markdownInput);
  const content = selected || 'текст';
  const lines = content.split('\n');
  const formatted = lines.map((line) => (line.startsWith(prefix) ? line : `${prefix}${line}`)).join('\n');
  markdownInput.value = `${before}${formatted}${after}`;
  markdownInput.setSelectionRange(start, start + formatted.length);
  afterEdit(markdownInput, previewOutput);
  markdownInput.focus();
}

function insertHorizontalRule(markdownInput, previewOutput) {
  recordHistory(markdownInput);
  const { start, before, selected, after } = getSelectionData(markdownInput);
  const content = selected || '';
  const rule = '---';
  markdownInput.value = `${before}${content ? `${content}\n\n${rule}` : `${rule}\n`}${after}`;
  const pos = start + (content ? content.length + 2 + rule.length : rule.length);
  markdownInput.setSelectionRange(pos, pos);
  afterEdit(markdownInput, previewOutput);
  markdownInput.focus();
}

function applyOrderedList(markdownInput, previewOutput) {
  recordHistory(markdownInput);
  const { start, before, selected, after } = getSelectionData(markdownInput);
  const content = selected || 'текст';
  const lines = content.split('\n');
  const formatted = lines.map((line, index) => `${index + 1}. ${line.replace(/^\s*\d+\.\s*/, '')}`).join('\n');
  markdownInput.value = `${before}${formatted}${after}`;
  markdownInput.setSelectionRange(start, start + formatted.length);
  afterEdit(markdownInput, previewOutput);
  markdownInput.focus();
}

function applyCodeBlock(markdownInput, previewOutput) {
  recordHistory(markdownInput);
  const { start, before, selected, after } = getSelectionData(markdownInput);
  const content = selected || 'код';
  const block = wrapCodeBlock(content);
  markdownInput.value = `${before}${block.formatted}${after}`;
  markdownInput.setSelectionRange(start + block.contentStart, start + block.contentEnd);
  afterEdit(markdownInput, previewOutput);
  markdownInput.focus();
}

function insertImage(markdownInput, previewOutput) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.style.position = 'fixed';
  input.style.left = '-9999px';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result || '';
      const alt = file.name ? file.name.replace(/\.[^/.]+$/, '') : 'image';
      const { start, before, selected, after } = getSelectionData(markdownInput);
      const altText = selected || alt;
      const formatted = `![${altText}](${dataUrl})`;
      recordHistory(markdownInput);
      markdownInput.value = `${before}${formatted}${after}`;
      const pos = before.length + formatted.length;
      markdownInput.setSelectionRange(pos, pos);
      afterEdit(markdownInput, previewOutput);
      markdownInput.focus();
    };
    reader.readAsDataURL(file);
    if (input.parentNode) document.body.removeChild(input);
  }, { once: true });
  document.body.appendChild(input);
  input.click();
}

function applyHeading(markdownInput, previewOutput, level) {
  const prefix = '#'.repeat(level) + ' ';
  applyLinePrefix(markdownInput, previewOutput, prefix);
}

function insertLink(markdownInput, previewOutput) {
  const { start, before, selected, after } = getSelectionData(markdownInput);
  const text = selected || 'текст ссылки';
  const url = window.prompt('Вставьте URL', 'https://');
  if (!url) return;
  recordHistory(markdownInput);
  const formatted = `[${text}](${url})`;
  markdownInput.value = `${before}${formatted}${after}`;
  markdownInput.setSelectionRange(start + 1, start + 1 + text.length);
  afterEdit(markdownInput, previewOutput);
  markdownInput.focus();
}

function getTextStats(text) {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const chars = text.length;
  return { words, chars };
}

function updateEditorStats(markdownInput) {
  const stats = getTextStats(markdownInput.value);
  const wordCount = document.getElementById('wordCount');
  const charCount = document.getElementById('charCount');
  if (wordCount) wordCount.textContent = `${stats.words} слов`;
  if (charCount) charCount.textContent = `${stats.chars} символов`;
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 500);
}

function downloadFile(content, fileName, mimeType) {
  downloadBlob(new Blob([content], { type: mimeType }), fileName);
}

async function saveBinaryExport(bytes, fileName, {
  mimeType = 'application/octet-stream',
  filterName = 'File',
  extensions = ['bin'],
  dialogTitle = 'Сохранить файл',
  pickerTypes = null
} = {}) {
  if (isTauriRuntime()) {
    await tauriInvoke('save_bytes_file_as', {
      bytes: Array.from(bytes),
      defaultName: fileName,
      filterName,
      extensions,
      title: dialogTitle
    });
    return;
  }

  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: fileName,
        types: pickerTypes || [{
          description: filterName,
          accept: { [mimeType]: extensions.map((ext) => (ext.startsWith('.') ? ext : `.${ext}`)) }
        }]
      });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      return;
    } catch (error) {
      if (error?.name === 'AbortError') return;
      throw error;
    }
  }

  downloadBlob(new Blob([bytes], { type: mimeType }), fileName);
}

function persistActiveTabFromEditor(markdownInput) {
  const tab = getActiveTab();
  if (!tab) return;
  tab.content = markdownInput.value;
  tab.selectionStart = markdownInput.selectionStart;
  tab.selectionEnd = markdownInput.selectionEnd;
  tab.scrollTop = markdownInput.scrollTop;
}

function renderTabs() {
  const tabList = document.getElementById('tabList');
  if (!tabList) return;
  tabList.innerHTML = '';

  tabs.forEach((tab) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = `tab${tab.id === activeTabId ? ' active' : ''}${tab.dirty ? ' dirty' : ''}`;
    element.setAttribute('role', 'tab');
    element.setAttribute('aria-selected', tab.id === activeTabId ? 'true' : 'false');
    const tabTooltip = tab.filePath || tab.title;
    element.title = tabTooltip;

    const title = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = tab.title;
    title.title = tabTooltip;

    const dirtyMark = document.createElement('span');
    dirtyMark.className = 'tab-dirty-mark';
    dirtyMark.setAttribute('aria-hidden', 'true');
    dirtyMark.title = 'Есть несохранённые изменения';

    if (tab.dirty) {
      element.setAttribute('aria-label', `${tab.title} (не сохранено)`);
    }

    const close = document.createElement('span');
    close.className = 'tab-close';
    close.setAttribute('role', 'button');
    close.setAttribute('aria-label', `Закрыть ${tab.title}`);
    close.tabIndex = 0;
    close.textContent = '×';

    element.appendChild(title);
    element.appendChild(dirtyMark);
    element.appendChild(close);

    element.addEventListener('click', (event) => {
      if (event.target === close || close.contains(event.target)) return;
      activateTab(tab.id);
      trackTabUsage(tab.id);
    });

    const closeTab = (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeTabById(tab.id);
    };
    close.addEventListener('click', closeTab);
    close.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') closeTab(event);
    });

    tabList.appendChild(element);
  });
}

function loadTabIntoEditor(tab, markdownInput, previewOutput) {
  markdownInput.value = tab.content;
  markdownInput.setSelectionRange(tab.selectionStart, tab.selectionEnd);
  markdownInput.scrollTop = tab.scrollTop;
  const lineNumbers = document.getElementById('lineNumbers');
  if (lineNumbers) lineNumbers.scrollTop = tab.scrollTop;
  refreshEditorUi(markdownInput, previewOutput);
  updateTitle();
  updateSearchMatchInfo(markdownInput);
}

function activateTab(id) {
  const markdownInput = document.getElementById('markdownInput');
  const previewOutput = document.getElementById('previewOutput');
  if (!markdownInput || !previewOutput) return;

  if (activeTabId && activeTabId !== id) {
    persistActiveTabFromEditor(markdownInput);
  }

  const tab = tabs.find((item) => item.id === id);
  if (!tab) return;

  activeTabId = id;
  renderTabs();
  loadTabIntoEditor(tab, markdownInput, previewOutput);
  markdownInput.focus();
}

function ensureHistorySeed(tab, content) {
  if (!tab.history.length) {
    tab.history.push({
      value: content,
      selectionStart: 0,
      selectionEnd: 0
    });
  }
}

function openNewTab(
  content = DEFAULT_CONTENT,
  title = DEFAULT_TITLE,
  { dirty = false, filePath = null, fileHandle = null } = {}
) {
  const markdownInput = document.getElementById('markdownInput');
  if (markdownInput && activeTabId) {
    persistActiveTabFromEditor(markdownInput);
  }

  const tab = createTabState(content, title);
  tab.dirty = dirty;
  tab.filePath = filePath;
  tab.fileHandle = fileHandle;
  ensureHistorySeed(tab, content);
  tabs.push(tab);
  activeTabId = tab.id;
  trackTabUsage(tab.id);
  renderTabs();

  const previewOutput = document.getElementById('previewOutput');
  if (markdownInput && previewOutput) {
    loadTabIntoEditor(tab, markdownInput, previewOutput);
    markdownInput.focus();
  }
  return tab;
}

function closeTabById(id) {
  const index = tabs.findIndex((tab) => tab.id === id);
  if (index === -1) return;

  const tab = tabs[index];
  if (tab.dirty) {
    const ok = window.confirm(`Закрыть «${tab.title}» без сохранения?`);
    if (!ok) return;
  }

  const wasActive = activeTabId === id;
  tabs.splice(index, 1);

  if (!tabs.length) {
    openNewTab();
    return;
  }

  if (wasActive) {
    const next = tabs[Math.min(index, tabs.length - 1)];
    activeTabId = next.id;
    renderTabs();
    const markdownInput = document.getElementById('markdownInput');
    const previewOutput = document.getElementById('previewOutput');
    if (markdownInput && previewOutput) {
      loadTabIntoEditor(next, markdownInput, previewOutput);
    }
  } else {
    renderTabs();
  }
}

async function openFileWithLegacyPicker() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.md,.markdown,.mdown,.txt';
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.top = '0';
    input.addEventListener('change', async () => {
      const file = input.files?.[0] || null;
      if (input.parentNode) document.body.removeChild(input);
      resolve(file);
    }, { once: true });
    input.addEventListener('cancel', () => {
      if (input.parentNode) document.body.removeChild(input);
      resolve(null);
    }, { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

async function openFile() {
  try {
    if (isTauriRuntime()) {
      const result = await tauriInvoke('open_markdown_file');
      if (!result) return;
      openNewTab(result.content, basename(result.path), {
        dirty: false,
        filePath: result.path,
        fileHandle: null
      });
      return;
    }

    if (typeof window.showOpenFilePicker === 'function') {
      try {
        const [handle] = await window.showOpenFilePicker({
          multiple: false,
          types: [{ description: 'Markdown', accept: MARKDOWN_ACCEPT }],
          excludeAcceptAllOption: false
        });
        const permitted = await ensureFileHandlePermission(handle, 'readwrite');
        if (!permitted) {
          throw new Error('Нет разрешения на доступ к файлу');
        }
        const file = await handle.getFile();
        const text = await file.text();
        openNewTab(text, handle.name || file.name || 'document.md', {
          dirty: false,
          filePath: null,
          fileHandle: handle
        });
        return;
      } catch (error) {
        if (error?.name === 'AbortError') return;
        throw error;
      }
    }

    const file = await openFileWithLegacyPicker();
    if (!file) return;
    const text = await file.text();
    openNewTab(text, file.name || 'document.md', { dirty: false });
  } catch (error) {
    reportFileError('Не удалось открыть файл', error);
  }
}

async function saveFileAs(markdownInput) {
  const tab = getActiveTab();
  if (!tab) return false;
  persistActiveTabFromEditor(markdownInput);
  const content = markdownInput.value;
  const suggestedName = defaultMarkdownName(tab);

  try {
    if (isTauriRuntime()) {
      const path = await tauriInvoke('save_markdown_file_as', {
        content,
        defaultName: suggestedName
      });
      if (!path) return false;
      markTabSaved(tab, {
        title: basename(path),
        filePath: path,
        fileHandle: null
      });
      return true;
    }

    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName,
          types: [{ description: 'Markdown', accept: MARKDOWN_ACCEPT }]
        });
        await writeToFileHandle(handle, content);
        markTabSaved(tab, {
          title: handle.name || suggestedName,
          filePath: null,
          fileHandle: handle
        });
        return true;
      } catch (error) {
        if (error?.name === 'AbortError') return false;
        throw error;
      }
    }

    // Fallback: браузер без File System Access API
    downloadFile(content, suggestedName, 'text/markdown;charset=utf-8');
    markTabSaved(tab, { title: suggestedName });
    return true;
  } catch (error) {
    reportFileError('Не удалось сохранить файл', error);
    return false;
  }
}

async function saveFile(markdownInput) {
  const tab = getActiveTab();
  if (!tab) return false;
  persistActiveTabFromEditor(markdownInput);
  const content = markdownInput.value;

  try {
    // Обычное сохранение: перезапись уже привязанного файла без диалога
    if (isTauriRuntime() && tab.filePath) {
      await tauriInvoke('write_markdown_file', { path: tab.filePath, content });
      markTabSaved(tab);
      return true;
    }

    if (tab.fileHandle) {
      await writeToFileHandle(tab.fileHandle, content);
      markTabSaved(tab);
      return true;
    }

    // Новый/несвязанный документ → «Сохранить как…»
    return saveFileAs(markdownInput);
  } catch (error) {
    // Если handle/path недоступны — предложить сохранить как
    if (tab.fileHandle || tab.filePath) {
      const retry = window.confirm('Не удалось перезаписать файл. Сохранить как…?');
      if (retry) return saveFileAs(markdownInput);
    }
    reportFileError('Не удалось сохранить файл', error);
    return false;
  }
}

function exportBaseName(tab) {
  if (tab?.title && tab.title !== DEFAULT_TITLE) {
    return tab.title.replace(/\.[^/.]+$/, '');
  }
  return 'document';
}

async function exportHtml(markdownInput) {
  const tab = getActiveTab();
  if (!tab) return;
  persistActiveTabFromEditor(markdownInput);
  const fileName = `${exportBaseName(tab)}.html`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${tab.title || 'MD Editor'}</title></head><body>${marked.parse(markdownInput.value || '')}</body></html>`;

  try {
    if (isTauriRuntime()) {
      await tauriInvoke('save_html_file_as', {
        content: html,
        defaultName: fileName
      });
      return;
    }

    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: fileName,
          types: [{ description: 'HTML', accept: { 'text/html': ['.html'] } }]
        });
        await writeToFileHandle(handle, html);
        return;
      } catch (error) {
        if (error?.name === 'AbortError') return;
        throw error;
      }
    }

    downloadFile(html, fileName, 'text/html;charset=utf-8');
  } catch (error) {
    reportFileError('Не удалось экспортировать HTML', error);
  }
}

async function exportDocx(markdownInput) {
  const tab = getActiveTab();
  if (!tab) return;
  persistActiveTabFromEditor(markdownInput);
  const fileName = `${exportBaseName(tab)}.docx`;

  try {
    const bytes = await markdownToDocxBytes(markdownInput.value || '', {
      title: tab.title || 'Document'
    });
    await saveBinaryExport(bytes, fileName, {
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      filterName: 'Word Document',
      extensions: ['docx'],
      dialogTitle: 'Экспортировать в DOCX',
      pickerTypes: [{
        description: 'Word Document',
        accept: {
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx']
        }
      }]
    });
  } catch (error) {
    reportFileError('Не удалось экспортировать DOCX', error);
  }
}

/**
 * Embed local image files as data URLs so PDF capture works offline / in Tauri.
 * @param {string} htmlBody
 * @param {string|null} baseDir
 * @returns {Promise<string>}
 */
async function embedLocalImagesInHtml(htmlBody, baseDir) {
  if (!htmlBody || !isTauriRuntime()) return htmlBody;

  const container = document.createElement('div');
  container.innerHTML = htmlBody;
  const images = [...container.querySelectorAll('img[src]')];
  if (!images.length) return htmlBody;

  await Promise.all(images.map(async (img) => {
    const original = img.getAttribute('src') || '';
    if (!original || isRemoteOrInlineImageSrc(original)) return;
    const absolute = resolveLocalImagePath(baseDir, original);
    if (!absolute) return;
    try {
      img.src = await loadLocalImageDataUrl(absolute);
    } catch (error) {
      console.warn('PDF embed image failed', absolute, error);
    }
  }));

  return container.innerHTML;
}

async function exportPdf(markdownInput) {
  const tab = getActiveTab();
  if (!tab) return;
  persistActiveTabFromEditor(markdownInput);
  const fileName = `${exportBaseName(tab)}.pdf`;
  const markdown = markdownInput.value || '';

  try {
    // Lazy-load html2pdf stack (large) only when exporting
    const { htmlToPdfBytes } = await import('./exportPdf.js');

    let htmlBody = marked.parse(normalizeMarkdownImagePaths(markdown));
    const baseDir = pathDirname(tab.filePath);
    htmlBody = await embedLocalImagesInHtml(htmlBody, baseDir);

    const bytes = await htmlToPdfBytes(htmlBody, {
      title: tab.title || 'Document'
    });

    await saveBinaryExport(bytes, fileName, {
      mimeType: 'application/pdf',
      filterName: 'PDF',
      extensions: ['pdf'],
      dialogTitle: 'Экспортировать в PDF',
      pickerTypes: [{
        description: 'PDF',
        accept: { 'application/pdf': ['.pdf'] }
      }]
    });
  } catch (error) {
    reportFileError('Не удалось экспортировать PDF', error);
  }
}

function countMatches(text, query) {
  if (!query) return 0;
  let count = 0;
  let from = 0;
  while (from <= text.length) {
    const index = text.indexOf(query, from);
    if (index === -1) break;
    count += 1;
    from = index + Math.max(query.length, 1);
  }
  return count;
}

function updateSearchMatchInfo(markdownInput) {
  const info = document.getElementById('searchMatchInfo');
  const searchInput = document.getElementById('searchInput');
  if (!info || !searchInput) return;
  const query = searchInput.value;
  if (!query) {
    info.textContent = '';
    return;
  }
  const total = countMatches(markdownInput.value, query);
  if (!total) {
    info.textContent = '0 / 0';
    return;
  }

  const cursor = markdownInput.selectionStart;
  let current = 0;
  let from = 0;
  let matchIndex = 0;
  while (from <= markdownInput.value.length) {
    const index = markdownInput.value.indexOf(query, from);
    if (index === -1) break;
    matchIndex += 1;
    if (index <= cursor && cursor <= index + query.length) {
      current = matchIndex;
      break;
    }
    if (index >= cursor && !current) {
      current = matchIndex;
      break;
    }
    from = index + Math.max(query.length, 1);
  }
  if (!current) current = total;
  info.textContent = `${current} / ${total}`;
}

const CARET_MIRROR_PROPS = [
  'direction', 'boxSizing', 'width', 'height', 'overflowX', 'overflowY',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize',
  'fontFamily', 'lineHeight', 'letterSpacing', 'textAlign', 'textTransform',
  'textIndent', 'wordSpacing', 'tabSize', 'whiteSpace'
];

function measureCaret(textarea, position) {
  const computed = getComputedStyle(textarea);
  const lineHeight = parseFloat(computed.lineHeight) || 22;
  const paddingTop = parseFloat(computed.paddingTop) || 0;
  const fallbackLine = textarea.value.slice(0, position).split('\n').length - 1;
  const fallback = {
    top: paddingTop + fallbackLine * lineHeight,
    left: parseFloat(computed.paddingLeft) || 0,
    height: lineHeight
  };
  const mirror = document.createElement('div');
  mirror.setAttribute('aria-hidden', 'true');
  const style = mirror.style;
  style.position = 'absolute';
  style.visibility = 'hidden';
  style.overflow = 'hidden';
  style.top = '0';
  style.left = '0';
  style.whiteSpace = 'pre-wrap';
  style.wordWrap = 'break-word';
  document.body.appendChild(mirror);
  try {
    for (const prop of CARET_MIRROR_PROPS) {
      style[prop] = computed[prop];
    }
    style.whiteSpace = 'pre-wrap';
    style.wordWrap = 'break-word';
    mirror.textContent = textarea.value.slice(0, position);
    const span = document.createElement('span');
    span.textContent = textarea.value.slice(position) || '.';
    mirror.appendChild(span);
    const top = span.offsetTop + (parseFloat(computed.borderTopWidth) || 0);
    const left = span.offsetLeft + (parseFloat(computed.borderLeftWidth) || 0);
    if (!Number.isFinite(top) || !Number.isFinite(left)) return fallback;
    return { top, left, height: lineHeight };
  } catch {
    return fallback;
  } finally {
    mirror.remove();
  }
}

function contentOffset(scroller, element) {
  const host = scroller.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return {
    top: scroller.scrollTop + (box.top - host.top),
    bottom: scroller.scrollTop + (box.bottom - host.top),
    left: scroller.scrollLeft + (box.left - host.left),
    right: scroller.scrollLeft + (box.right - host.left)
  };
}

function revealScrollerRange(scroller, focusTop, focusBottom, anchorTop, margin) {
  if (!scroller || scroller.clientHeight <= 0) return;
  const pad = margin ?? Math.min(40, scroller.clientHeight * 0.12);
  scroller.scrollTop = computeScrollToReveal({
    scrollTop: scroller.scrollTop,
    viewSize: scroller.clientHeight,
    focusTop,
    focusBottom,
    margin: pad,
    anchorTop
  });
}

function revealEditorSelection(markdownInput) {
  if (!markdownInput || markdownInput.clientHeight <= 0) return;
  const start = markdownInput.selectionStart ?? 0;
  const end = markdownInput.selectionEnd ?? start;
  const startCaret = measureCaret(markdownInput, start);
  const endCaret = start === end ? startCaret : measureCaret(markdownInput, end);
  const caretTop = Math.min(startCaret.top, endCaret.top);
  const caretBottom = Math.max(startCaret.top + startCaret.height, endCaret.top + endCaret.height);
  const caretLeft = Math.min(startCaret.left, endCaret.left);
  const caretRight = Math.max(startCaret.left, endCaret.left) + 8;

  const gutter = document.getElementById('lineNumbers');
  const lineIndex = markdownInput.value.slice(0, start).split('\n').length - 1;
  const lineEl = gutter?.children[lineIndex];
  let focusTop = caretTop;
  let focusBottom = caretBottom;
  if (lineEl && gutter && gutter.clientHeight > 0) {
    const lineBox = contentOffset(gutter, lineEl);
    focusTop = Math.min(focusTop, lineBox.top);
    focusBottom = Math.max(focusBottom, lineBox.bottom);
  }

  const pad = Math.min(40, markdownInput.clientHeight * 0.12);
  revealScrollerRange(markdownInput, focusTop, focusBottom, caretTop, pad);
  if (gutter) gutter.scrollTop = markdownInput.scrollTop;

  if (markdownInput.clientWidth > 0) {
    markdownInput.scrollLeft = computeScrollToReveal({
      scrollTop: markdownInput.scrollLeft,
      viewSize: markdownInput.clientWidth,
      focusTop: caretLeft,
      focusBottom: caretRight,
      margin: Math.min(24, markdownInput.clientWidth * 0.08)
    });
  }

  if (lineEl && gutter && gutter.clientHeight > 0) {
    const host = gutter.getBoundingClientRect();
    const box = lineEl.getBoundingClientRect();
    if (box.top < host.top || box.bottom > host.bottom) {
      const lineBox = contentOffset(gutter, lineEl);
      revealScrollerRange(gutter, lineBox.top, lineBox.bottom, lineBox.top, pad);
    }
  }

  const tab = getActiveTab();
  if (tab) tab.scrollTop = markdownInput.scrollTop;
}

function previewTextParts(root) {
  const parts = [];
  if (!root) return { full: '', parts };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.parentElement?.closest('button')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  let full = '';
  let node = walker.nextNode();
  while (node) {
    parts.push({ node, start: full.length });
    full += node.nodeValue || '';
    node = walker.nextNode();
  }
  return { full, parts };
}

function rangeForPreviewOffsets(parts, start, end) {
  let startNode = null;
  let startOffset = 0;
  let endNode = null;
  let endOffset = 0;
  for (const part of parts) {
    const value = part.node.nodeValue || '';
    const partEnd = part.start + value.length;
    if (!startNode && start >= part.start && start <= partEnd) {
      startNode = part.node;
      startOffset = start - part.start;
    }
    if (end >= part.start && end <= partEnd) {
      endNode = part.node;
      endOffset = end - part.start;
    }
  }
  if (!startNode || !endNode) return null;
  const range = document.createRange();
  try {
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
  } catch {
    return null;
  }
  return range;
}

function revealPreviewSelection(previewOutput, markdownInput) {
  if (!previewOutput || !markdownInput || previewOutput.clientHeight <= 0) return;
  const source = markdownInput.value || '';
  const start = markdownInput.selectionStart ?? 0;
  const end = markdownInput.selectionEnd ?? start;
  const query = source.slice(Math.min(start, end), Math.max(start, end));
  const ordinal = matchOrdinal(source, query, Math.min(start, end));
  const indexed = previewTextParts(previewOutput);
  const matchAt = ordinal ? nthIndexOf(indexed.full, query, ordinal) : -1;
  if (matchAt !== -1) {
    const range = rangeForPreviewOffsets(indexed.parts, matchAt, matchAt + query.length);
    const rect = range?.getClientRects()[0];
    if (rect) {
      const host = previewOutput.getBoundingClientRect();
      const focusTop = previewOutput.scrollTop + (rect.top - host.top);
      const focusBottom = previewOutput.scrollTop + (rect.bottom - host.top);
      const focusLeft = previewOutput.scrollLeft + (rect.left - host.left);
      const focusRight = previewOutput.scrollLeft + (rect.right - host.left);
      revealScrollerRange(previewOutput, focusTop, focusBottom, focusTop);
      if (previewOutput.clientWidth > 0) {
        previewOutput.scrollLeft = computeScrollToReveal({
          scrollTop: previewOutput.scrollLeft,
          viewSize: previewOutput.clientWidth,
          focusTop: focusLeft,
          focusBottom: focusRight,
          margin: Math.min(24, previewOutput.clientWidth * 0.08)
        });
      }
      return;
    }
  }

  const maxScroll = Math.max(0, previewOutput.scrollHeight - previewOutput.clientHeight);
  const ratio = source.length ? Math.min(start, end) / source.length : 0;
  previewOutput.scrollTop = ratio * maxScroll;
}

function revealSearchLocation(markdownInput, previewOutput) {
  if (!markdownInput) return;
  updateLineNumbers(markdownInput);
  revealEditorSelection(markdownInput);
  revealPreviewSelection(previewOutput, markdownInput);
}

function scheduleRevealSearchLocation(markdownInput, previewOutput) {
  if (!markdownInput) return;
  const start = markdownInput.selectionStart;
  const end = markdownInput.selectionEnd;
  const run = () => {
    if (markdownInput.selectionStart !== start || markdownInput.selectionEnd !== end) return;
    revealSearchLocation(markdownInput, previewOutput);
  };
  run();
  requestAnimationFrame(run);
}

function findNext(markdownInput, { wrap = true } = {}) {
  const searchInput = document.getElementById('searchInput');
  if (!searchInput) return false;
  const query = searchInput.value;
  if (!query) return false;

  const text = markdownInput.value;
  const from = markdownInput.selectionEnd;
  let index = text.indexOf(query, from);
  if (index === -1 && wrap) {
    index = text.indexOf(query, 0);
  }
  if (index === -1) {
    updateSearchMatchInfo(markdownInput);
    return false;
  }

  markdownInput.focus();
  markdownInput.setSelectionRange(index, index + query.length);
  scheduleRevealSearchLocation(markdownInput, document.getElementById('previewOutput'));
  updateCursorPosition(markdownInput);
  updateFormatToolbar(markdownInput);
  updateSearchMatchInfo(markdownInput);
  return true;
}

function replaceOne(markdownInput, previewOutput) {
  const searchInput = document.getElementById('searchInput');
  const replaceInput = document.getElementById('replaceInput');
  if (!searchInput || !replaceInput) return;

  const query = searchInput.value;
  if (!query) return;

  const { start, end, before, selected, after } = getSelectionData(markdownInput);
  if (selected === query) {
    recordHistory(markdownInput);
    markdownInput.value = `${before}${replaceInput.value}${after}`;
    const pos = start + replaceInput.value.length;
    markdownInput.setSelectionRange(pos, pos);
    afterEdit(markdownInput, previewOutput);
    if (!findNext(markdownInput)) {
      scheduleRevealSearchLocation(markdownInput, previewOutput);
    }
    return;
  }

  if (findNext(markdownInput)) {
    // next match selected; user can press replace again
  }
}

function replaceAll(markdownInput, previewOutput) {
  const searchInput = document.getElementById('searchInput');
  const replaceInput = document.getElementById('replaceInput');
  if (!searchInput || !replaceInput) return;

  const query = searchInput.value;
  if (!query) return;

  const text = markdownInput.value;
  if (!text.includes(query)) {
    updateSearchMatchInfo(markdownInput);
    return;
  }

  recordHistory(markdownInput);
  const replacement = replaceInput.value;
  markdownInput.value = text.split(query).join(replacement);
  const pos = Math.min(markdownInput.selectionStart, markdownInput.value.length);
  markdownInput.setSelectionRange(pos, pos);
  afterEdit(markdownInput, previewOutput);
  scheduleRevealSearchLocation(markdownInput, previewOutput);
  updateSearchMatchInfo(markdownInput);
  markdownInput.focus();
}

window.addEventListener('DOMContentLoaded', () => {
  const markdownInput = document.getElementById('markdownInput');
  const previewOutput = document.getElementById('previewOutput');
  const themeToggle = document.getElementById('themeToggle');
  const undoButton = document.getElementById('undoButton');
  const redoButton = document.getElementById('redoButton');
  const boldButton = document.getElementById('boldButton');
  const italicButton = document.getElementById('italicButton');
  const inlineCodeButton = document.getElementById('inlineCodeButton');
  const superscriptButton = document.getElementById('superscriptButton');
  const subscriptButton = document.getElementById('subscriptButton');
  const heading1Button = document.getElementById('heading1Button');
  const heading2Button = document.getElementById('heading2Button');
  const heading3Button = document.getElementById('heading3Button');
  const heading4Button = document.getElementById('heading4Button');
  const unorderedListButton = document.getElementById('unorderedListButton');
  const orderedListButton = document.getElementById('orderedListButton');
  const quoteButton = document.getElementById('quoteButton');
  const codeButton = document.getElementById('codeButton');
  const hrButton = document.getElementById('hrButton');
  const copyButton = document.getElementById('copyButton');
  const cutButton = document.getElementById('cutButton');
  const pasteButton = document.getElementById('pasteButton');
  const imageButton = document.getElementById('imageButton');
  const linkButton = document.getElementById('linkButton');
  const newButton = document.getElementById('newButton');
  const openButton = document.getElementById('openButton');
  const saveButton = document.getElementById('saveButton');
  const saveAsButton = document.getElementById('saveAsButton');
  const exportButton = document.getElementById('exportButton');
  const exportDocxButton = document.getElementById('exportDocxButton');
  const exportPdfButton = document.getElementById('exportPdfButton');
  const newIconButton = document.getElementById('newIconButton');
  const openIconButton = document.getElementById('openIconButton');
  const saveIconButton = document.getElementById('saveIconButton');
  const saveAsIconButton = document.getElementById('saveAsIconButton');
  const outlineToggle = document.getElementById('outlineToggle');
  const insertTocButton = document.getElementById('insertTocButton');
  const refreshTocButton = document.getElementById('refreshTocButton');
  const outlineNav = document.getElementById('outlineNav');
  const searchInput = document.getElementById('searchInput');
  const replaceInput = document.getElementById('replaceInput');
  const findNextButton = document.getElementById('findNextButton');
  const replaceOneButton = document.getElementById('replaceOneButton');
  const replaceAllButton = document.getElementById('replaceAllButton');

  if (!markdownInput || !previewOutput) return;

  initLinkViewer();

  /* ——— Top menus (File / Settings) ——— */
  const menuDropdowns = [...document.querySelectorAll('.menu-dropdown')];

  function closeAllMenus(except = null) {
    menuDropdowns.forEach((menu) => {
      if (menu !== except) menu.classList.remove('is-open');
    });
  }

  menuDropdowns.forEach((menu) => {
    const trigger = menu.querySelector('.menu-trigger');
    const panel = menu.querySelector('.menu-panel');
    if (!trigger) return;

    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = !menu.classList.contains('is-open');
      closeAllMenus();
      if (willOpen) menu.classList.add('is-open');
    });

    if (panel) {
      panel.addEventListener('click', (e) => {
        // Keep menu open only if needed; close after choosing an item
        const item = e.target.closest('.menu-item');
        if (item && !item.disabled) {
          closeAllMenus();
        }
        e.stopPropagation();
      });
    }
  });

  document.addEventListener('click', () => closeAllMenus());

  /* ——— Interface settings ——— */
  const interfaceDialogApi = initInterfaceSettingsDialog({
    dialog: document.getElementById('interfaceDialog'),
    openButton: document.getElementById('settingsInterfaceButton'),
    onCloseOther: () => {
      closeAllMenus();
      closeAboutDialog();
      updateDialogApi.close();
      toolbarCustomizeApi.exit();
      closeTableDialogs();
    }
  });

  /* ——— Toolbar layout customization ——— */
  const toolbarCustomizeApi = initToolbarCustomization({
    toolbar: document.getElementById('mainToolbar'),
    openButton: document.getElementById('settingsToolbarButton'),
    onModeChange: (on) => {
      if (on) {
        closeAllMenus();
        closeAboutDialog();
        updateDialogApi.close();
        interfaceDialogApi.close();
        closeTableDialogs();
      }
    }
  });

  /* ——— Updates ——— */
  const updateDialogApi = initUpdateDialog({
    dialog: document.getElementById('updateDialog'),
    openButton: document.getElementById('checkUpdatesButton'),
    isTauri: isTauriRuntime(),
    tauriInvoke,
    onCloseOther: () => {
      closeAllMenus();
      closeAboutDialog();
      interfaceDialogApi.close();
      toolbarCustomizeApi.exit();
      closeTableDialogs();
    }
  });

  /* ——— About dialog ——— */
  const aboutDialog = document.getElementById('aboutDialog');
  const aboutMenuButton = document.getElementById('aboutMenuButton');
  const aboutVersionEl = document.getElementById('aboutDialogVersion');

  function openAboutDialog() {
    if (!aboutDialog) return;
    interfaceDialogApi.close();
    updateDialogApi.close();
    toolbarCustomizeApi.exit();
    closeTableDialogs();
    if (aboutVersionEl) aboutVersionEl.textContent = `v${appVersion}`;
    aboutDialog.hidden = false;
    document.body.classList.add('modal-open');
    const closeBtn = aboutDialog.querySelector('.modal-close');
    closeBtn?.focus?.();
  }

  function closeAboutDialog() {
    if (!aboutDialog || aboutDialog.hidden) return;
    aboutDialog.hidden = true;
    if (!document.querySelector('.modal:not([hidden])')) {
      document.body.classList.remove('modal-open');
    }
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAllMenus();
      closeAboutDialog();
      interfaceDialogApi.close();
      updateDialogApi.close();
      closeTableDialogs(true);
      if (toolbarCustomizeApi.isActive()) {
        toolbarCustomizeApi.exit();
        e.preventDefault();
      }
    }
  });

  if (aboutMenuButton) {
    aboutMenuButton.addEventListener('click', () => {
      closeAllMenus();
      openAboutDialog();
    });
  }

  if (aboutDialog) {
    aboutDialog.querySelectorAll('[data-about-close]').forEach((el) => {
      el.addEventListener('click', () => closeAboutDialog());
    });
    aboutDialog.addEventListener('click', (e) => {
      if (e.target === aboutDialog) closeAboutDialog();
    });
  }

  /* ——— Table dialogs ——— */
  const tableBlankDialog = document.getElementById('tableBlankDialog');
  const tableFromTextDialog = document.getElementById('tableFromTextDialog');
  const tableBlankError = tableBlankDialog?.querySelector('[data-table-blank-error]');
  const tableTextError = tableFromTextDialog?.querySelector('[data-table-text-error]');
  const tableTextSubmit = tableFromTextDialog?.querySelector('[data-table-text-submit]');
  let tableBlankRange = { start: 0, end: 0 };
  let tableTextRange = { start: 0, end: 0 };

  function selectionRange() {
    return {
      start: markdownInput.selectionStart,
      end: markdownInput.selectionEnd
    };
  }

  function setDialogError(el, message) {
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
  }

  function hideModal(dialog) {
    if (!dialog || dialog.hidden) return;
    dialog.hidden = true;
    if (!document.querySelector('.modal:not([hidden])')) {
      document.body.classList.remove('modal-open');
    }
  }

  function closeTableDialogs(restore = false) {
    const textOpen = Boolean(tableFromTextDialog && !tableFromTextDialog.hidden);
    const blankOpen = Boolean(tableBlankDialog && !tableBlankDialog.hidden);
    hideModal(tableBlankDialog);
    hideModal(tableFromTextDialog);
    if (!restore || (!textOpen && !blankOpen)) return;
    const range = textOpen ? tableTextRange : tableBlankRange;
    markdownInput.focus();
    markdownInput.setSelectionRange(range.start, range.end);
  }

  function showTableDialog(dialog) {
    closeAllMenus();
    closeAboutDialog();
    interfaceDialogApi.close();
    updateDialogApi.close();
    toolbarCustomizeApi.exit();
    closeTableDialogs();
    if (!dialog) return;
    dialog.hidden = false;
    document.body.classList.add('modal-open');
  }

  function readDelimiterGroup(dialog, group) {
    const tokens = [...dialog.querySelectorAll(`input[data-delim-group="${group}"]:checked`)].map((el) => el.value);
    const extra = dialog.querySelector(`[data-delim-extra="${group}"]`)?.value ?? '';
    return delimitersFromChoice(tokens, extra);
  }

  function commitMarkdownBlock(block, range) {
    recordHistory(markdownInput);
    const placed = placeMarkdownBlock(markdownInput.value, range.start, range.end, block);
    markdownInput.value = placed.value;
    markdownInput.setSelectionRange(placed.caret, placed.caret);
    afterEdit(markdownInput, previewOutput);
    markdownInput.focus();
  }

  function openTableBlankDialog() {
    tableBlankRange = selectionRange();
    setDialogError(tableBlankError, '');
    showTableDialog(tableBlankDialog);
    const columns = document.getElementById('tableBlankColumns');
    columns?.focus();
    columns?.select?.();
  }

  function openTableFromTextDialog() {
    tableTextRange = selectionRange();
    const empty = tableTextRange.start === tableTextRange.end;
    setDialogError(tableTextError, empty ? 'Сначала выделите фрагмент в редакторе.' : '');
    if (tableTextSubmit) tableTextSubmit.disabled = empty;
    showTableDialog(tableFromTextDialog);
    if (empty) tableFromTextDialog?.querySelector('.modal-close')?.focus();
    else tableTextSubmit?.focus();
  }

  tableBlankDialog?.querySelector('[data-table-blank-form]')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const rows = document.getElementById('tableBlankRows')?.value;
    const columns = document.getElementById('tableBlankColumns')?.value;
    const result = blankMarkdownTable(rows, columns);
    if (!result.ok) {
      setDialogError(tableBlankError, result.error);
      return;
    }
    const range = tableBlankRange;
    closeTableDialogs();
    commitMarkdownBlock(result.markdown, range);
  });

  tableFromTextDialog?.querySelector('[data-table-text-form]')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const from = Math.min(tableTextRange.start, tableTextRange.end);
    const to = Math.max(tableTextRange.start, tableTextRange.end);
    if (from === to) {
      setDialogError(tableTextError, 'Сначала выделите фрагмент в редакторе.');
      return;
    }
    const result = textToMarkdownTable(
      markdownInput.value.slice(from, to),
      readDelimiterGroup(tableFromTextDialog, 'row'),
      readDelimiterGroup(tableFromTextDialog, 'cell'),
      { firstRowIsHeader: tableFromTextDialog.querySelector('[data-table-header]')?.checked !== false }
    );
    if (!result.ok) {
      setDialogError(tableTextError, result.error);
      return;
    }
    const range = tableTextRange;
    closeTableDialogs();
    commitMarkdownBlock(result.markdown, range);
  });

  tableBlankDialog?.addEventListener('click', (event) => {
    if (event.target === tableBlankDialog || event.target.closest('[data-table-blank-close]')) {
      closeTableDialogs(true);
    }
  });

  tableFromTextDialog?.addEventListener('click', (event) => {
    if (event.target === tableFromTextDialog || event.target.closest('[data-table-text-close]')) {
      closeTableDialogs(true);
    }
  });

  // Silent update check (desktop, once per day)
  if (isTauriRuntime()) {
    setTimeout(() => {
      void updateDialogApi.runSilentCheck();
    }, 4000);
  }

  const savedTheme = localStorage.getItem('md-editor-theme') || 'dark';
  applyTheme(savedTheme, themeToggle);

  const outlineVisible = localStorage.getItem('md-editor-outline') !== '0';
  setOutlineVisible(outlineVisible);
  initSplitPane();

  const restored = restoreSession();
  if (restored) {
    renderTabs();
    const active = getActiveTab();
    if (active && markdownInput && previewOutput) {
      loadTabIntoEditor(active, markdownInput, previewOutput);
      trackTabUsage(active.id);
    }
  } else {
    openNewTab();
  }

  // Explorer / "Open with" / second-instance: open paths as tabs
  void initShellFileOpen();

  window.addEventListener('beforeunload', (event) => {
    const markdownInput = document.getElementById('markdownInput');
    if (markdownInput) persistActiveTabFromEditor(markdownInput);
    saveSession();
    const hasDirty = tabs.some((tab) => tab.dirty);
    if (hasDirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  if (themeToggle) {
    themeToggle.addEventListener('click', () => {
      const nextTheme = document.body.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      applyTheme(nextTheme, themeToggle);
    });
  }

  if (undoButton) undoButton.addEventListener('click', () => undoEdit(markdownInput, previewOutput));
  if (redoButton) redoButton.addEventListener('click', () => redoEdit(markdownInput, previewOutput));
  if (boldButton) boldButton.addEventListener('click', () => applyInlineFormat(markdownInput, previewOutput, '**', 'жирный текст'));
  if (italicButton) italicButton.addEventListener('click', () => applyInlineFormat(markdownInput, previewOutput, '*', 'курсив'));
  if (inlineCodeButton) inlineCodeButton.addEventListener('click', () => applyInlineCode(markdownInput, previewOutput));
  if (superscriptButton) superscriptButton.addEventListener('click', () => applySuperscript(markdownInput, previewOutput));
  if (subscriptButton) subscriptButton.addEventListener('click', () => applySubscript(markdownInput, previewOutput));
  if (heading1Button) heading1Button.addEventListener('click', () => applyHeading(markdownInput, previewOutput, 1));
  if (heading2Button) heading2Button.addEventListener('click', () => applyHeading(markdownInput, previewOutput, 2));
  if (heading3Button) heading3Button.addEventListener('click', () => applyHeading(markdownInput, previewOutput, 3));
  if (heading4Button) heading4Button.addEventListener('click', () => applyHeading(markdownInput, previewOutput, 4));
  if (cutButton) {
    cutButton.addEventListener('click', async () => {
      await cutSelection(markdownInput);
      afterEdit(markdownInput, previewOutput);
    });
  }
  if (copyButton) copyButton.addEventListener('click', async () => await copySelection(markdownInput));
  if (pasteButton) pasteButton.addEventListener('click', async () => await pasteClipboard(markdownInput, previewOutput));
  if (unorderedListButton) unorderedListButton.addEventListener('click', () => applyLinePrefix(markdownInput, previewOutput, '- '));
  if (orderedListButton) orderedListButton.addEventListener('click', () => applyOrderedList(markdownInput, previewOutput));
  if (quoteButton) quoteButton.addEventListener('click', () => applyLinePrefix(markdownInput, previewOutput, '> '));
  if (codeButton) codeButton.addEventListener('click', () => applyCodeBlock(markdownInput, previewOutput));
  if (hrButton) hrButton.addEventListener('click', () => insertHorizontalRule(markdownInput, previewOutput));
  if (imageButton) imageButton.addEventListener('click', () => insertImage(markdownInput, previewOutput));
  if (linkButton) linkButton.addEventListener('click', () => insertLink(markdownInput, previewOutput));
  const tableBlankButton = document.getElementById('tableBlankButton');
  const tableFromTextButton = document.getElementById('tableFromTextButton');
  if (tableBlankButton) tableBlankButton.addEventListener('click', () => openTableBlankDialog());
  if (tableFromTextButton) tableFromTextButton.addEventListener('click', () => openTableFromTextDialog());
  if (document.getElementById('strikethroughButton')) {
    document.getElementById('strikethroughButton').addEventListener('click', () => applyStrikethrough(markdownInput, previewOutput));
  }
  if (document.getElementById('highlightButton')) {
    document.getElementById('highlightButton').addEventListener('click', () => applyHighlight(markdownInput, previewOutput));
  }
  if (document.getElementById('taskListButton')) {
    document.getElementById('taskListButton').addEventListener('click', () => applyTaskList(markdownInput, previewOutput));
  }

  /* ——— View mode toggle ——— */
  const viewModes = ['both', 'editor-only', 'preview-only'];
  let viewModeIndex = 0;
  const viewModeToggle = document.getElementById('viewModeToggle');
  const splitPanes = document.getElementById('splitPanes');

  function applyViewMode() {
    if (!splitPanes) return;
    splitPanes.classList.remove('view-editor-only', 'view-preview-only');
    const mode = viewModes[viewModeIndex];
    if (mode === 'editor-only') splitPanes.classList.add('view-editor-only');
    else if (mode === 'preview-only') splitPanes.classList.add('view-preview-only');
    if (viewModeToggle) {
      const labels = { 'both': 'Вид', 'editor-only': 'Только ред.', 'preview-only': 'Только прев.' };
      viewModeToggle.textContent = labels[mode] || 'Вид';
    }
    localStorage.setItem('md-editor-view-mode', String(viewModeIndex));
  }

  if (viewModeToggle) {
    viewModeToggle.addEventListener('click', () => {
      viewModeIndex = (viewModeIndex + 1) % viewModes.length;
      applyViewMode();
    });
  }
  const savedViewMode = parseInt(localStorage.getItem('md-editor-view-mode') || '0', 10);
  if (savedViewMode >= 0 && savedViewMode < viewModes.length) viewModeIndex = savedViewMode;
  applyViewMode();

  /* ——— Fullscreen ——— */
  const fullscreenButton = document.getElementById('fullscreenButton');
  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
      document.body.classList.add('is-fullscreen');
    } else {
      document.exitFullscreen().catch(() => {});
      document.body.classList.remove('is-fullscreen');
    }
  }
  if (fullscreenButton) fullscreenButton.addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) document.body.classList.remove('is-fullscreen');
  });

  /* ——— Auto-close brackets and quotes ——— */
  const AUTO_CLOSE_MAP = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'", '`': '`' };
  markdownInput.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const close = AUTO_CLOSE_MAP[event.key];
    if (!close) return;
    const { start, end, selected } = getSelectionData(markdownInput);
    if (selected) return;
    event.preventDefault();
    markdownInput.value = markdownInput.value.slice(0, start) + event.key + close + markdownInput.value.slice(end);
    markdownInput.setSelectionRange(start + 1, start + 1);
    scheduleAutosave();
  });

  /* ——— Ctrl+Tab: MRU tab switching ——— */
  const originalActivateTab = activateTab;

  if (newButton) newButton.addEventListener('click', () => openNewTab());
  if (openButton) openButton.addEventListener('click', () => openFile());
  if (saveButton) saveButton.addEventListener('click', () => saveFile(markdownInput));
  if (saveAsButton) saveAsButton.addEventListener('click', () => saveFileAs(markdownInput));
  if (exportButton) exportButton.addEventListener('click', () => exportHtml(markdownInput));
  if (exportDocxButton) exportDocxButton.addEventListener('click', () => exportDocx(markdownInput));
  if (exportPdfButton) exportPdfButton.addEventListener('click', () => exportPdf(markdownInput));

  if (newIconButton) newIconButton.addEventListener('click', () => openNewTab());
  if (openIconButton) openIconButton.addEventListener('click', () => openFile());
  if (saveIconButton) saveIconButton.addEventListener('click', () => saveFile(markdownInput));
  if (saveAsIconButton) saveAsIconButton.addEventListener('click', () => saveFileAs(markdownInput));

  if (outlineToggle) {
    outlineToggle.addEventListener('click', () => {
      const layout = document.getElementById('editorLayout');
      const next = layout?.classList.contains('outline-collapsed');
      setOutlineVisible(Boolean(next));
    });
  }
  if (insertTocButton) {
    insertTocButton.addEventListener('click', () => {
      applyTocToDocument(markdownInput, previewOutput, { onlyUpdate: false });
    });
  }
  if (refreshTocButton) {
    refreshTocButton.addEventListener('click', () => {
      applyTocToDocument(markdownInput, previewOutput, { onlyUpdate: true });
    });
  }
  if (outlineNav) {
    outlineNav.addEventListener('click', (event) => {
      const item = event.target.closest('.outline-item');
      if (!item) return;
      const lineIndex = Number(item.dataset.lineIndex);
      const headings = extractHeadings(markdownInput.value || '', { skipTocBlock: true });
      const heading = headings.find((entry) => entry.lineIndex === lineIndex);
      if (heading) jumpToHeading(markdownInput, previewOutput, heading);
    });
  }

  if (findNextButton) findNextButton.addEventListener('click', () => findNext(markdownInput));
  if (replaceOneButton) replaceOneButton.addEventListener('click', () => replaceOne(markdownInput, previewOutput));
  if (replaceAllButton) replaceAllButton.addEventListener('click', () => replaceAll(markdownInput, previewOutput));

  if (searchInput) {
    searchInput.addEventListener('input', () => updateSearchMatchInfo(markdownInput));
    searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        findNext(markdownInput);
      }
    });
  }
  if (replaceInput) {
    replaceInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        replaceOne(markdownInput, previewOutput);
      }
    });
  }

  if (previewOutput) {
    previewOutput.addEventListener('click', async (event) => {
      if (handlePreviewLinkClick(event, previewOutput)) return;

      const wrapBtn = event.target.closest('.wrap-code-button');
      if (wrapBtn instanceof HTMLButtonElement) {
        toggleCodeWrap();
        return;
      }
      const codeBtn = event.target.closest('.copy-code-button');
      if (codeBtn instanceof HTMLButtonElement) {
        const pre = codeBtn.closest('pre');
        if (!pre) return;
        const code = pre.querySelector('code');
        if (!code) return;
        const success = await copyTextToClipboard(code.innerText);
        codeBtn.textContent = success ? 'Copied' : 'Copy';
        if (success) {
          setTimeout(() => { codeBtn.textContent = 'Copy'; }, 1200);
        }
        return;
      }
      const tableBtn = event.target.closest('.copy-table-button');
      if (tableBtn instanceof HTMLButtonElement) {
        const wrapper = tableBtn.closest('.table-wrapper');
        if (!wrapper) return;
        const table = wrapper.querySelector('table');
        if (!table) return;
        const html = table.outerHTML;
        const rows = [...table.querySelectorAll('tr')];
        const text = rows.map((row) => {
          const cells = [...row.querySelectorAll('th, td')];
          return cells.map((cell) => cell.textContent.trim()).join('\t');
        }).join('\n');
        let success = false;
        if (navigator.clipboard?.write) {
          await navigator.clipboard.write([
            new ClipboardItem({
              'text/html': new Blob([html], { type: 'text/html' }),
              'text/plain': new Blob([text], { type: 'text/plain' })
            })
          ]);
          success = true;
        } else {
          success = await copyTextToClipboard(text);
        }
        tableBtn.textContent = success ? 'Copied' : 'Copy';
        if (success) {
          setTimeout(() => { tableBtn.textContent = 'Copy'; }, 1200);
        }
      }
    });

    // Middle-click / auxclick on links
    previewOutput.addEventListener('auxclick', (event) => {
      if (event.button !== 1) return;
      const anchor = event.target.closest?.('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const hrefAttr = anchor.getAttribute('href') || '';
      if (!hrefAttr || hrefAttr.startsWith('#')) return;
      event.preventDefault();
      const url = resolvePreviewLinkHref(hrefAttr, anchor);
      if (url) void openUrlExternally(url);
    });
  }

  document.addEventListener('keydown', (event) => {
    const target = event.target;
    const inSearchField = target === searchInput || target === replaceInput;

    /* ——— Ctrl+Tab: MRU tab switching ——— */
    if ((event.ctrlKey || event.metaKey) && event.code === 'Tab' && !inSearchField) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (tabs.length > 1) {
        const currentIdx = tabUsageOrder.indexOf(activeTabId);
        const nextIdx = event.shiftKey
          ? (currentIdx - 1 + tabUsageOrder.length) % tabUsageOrder.length
          : (currentIdx + 1) % tabUsageOrder.length;
        const nextId = tabUsageOrder[nextIdx];
        if (nextId && nextId !== activeTabId) {
          if (activeTabId) persistActiveTabFromEditor(markdownInput);
          activateTab(nextId);
          trackTabUsage(nextId);
        }
      }
      return;
    }

    /* Alt+1..4: headings (before ctrl-only guard) */
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const headingLevel = { '1': 1, '2': 2, '3': 3, '4': 4 }[event.key];
      if (headingLevel) {
        event.preventDefault();
        applyHeading(markdownInput, previewOutput, headingLevel);
        return;
      }
    }

    if (!event.ctrlKey && !event.metaKey) return;
    const code = event.code;

    /* ——— Ctrl+N: new tab (prevent browser new window) ——— */
    if (code === 'KeyN' && !event.shiftKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      openNewTab();
      return;
    }
    /* ——— Ctrl+O: open file ——— */
    if (code === 'KeyO' && !event.shiftKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void openFile();
      return;
    }
    /* ——— Ctrl+Shift+N / Ctrl+Shift+T: prevent browser behavior ——— */
    if (code === 'KeyN' && event.shiftKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (code === 'KeyT' && event.shiftKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }

    if (code === 'KeyB' && !inSearchField) {
      event.preventDefault();
      applyInlineFormat(markdownInput, previewOutput, '**', 'жирный текст');
    }
    if (code === 'KeyI' && !inSearchField) {
      event.preventDefault();
      applyInlineFormat(markdownInput, previewOutput, '*', 'курсив');
    }
    if (code === 'KeyS') {
      event.preventDefault();
      if (event.shiftKey) {
        saveFileAs(markdownInput);
      } else {
        saveFile(markdownInput);
      }
    }
    if (code === 'KeyF') {
      event.preventDefault();
      searchInput?.focus();
      searchInput?.select();
    }
    if (code === 'KeyH') {
      event.preventDefault();
      replaceInput?.focus();
      replaceInput?.select();
    }
    if (code === 'KeyT') {
      event.preventDefault();
      openNewTab();
    }
    if (code === 'KeyW') {
      event.preventDefault();
      if (activeTabId) closeTabById(activeTabId);
    }
    if (code === 'KeyZ' && !event.shiftKey && !inSearchField) {
      event.preventDefault();
      undoEdit(markdownInput, previewOutput);
    }
    if ((code === 'KeyY' || (code === 'KeyZ' && event.shiftKey)) && !inSearchField) {
      event.preventDefault();
      redoEdit(markdownInput, previewOutput);
    }
    /* Strikethrough: Ctrl+Shift+X */
    if (code === 'KeyX' && event.shiftKey && !inSearchField) {
      event.preventDefault();
      applyStrikethrough(markdownInput, previewOutput);
    }
    /* Highlight: Ctrl+Shift+H */
    if (code === 'KeyH' && event.shiftKey && !inSearchField) {
      event.preventDefault();
      applyHighlight(markdownInput, previewOutput);
    }
    /* F11: fullscreen */
    if (code === 'F11') {
      event.preventDefault();
      toggleFullscreen();
    }
  }, { capture: true });

  const refreshCursorLine = () => {
    updateLineNumbers(markdownInput);
    updateCursorPosition(markdownInput);
    updateFormatToolbar(markdownInput);
    updateOutlineActive(markdownInput);
  };

  markdownInput.addEventListener('input', () => {
    recordHistory(markdownInput);
    afterEdit(markdownInput, previewOutput);
    updateSearchMatchInfo(markdownInput);
  });

  markdownInput.addEventListener('click', refreshCursorLine);
  markdownInput.addEventListener('keyup', () => {
    refreshCursorLine();
    updateSearchMatchInfo(markdownInput);
  });
  markdownInput.addEventListener('mouseup', refreshCursorLine);
  document.addEventListener('selectionchange', () => {
    if (document.activeElement === markdownInput) {
      refreshCursorLine();
      updateSearchMatchInfo(markdownInput);
    }
  });

  markdownInput.addEventListener('scroll', () => {
    const lineNumbers = document.getElementById('lineNumbers');
    if (lineNumbers) lineNumbers.scrollTop = markdownInput.scrollTop;
    const tab = getActiveTab();
    if (tab) tab.scrollTop = markdownInput.scrollTop;
  });

  /* ——— Context menu ——— */
  const ctxMenu = document.createElement('div');
  ctxMenu.className = 'ctx-menu';
  document.body.appendChild(ctxMenu);

  const ctxItems = [
    { icon: 'B', label: 'Жирный', action: () => applyInlineFormat(markdownInput, previewOutput, '**', 'жирный текст') },
    { icon: 'I', label: 'Курсив', action: () => applyInlineFormat(markdownInput, previewOutput, '*', 'курсив') },
    { icon: '<s>S</s>', label: 'Зачёркивание', action: () => applyStrikethrough(markdownInput, previewOutput) },
    { icon: '<span style="background:#eab308;color:#000;padding:0 2px;border-radius:3px;font-size:11px">H</span>', label: 'Подсветка', action: () => applyHighlight(markdownInput, previewOutput) },
    { icon: '`', label: 'Инлайн-код', action: () => applyInlineCode(markdownInput, previewOutput) },
    { divider: true },
    { icon: '•', label: 'Маркированный список', action: () => applyLinePrefix(markdownInput, previewOutput, '- ') },
    { icon: '1.', label: 'Нумерованный список', action: () => applyOrderedList(markdownInput, previewOutput) },
    { icon: '☑', label: 'Список задач', action: () => applyTaskList(markdownInput, previewOutput) },
    { divider: true },
    { icon: 'x²', label: 'Верхний индекс', action: () => applySuperscript(markdownInput, previewOutput) },
    { icon: 'x₂', label: 'Нижний индекс', action: () => applySubscript(markdownInput, previewOutput) },
    { divider: true },
    { icon: '❝', label: 'Цитата', action: () => applyQuote(markdownInput, previewOutput) },
    { icon: '&lt;/&gt;', label: 'Блок кода', action: () => applyCodeBlock(markdownInput, previewOutput) },
    { divider: true },
    { icon: '🔗', label: 'Ссылка', action: () => applyLink(markdownInput, previewOutput) },
    { icon: '▣', label: 'Изображение', action: () => applyImage(markdownInput, previewOutput) },
    { divider: true },
    { icon: '▦', label: 'В таблицу', action: () => openTableFromTextDialog() },
    { icon: '⊞', label: 'Пустая таблица', action: () => openTableBlankDialog() },
  ];

  ctxItems.forEach((item) => {
    if (item.divider) {
      const div = document.createElement('div');
      div.className = 'ctx-menu-divider';
      ctxMenu.appendChild(div);
      return;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ctx-menu-item';
    btn.innerHTML = `<span class="ctx-icon">${item.icon}</span><span>${item.label}</span>`;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      closeCtxMenu();
      markdownInput.focus();
      item.action();
    });
    ctxMenu.appendChild(btn);
  });

  function closeCtxMenu() {
    ctxMenu.classList.remove('open');
  }

  markdownInput.addEventListener('contextmenu', (e) => {
    const hasSelection = markdownInput.selectionStart !== markdownInput.selectionEnd;
    if (!hasSelection) return;
    e.preventDefault();
    const x = Math.min(e.clientX, window.innerWidth - 200);
    const y = Math.min(e.clientY, window.innerHeight - ctxMenu.children.length * 32 - 16);
    ctxMenu.style.left = x + 'px';
    ctxMenu.style.top = y + 'px';
    ctxMenu.classList.add('open');
  });

  document.addEventListener('click', (e) => {
    if (!ctxMenu.contains(e.target)) closeCtxMenu();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeCtxMenu();
  });
});
