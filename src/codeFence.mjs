/**
 * Fence language for a selected block.
 * Only php, js, html, and css are guessed. Anything uncertain stays text.
 * @param {string} source
 * @returns {'php'|'js'|'html'|'css'|'text'}
 */
export function detectFenceLanguage(source) {
  const text = String(source ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) return 'text';
  if (isPhp(text)) return 'php';
  if (isHtml(text) && (!isJs(text) || /^\s*</.test(text))) return 'html';
  if (isCss(text) && !isJs(text)) return 'css';
  if (isJs(text)) return 'js';
  return 'text';
}

/**
 * @param {string} content selected text, or the placeholder when nothing is selected
 * @returns {{ formatted: string, lang: string, contentStart: number, contentEnd: number }}
 */
export function wrapCodeBlock(content) {
  const body = content ?? '';
  const lang = detectFenceLanguage(body);
  const formatted = `\`\`\`${lang}\n${body}\n\`\`\``;
  const contentStart = lang.length + 4;
  return {
    formatted,
    lang,
    contentStart,
    contentEnd: contentStart + body.length
  };
}

const HTML_TAG = /<\/?(?:!DOCTYPE|html|head|body|div|span|p|a|ul|ol|li|table|thead|tbody|tr|td|th|section|article|header|footer|nav|main|button|input|form|img|picture|source|h[1-6]|br|hr|pre|code|script|style|link|meta|title|label|select|option|textarea|strong|em|blockquote|figure|figcaption|svg|path|iframe|canvas|video|audio|small|dl|dt|dd)\b[^>]*>/i;

function isPhp(text) {
  if (/<\?(?:php|=)/i.test(text)) return true;
  if (!/\$[A-Za-z_][A-Za-z0-9_]*/.test(text)) return false;
  return /\$[A-Za-z_][A-Za-z0-9_]*\s*(?:=|->)/.test(text)
    || /\b(?:echo|print)\s+\$[A-Za-z_]/.test(text)
    || /\bfunction\s+[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\$/.test(text);
}

function isHtml(text) {
  return HTML_TAG.test(text);
}

function isJs(text) {
  return /(?:\b(?:const|let|var)\s+[\w$]|\bfunction\s*[({\w]|\bclass\s+[A-Za-z_][\w]*\s*(?:extends\s+[A-Za-z_][\w]*\s*)?\{|\bexport\s+(?:default\b|\{|\*|function|class|const|let|var|async)|\bimport\s+[\w*{]|\bimport\s*\(|=>|\bconsole\s*\.|\bdocument\s*\.|\bwindow\s*\.|\basync\s+function\b|===|!==|\b(?:if|for|while|switch|catch)\s*\()/.test(text);
}

function isCss(text) {
  const declLines = text.match(/^[ \t]*-?[a-zA-Z_][\w-]*\s*:\s*[^;{}\n]+;\s*$/gm);
  if (declLines && declLines.length >= 2) return true;
  if (!/\{[\s\S]*\}/.test(text)) return false;
  const hasSelector = /(?:^|[\n{])\s*(?:[.#@*]|::?[a-zA-Z-]|[a-zA-Z*][\w-]*|\[[^\]]+\])[^{;\n]*\{/.test(text);
  if (!hasSelector) return false;
  return /[a-zA-Z-][a-zA-Z0-9-]*\s*:\s*[^;{}\n]+/.test(text);
}
