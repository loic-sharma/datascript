import createDOMPurify, { type DOMPurify } from "dompurify";
import { Marked } from "marked";

const ALLOWED_TAGS = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "br",
  "hr",
  "blockquote",
  "pre",
  "code",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "a",
  "strong",
  "b",
  "em",
  "i",
  "del",
  "s",
  "sub",
  "sup",
  "mark",
  "kbd",
  "span",
  "div",
  "details",
  "summary",
  "img",
  "input",
];

const ALLOWED_ATTR = [
  "href",
  "title",
  "alt",
  "src",
  "width",
  "height",
  "align",
  "colspan",
  "rowspan",
  "start",
  "type",
  "checked",
  "disabled",
  "open",
  "rel",
  "target",
  "class",
];

const gfmMarked = new Marked({
  gfm: true,
  breaks: false,
});

// Allowlist raster `data:image/*` types only (explicitly blocking `data:image/svg+xml` and
// non-image `data:` URIs per M4-15 / WEB_UI.md §4.2).
const DATA_IMAGE_SRC_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp)(?:;[^,]*)?,/i;
const BLOB_SRC_RE = /^blob:/i;
const SAFE_HREF_RE = /^(?:https?:|mailto:|#)/i;
const EXTERNAL_HREF_RE = /^https?:/i;
// Extends DOMPurify's default `IS_ALLOWED_URI` with `blob:` and raster `data:image/*` while
// preserving non-URI attribute values (such as `type="checkbox"` or `alt="chart"`). Per-element
// allowlists for `<img src>` and `<a href>` are strictly enforced in `afterSanitizeAttributes`.
const DOMPURIFY_URI_RE =
  /^(?:(?:https?|mailto|blob):|data:image\/(?:png|jpe?g|gif|webp|avif|bmp)(?:;[^,]*)?,|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i;
// Strip ASCII control characters and whitespace before scheme checks so obfuscated payloads
// like `java\tscript:` or ` https://` cannot bypass prefix matching.
const CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007f]+/g;

/**
 * Returns `true` iff `rawSrc` is an allowed inline image URI (`data:image/...` or `blob:`).
 * Blocks external `http(s)://`, protocol-relative `//`, relative workspace paths, and
 * non-image `data:` URIs (WEB_UI.md §4.2).
 */
export function isAllowedMarkdownImageSrc(rawSrc: string | null): boolean {
  if (!rawSrc) {
    return false;
  }
  const normalized = rawSrc.replace(CONTROL_OR_SPACE_RE, "");
  return DATA_IMAGE_SRC_RE.test(normalized) || BLOB_SRC_RE.test(normalized);
}

/**
 * Returns `true` iff `rawHref` uses a safe link scheme (`http:`, `https:`, `mailto:`, or `#`).
 */
export function isAllowedMarkdownHref(rawHref: string | null): boolean {
  if (!rawHref) {
    return false;
  }
  const normalized = rawHref.replace(CONTROL_OR_SPACE_RE, "");
  return SAFE_HREF_RE.test(normalized);
}

let cachedPurifier: DOMPurify | null = null;
let cachedWindowRef: unknown = null;

function getPurifier(): DOMPurify {
  if (typeof window === "undefined") {
    throw new Error(
      "renderSanitizedMarkdown requires a DOM window (browser or happy-dom/jsdom).",
    );
  }
  if (cachedPurifier && cachedWindowRef === window) {
    return cachedPurifier;
  }

  const purifier = createDOMPurify(window);

  purifier.addHook("afterSanitizeAttributes", (node) => {
    if (node.nodeType !== 1) {
      return;
    }
    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (tag === "img") {
      const src = el.getAttribute("src");
      if (!isAllowedMarkdownImageSrc(src)) {
        el.remove();
        return;
      }
      el.removeAttribute("srcset");
    } else if (tag === "input") {
      if (el.getAttribute("type")?.toLowerCase() !== "checkbox") {
        el.remove();
        return;
      }
      el.setAttribute("disabled", "");
    } else if (tag === "a") {
      const href = el.getAttribute("href");
      if (!isAllowedMarkdownHref(href)) {
        el.removeAttribute("href");
        el.removeAttribute("target");
        el.removeAttribute("rel");
      } else if (
        href &&
        EXTERNAL_HREF_RE.test(href.replace(CONTROL_OR_SPACE_RE, ""))
      ) {
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noopener noreferrer");
      } else {
        el.removeAttribute("target");
        el.removeAttribute("rel");
      }
    }

    // Restrict `class` to safe code-language / GFM markers.
    if (el.hasAttribute("class")) {
      const safeClasses = (el.getAttribute("class") ?? "")
        .split(/\s+/)
        .filter((cls) => /^language-[a-z0-9_+-]+$/i.test(cls));
      if (safeClasses.length > 0) {
        el.setAttribute("class", safeClasses.join(" "));
      } else {
        el.removeAttribute("class");
      }
    }
  });

  cachedPurifier = purifier;
  cachedWindowRef = window;
  return purifier;
}

/**
 * Parses GFM Markdown with `marked` and sanitizes the HTML with DOMPurify:
 * - Strips scripts, iframes, objects, inline event handlers, and unsafe `javascript:`/`data:` links.
 * - Blocks external `http(s)://` and relative workspace images, permitting only inline `data:image/`
 *   and `blob:` images (WEB_UI.md §4.2).
 */
export function renderSanitizedMarkdown(source: string): string {
  if (source.trim().length === 0) {
    return "";
  }
  const rawHtml = gfmMarked.parse(source, { async: false });
  const purifier = getPurifier();
  return purifier.sanitize(rawHtml, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    ALLOWED_URI_REGEXP: DOMPURIFY_URI_RE,
  });
}
