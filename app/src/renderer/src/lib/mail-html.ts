import DOMPurify from 'dompurify';

/**
 * Rich mail for the Email Inbox (TASK-157, PLAN section 7a). DOMPurify alone keeps remote images, style, <style> and
 * links, so this config removes every way the mail could load something:
 * - no style, link, meta, base, form, media, frame, object, embed, svg or math elements;
 * - no style, srcset, background, poster, href, action, ping or data attributes;
 * - an image stays only with an inline data: picture (png, jpeg, gif, webp); any other src is removed;
 * - a link becomes plain text with its address after it, so a click opens nothing.
 * The result goes only into a sandboxed frame (no scripts, no same origin) with its own CSP: default-src 'none'.
 */
const FORBID_TAGS = ['style', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'frame', 'frameset', 'object', 'embed', 'video', 'audio', 'source', 'track', 'picture', 'svg', 'math', 'script', 'noscript', 'template', 'applet', 'portal'];
const FORBID_ATTR = ['style', 'srcset', 'background', 'poster', 'href', 'xlink:href', 'action', 'formaction', 'ping', 'data', 'srcdoc', 'lowsrc', 'dynsrc', 'longdesc', 'usemap', 'cite', 'codebase', 'manifest', 'profile'];
const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;

export function cleanMailHtml(html: string): string {
  const purify = DOMPurify();
  purify.addHook('uponSanitizeElement', (node, data) => {
    // A link keeps its words and shows where it pointed, as text.
    if (data.tagName === 'a' && node instanceof Element) {
      const href = node.getAttribute('href');
      const span = node.ownerDocument.createElement('span');
      span.textContent = `${node.textContent ?? ''}${href ? ` [${href}]` : ''}`;
      node.replaceWith(span);
    }
  });
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (node instanceof Element && node.hasAttribute('src')) {
      const src = node.getAttribute('src') ?? '';
      if (!(node.tagName === 'IMG' && DATA_IMAGE.test(src))) node.removeAttribute('src');
    }
  });
  return purify.sanitize(html, { FORBID_TAGS, FORBID_ATTR, ALLOW_DATA_ATTR: false, ALLOW_UNKNOWN_PROTOCOLS: false, WHOLE_DOCUMENT: false });
}

export const MAIL_FRAME_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/** The whole frame document: our CSP first, our own base style, then the cleaned mail. */
export function mailFrameDoc(clean: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${MAIL_FRAME_CSP}"><meta name="referrer" content="no-referrer"><style>body{font-family:"Segoe UI",system-ui,sans-serif;font-size:14px;line-height:1.5;color:#1d2433;margin:12px;word-wrap:break-word}img{max-width:100%}</style></head><body>${clean}</body></html>`;
}
