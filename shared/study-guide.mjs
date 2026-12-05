/** Shared Web-standard validator for interactive Study Guide HTML & PDF artifacts. */
export const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const VERSION_REGEX = /^v\d+(?:\.\d+)?$/;
export const MAX_GUIDE_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_GUIDE_PDF_BYTES = 24 * 1024 * 1024;
export const SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/;

/** @param {unknown} value */
export function validateSlug(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 3 || trimmed.length > 80 || !SLUG_REGEX.test(trimmed)) return null;
  return trimmed;
}

/** @param {unknown} value */
export function validateVersion(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 2 || trimmed.length > 16 || !VERSION_REGEX.test(trimmed)) return null;
  return trimmed;
}

/** @param {Uint8Array} bytes */
async function sha256Hex(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** @param {Uint8Array} bytes */
async function sha256Base64(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
  let binary = '';
  for (let i = 0; i < hash.length; i++) binary += String.fromCharCode(hash[i]);
  return btoa(binary);
}

/** @param {Uint8Array | ArrayBuffer} input */
function toBytes(input) {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

/** @param {Uint8Array | ArrayBuffer} input */
export async function validateStudyGuideHtml(input) {
  const bytes = toBytes(input);
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_GUIDE_HTML_BYTES) {
    throw new Error('Study guide HTML must be between 1 byte and 2 MiB.');
  }
  let html;
  try {
    html = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    throw new Error('Study guide HTML must be valid UTF-8.');
  }
  if (html.includes('\0')) throw new Error('Study guide HTML contains an invalid null byte.');
  if (!/^\s*<!doctype\s+html>/i.test(html)) {
    throw new Error('Study guide HTML must start with a <!DOCTYPE html> declaration.');
  }

  const openScripts = html.match(/<script\b/gi) ?? [];
  const closeScripts = html.match(/<\/script\s*>/gi) ?? [];
  if (openScripts.length !== closeScripts.length) {
    throw new Error('Study guide HTML contains malformed or unclosed <script> tags.');
  }
  if (openScripts.length > 1) {
    throw new Error('Study guide HTML may include at most one inline <script> block.');
  }

  /** @type {string | null} */
  let scriptSha256 = null;
  const scriptRegex = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;
  const matchedScripts = [...html.matchAll(scriptRegex)];
  if (matchedScripts.length !== openScripts.length) {
    throw new Error('Study guide HTML contains unsupported <script> markup.');
  }
  if (matchedScripts.length === 1) {
    const attrs = matchedScripts[0][1].trim();
    if (attrs && !/^type\s*=\s*(?:"text\/javascript"|'text\/javascript'|text\/javascript)$/i.test(attrs)) {
      throw new Error('Study guide inline <script> may not declare src, nonce, module, or custom attributes.');
    }
    const scriptBody = matchedScripts[0][2];
    if (/<script\b|<\/script/i.test(scriptBody)) {
      throw new Error('Study guide inline <script> may not contain nested script tags.');
    }
    scriptSha256 = await sha256Base64(new TextEncoder().encode(scriptBody));
    if (!SHA256_BASE64.test(scriptSha256)) {
      throw new Error('Study guide script integrity hash could not be computed.');
    }
  }

  const withoutScripts = html.replace(scriptRegex, '');
  const openStyles = withoutScripts.match(/<style\b/gi) ?? [];
  const closeStyles = withoutScripts.match(/<\/style\s*>/gi) ?? [];
  if (openStyles.length !== closeStyles.length) {
    throw new Error('Study guide HTML contains malformed or unclosed <style> tags.');
  }
  const styleRegex = /<style\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/style\s*>/gi;
  const matchedStyles = [...withoutScripts.matchAll(styleRegex)];
  if (matchedStyles.length !== openStyles.length) {
    throw new Error('Study guide HTML contains unsupported <style> markup.');
  }
  for (const [, rawStyleAttrs, css] of matchedStyles) {
    const attrs = rawStyleAttrs.trim();
    if (attrs && !/^type\s*=\s*(?:"text\/css"|'text\/css'|text\/css)$/i.test(attrs)) {
      throw new Error('Study guide <style> blocks must not carry custom attributes.');
    }
    if (/@import\b/i.test(css)) {
      throw new Error('Study guide <style> blocks must not use @import.');
    }
    if (/\burl\(\s*['"]?(?:https?:|\/\/)/i.test(css)) {
      throw new Error('Study guide <style> blocks must not reference external URLs.');
    }
    if (/expression\s*\(/i.test(css)) {
      throw new Error('Study guide <style> blocks contain disallowed expressions.');
    }
  }

  const withoutStyles = withoutScripts.replace(styleRegex, '');
  if ((withoutStyles.match(/<!--/g)?.length ?? 0) !== (withoutStyles.match(/-->/g)?.length ?? 0)) {
    throw new Error('Study guide HTML contains unclosed HTML comments.');
  }
  const markupOnly = withoutStyles.replace(/<!--[\s\S]*?-->/g, '');
  if (/<(?:iframe|object|embed|applet|base|form)\b/i.test(markupOnly)) {
    throw new Error('Study guide HTML contains forbidden embedded or form tags.');
  }
  if (/<meta\b[^>]*http-equiv\s*=\s*['"]?\s*refresh/i.test(markupOnly)) {
    throw new Error('Study guide HTML must not contain meta refresh directives.');
  }

  const tagRegex = /<([a-z][a-z0-9:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  const attrRegex = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const [, rawTag, rawAttrs] of markupOnly.matchAll(tagRegex)) {
    const tag = rawTag.toLowerCase();
    for (const [, rawName, dq, sq, uq] of rawAttrs.matchAll(attrRegex)) {
      const name = rawName.toLowerCase();
      if (name === '/') continue;
      const value = dq ?? sq ?? uq ?? '';
      if (/^on[a-z0-9_-]*$/i.test(name)) {
        throw new Error(`Study guide HTML must not contain inline event handler (${name}).`);
      }
      if (name === 'style' && (/@import\b|expression\s*\(|\burl\(\s*['"]?(?:https?:|\/\/)/i.test(value))) {
        throw new Error('Study guide HTML inline styles must not load external subresources.');
      }
      if (['href', 'src', 'xlink:href', 'srcset', 'poster', 'data', 'action', 'formaction'].includes(name)) {
        if (/(?:javascript|vbscript)\s*:/i.test(value)) {
          throw new Error(`Study guide HTML contains disallowed script URI in ${name}.`);
        }
        const trimmedVal = value.trim();
        const isExternal = /^(?:https?:|\/\/)/i.test(trimmedVal) || (name === 'srcset' && /(?:https?:|\/\/)/i.test(trimmedVal));
        if (isExternal && !(tag === 'a' && name === 'href')) {
          throw new Error(`Study guide HTML must not load external subresources via ${tag}[${name}].`);
        }
      }
    }
  }

  return {
    html,
    byteLength: bytes.byteLength,
    htmlSha256: await sha256Hex(bytes),
    scriptSha256,
  };
}

/** @param {Uint8Array | ArrayBuffer} input */
export async function validateStudyGuidePdf(input) {
  const bytes = toBytes(input);
  if (bytes.byteLength < 5 || bytes.byteLength > MAX_GUIDE_PDF_BYTES) {
    throw new Error('Study guide PDF must be between 5 bytes and 24 MiB.');
  }
  const magic = [0x25, 0x50, 0x44, 0x46, 0x2d];
  if (!magic.every((b, i) => bytes[i] === b)) {
    throw new Error('Study guide PDF does not start with a valid %PDF- signature.');
  }
  return {
    byteLength: bytes.byteLength,
    pdfSha256: await sha256Hex(bytes),
  };
}
