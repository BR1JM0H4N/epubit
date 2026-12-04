/**
 * epubit — Client-side EPUB 3 builder library
 * Features: full HTML sanitizer, cover page, hard-coded TOC page, images, tables, links, CSS
 *
 * Usage:
 *   const book = new EBook({ title: "My Book", author: "Jane Doe" });
 *   book.addCSS("style.css", "body { font-family: serif; }");
 *   book.setCover(base64Img, "image/jpeg", "cover.jpg", { asPage: true });
 *   book.addTOCPage();
 *   book.addChapter("Chapter One", "<p>Hello world</p>", { css: ["style.css"] });
 *   await book.download();
 */

(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) {
    module.exports = factory();
  } else {
    root.EBook = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {

  "use strict";

  /* ═══════════════════════════════════════════════════════════════
     CONSTANTS & CDN
  ═══════════════════════════════════════════════════════════════ */

  const JSZIP_CDN = "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js";
  const JSZIP_SRI = "sha512-XMVd28F1oH/O71fzwBnV7HucLxVwtxf26XV8P4wPk26EDxuGZ91N8bsOttmnomcCD3CS5ZMRL50H0GgOHvegtg==";

  /** Optional environment overrides for non-browser use — see EBook.configure() */
  const env = {};
  const getJSZip         = () => env.JSZip         || (typeof JSZip         !== "undefined" ? JSZip         : undefined);
  const getDOMParser     = () => env.DOMParser     || (typeof DOMParser     !== "undefined" ? DOMParser     : undefined);
  const getXMLSerializer = () => env.XMLSerializer || (typeof XMLSerializer !== "undefined" ? XMLSerializer : undefined);

  function warn(msg) {
    if (typeof console !== "undefined" && console.warn) console.warn(msg);
  }

  /* ═══════════════════════════════════════════════════════════════
     SANITIZER  — allowlist-based, EPUB-safe
     Preserves: headings, paragraphs, tables, images, links,
                lists, blockquotes, code, figures, semantic tags
     Strips:    script, style, form, iframe, object, embed
     Fixes:     self-closing tags, relative hrefs, epub:type attr
  ═══════════════════════════════════════════════════════════════ */

  /**
   * Tags that are allowed in EPUB XHTML bodies.
   * Maps tagName → set of allowed attributes (null = any of the global ones).
   */
  const ALLOWED_TAGS = {
    /* structural */
    section: null, article: null, aside: null, main: null,
    header: null, footer: null, nav: null, div: null,
    /* block text */
    p: null, h1: null, h2: null, h3: null, h4: null, h5: null, h6: null,
    blockquote: ["cite"], pre: null, hr: null, br: null,
    details: null, summary: null,
    /* inline text */
    span: null, em: null, strong: null, b: null, i: null, u: null,
    s: null, del: ["cite", "datetime"], ins: ["cite", "datetime"],
    sup: null, sub: null, mark: null, small: null, abbr: ["title"],
    cite: null, q: ["cite"], dfn: ["title"], kbd: null, samp: null,
    code: null, var: null, time: ["datetime"],
    /* ruby */
    ruby: null, rt: null, rp: null,
    /* links */
    a: ["href", "rel", "epub:type", "title", "id"],
    /* images / media */
    img: ["src", "alt", "width", "height", "title"],
    figure: null, figcaption: null, picture: null,
    source: ["srcset", "media", "type"],
    /* lists */
    ul: null, ol: ["start", "reversed", "type"], li: ["value"], dl: null, dt: null, dd: null,
    /* tables */
    table: ["summary", "border", "cellpadding", "cellspacing"],
    caption: null, colgroup: ["span"], col: ["span", "width"],
    thead: null, tbody: null, tfoot: null,
    tr: null,
    th: ["colspan", "rowspan", "headers", "scope", "abbr"],
    td: ["colspan", "rowspan", "headers"],
  };

  /** Global attributes allowed on every element */
  const GLOBAL_ATTRS = new Set([
    "id", "class", "lang", "dir", "title", "epub:type",
    "xml:lang", "data-type", "role", "aria-label", "aria-describedby",
  ]);

  /** Attributes that carry URLs — will be validated */
  const URL_ATTRS = new Set(["href", "src", "srcset", "cite"]);

  /** Tags that are void in XHTML (must be self-closed) */
  const VOID_TAGS = new Set(["img", "br", "hr", "input", "meta", "link", "col", "source"]);

  /** Tags dropped together with all of their content */
  const BLOCK_ALL = new Set(["script", "style", "link", "meta", "form",
    "iframe", "frame", "frameset", "object", "embed",
    "applet", "base", "noscript", "canvas", "svg"]);

  const NODE_ELEMENT = 1, NODE_TEXT = 3, NODE_COMMENT = 8;

  /** Legacy length ("10", "10px") → "10px", else null */
  function legacyLength(value) {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(px)?\s*$/i.exec(value);
    return m ? m[1] + "px" : null;
  }

  /** Width/height value → CSS length ("50%", "20", "3em"), else null */
  function cssLength(value) {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(px|%|em|rem)?\s*$/i.exec(value);
    return m ? m[1] + (m[2] ? m[2].toLowerCase() : "px") : null;
  }

  /** Percent-encode spaces / non-ASCII in relative URLs (absolute URLs are left alone) */
  function fixRelativeUrl(value) {
    const v = value.trim();
    if (/^[a-z][a-z0-9+.\-]*:/i.test(v)) return value;
    return v.replace(/[^\x21-\x7E]/gu, c => {
      try { return encodeURIComponent(c); } catch (e) { return ""; }
    });
  }

  /**
   * Sanitize and convert an HTML string to EPUB-safe XHTML.
   *
   * @param {string} html     Raw HTML body content.
   * @returns {string}        Sanitized inner body HTML string (not a full document).
   */
  function sanitize(html) {
    if (!html || typeof html !== "string") return "";

    const DP = getDOMParser();
    if (!DP) {
      throw new Error("epubit: DOMParser is not available. Outside a browser call EBook.configure({ DOMParser, JSZip }).");
    }

    // Parse with DOMParser to get a real DOM tree
    const doc = new DP().parseFromString(
      `<html><body>${html}</body></html>`, "text/html"
    );

    function processNode(node, ctx) {
      // Text node — XML-escape and return
      if (node.nodeType === NODE_TEXT) return escXml(node.textContent);

      // Comment — strip
      if (node.nodeType === NODE_COMMENT) return "";

      // Only element nodes from here
      if (node.nodeType !== NODE_ELEMENT) return "";

      const tag = node.tagName.toLowerCase();

      // Hard-blocked tags — drop tag AND all content
      if (BLOCK_ALL.has(tag)) return "";

      // Unknown / not in allowlist — drop tag but keep children
      if (!Object.prototype.hasOwnProperty.call(ALLOWED_TAGS, tag)) {
        return Array.from(node.childNodes).map(c => processNode(c, ctx)).join("");
      }

      const allowedExtra = ALLOWED_TAGS[tag]; // null = only globals, or string array
      const attrParts = [];
      const styles    = [];
      let childCtx    = tag === "table" ? { pad: null } : ctx;

      for (const attr of node.attributes) {
        const name  = attr.name.toLowerCase();
        let   value = attr.value;

        // Check if attribute is allowed
        const isGlobal  = GLOBAL_ATTRS.has(name);
        const isTagSpec = Array.isArray(allowedExtra) && allowedExtra.includes(name);
        if (!isGlobal && !isTagSpec) continue;

        // Validate URL attributes
        if (URL_ATTRS.has(name)) {
          if (!isSafeUrl(value, name)) continue;
          if (name !== "srcset") value = fixRelativeUrl(value);
        }

        // Legacy presentational attributes → valid XHTML (inline style where it matters)
        if (tag === "table") {
          if (name === "summary") continue;
          if (name === "border" && value !== "" && value !== "1") continue;
          if (name === "cellspacing") {
            const l = legacyLength(value);
            if (l) styles.push(`border-spacing:${l}`);
            continue;
          }
          if (name === "cellpadding") {
            const l = legacyLength(value);
            if (l) childCtx = { pad: l };
            continue;
          }
        }
        if ((tag === "img" || tag === "col") && (name === "width" || name === "height")) {
          // img: plain integers are valid as-is; col width is obsolete; everything else → style
          if (!(tag === "img" && /^\d+$/.test(value))) {
            const l = cssLength(value);
            if (l) styles.push(`${name}:${l}`);
            continue;
          }
        }

        attrParts.push(`${name}="${escAttr(value)}"`);
      }

      if ((tag === "td" || tag === "th") && ctx && ctx.pad) styles.push(`padding:${ctx.pad}`);
      if (styles.length) attrParts.push(`style="${escAttr(styles.join(";"))}"`);

      // <img> without a usable src is invalid XHTML (e.g. its URL was blocked) → drop it
      if (tag === "img" && !attrParts.some(p => p.startsWith("src="))) return "";

      const attrStr = attrParts.length ? " " + attrParts.join(" ") : "";

      // Void elements
      if (VOID_TAGS.has(tag)) return `<${tag}${attrStr}/>`;

      const children = Array.from(node.childNodes).map(c => processNode(c, childCtx)).join("");
      return `<${tag}${attrStr}>${children}</${tag}>`;
    }

    return Array.from(doc.body.childNodes).map(n => processNode(n, { pad: null })).join("");
  }

  /**
   * Make raw (unsanitized) HTML well-formed XHTML without removing anything.
   * Already well-formed input is returned untouched.
   */
  function toWellFormed(html) {
    if (!html || typeof html !== "string") return "";
    html = stripInvalidXml(html);

    const DP = getDOMParser();
    if (!DP) return html;

    const wrap = c => `<div xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">${c}</div>`;
    try {
      const d = new DP().parseFromString(wrap(html), "application/xhtml+xml");
      if (!d.getElementsByTagName("parsererror").length) return html;
    } catch (e) { /* not well-formed → repair below */ }

    const XS = getXMLSerializer();
    if (!XS) return html;
    const doc = new DP().parseFromString(`<html><body>${html}</body></html>`, "text/html");
    return new XS().serializeToString(doc.body)
      .replace(/^<body[^>]*>/, "")
      .replace(/<\/body>$/, "");
  }

  /** Check if a URL is safe for EPUB (allows relative, data:image (not SVG), http/https, epub:) */
  function isSafeUrl(url, attrName) {
    if (!url) return false;
    // Browsers ignore tabs/newlines/control chars inside URLs ("java\tscript:"), so strip them first
    const t = String(url)
      .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200D\u2028\u2029\uFEFF]/g, "")
      .trim().toLowerCase();
    if (!t) return false;
    // Block javascript:, vbscript:, data: (except raster data:image — SVG can carry scripts)
    if (t.startsWith("javascript:") || t.startsWith("vbscript:")) return false;
    if (t.startsWith("data:") && !/^data:image\/(?!svg)/.test(t)) return false;
    if (attrName === "srcset" &&
        /(^|[\s,])(javascript|vbscript):|(^|[\s,])data:(?!image\/(?!svg))/.test(t)) return false;
    return true;
  }


  /* ═══════════════════════════════════════════════════════════════
     XML / STRING UTILITIES
  ═══════════════════════════════════════════════════════════════ */

  /** Remove characters that are illegal in XML 1.0 */
  function stripInvalidXml(str) {
    return String(str).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
  }

  function escXml(str) {
    return stripInvalidXml(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function escAttr(str) {
    return stripInvalidXml(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /** Escape text placed inside a <style> element in XHTML */
  function escCss(str) {
    return stripInvalidXml(str).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  }

  function slugify(str) {
    return String(str)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60);
  }

  function uuid() {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
      }
    } catch (e) { /* fall through */ }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
      const r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  /** Percent-encode each segment of a relative path for use in href/src */
  function encPath(p) {
    return String(p).split("/").map(encodeURIComponent).join("/");
  }

  /** Turn any string into a valid, filename-safe XML ID */
  function toXmlId(id) {
    let s = String(id).trim().replace(/[^A-Za-z0-9_.\-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!s) s = "ch";
    if (!/^[A-Za-z_]/.test(s)) s = "ch-" + s;
    return s;
  }

  /** Manifest item ids that chapter ids must not collide with */
  const RESERVED_IDS = new Set(["nav", "ncx", "cover-image", "cover-page", "toc-page"]);
  const RESERVED_ID_RE = /^(css|font|img)-\d+$/;

  /** Manifest `properties` a content document needs (remote-resources, svg, mathml, scripted) */
  function detectItemProps(body) {
    const p = [];
    if (/<(?:audio|video|source)\b[^>]*\bsrc\s*=\s*["']\s*https?:/i.test(body)) p.push("remote-resources");
    if (/<svg[\s>\/]/i.test(body))             p.push("svg");
    if (/<(?:\w+:)?math[\s>\/]/i.test(body))   p.push("mathml");
    if (/<script[\s>\/]/i.test(body))          p.push("scripted");
    return p.join(" ");
  }


  /* ═══════════════════════════════════════════════════════════════
     XHTML PAGE BUILDER
  ═══════════════════════════════════════════════════════════════ */

  /**
   * Wrap sanitized body HTML in a full EPUB3-valid XHTML document.
   *
   * @param {string}   title
   * @param {string}   bodyHtml     Sanitized inner body content.
   * @param {string[]} [cssPaths]   Relative filenames of stylesheets.
   * @returns {string}
   */
  function buildXhtml(title, bodyHtml, cssPaths = [], lang = "en") {
    const styleLinks = cssPaths
      .map(p => `    <link rel="stylesheet" type="text/css" href="../styles/${escAttr(encPath(p))}"/>`)
      .join("\n");

    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops"
      xml:lang="${escAttr(lang)}" lang="${escAttr(lang)}">
  <head>
    <meta charset="UTF-8"/>
    <title>${escXml(title)}</title>
${styleLinks ? styleLinks + "\n" : ""}  </head>
  <body>
${bodyHtml}
  </body>
</html>`;
  }


  /* ═══════════════════════════════════════════════════════════════
     MISC HELPERS
  ═══════════════════════════════════════════════════════════════ */

  const scriptLoads = {};

  function loadScript(src, integrity) {
    if (scriptLoads[src]) return scriptLoads[src];
    scriptLoads[src] = new Promise((resolve, reject) => {
      if (typeof document === "undefined") {
        return reject(new Error("epubit: JSZip is not available and cannot be auto-loaded outside a browser. Pass it with EBook.configure({ JSZip })."));
      }
      const s = document.createElement("script");
      s.src = src;
      if (integrity) { s.integrity = integrity; s.crossOrigin = "anonymous"; }
      s.onload  = resolve;
      s.onerror = () => reject(new Error(`epubit: failed to load ${src}`));
      document.head.appendChild(s);
    }).catch(err => { delete scriptLoads[src]; throw err; });
    return scriptLoads[src];
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a   = document.createElement("a");
    a.href     = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  function inferMime(filename) {
    const ext = filename.split(".").pop().toLowerCase();
    const map = {
      jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg",
      png: "image/png",  gif: "image/gif",
      svg: "image/svg+xml", webp: "image/webp", avif: "image/avif",
      mp3: "audio/mpeg", mp4: "video/mp4", m4a: "audio/mp4",
      css: "text/css",   js: "application/javascript",
      woff: "font/woff", woff2: "font/woff2",
      ttf: "font/ttf",   otf: "font/otf",
    };
    return map[ext] || "application/octet-stream";
  }

  /**
   * Normalise asset data for JSZip.
   * Accepts base64 strings (with or without a "data:…;base64," prefix), data URIs,
   * Blob/File, ArrayBuffer, typed arrays and Node Buffers.
   * @returns {Promise<{data: *, base64: boolean}>}
   */
  async function prepareData(data) {
    if (typeof data === "string") {
      const m = /^data:([^,]*),/i.exec(data);
      if (m) {
        const payload = data.slice(m[0].length);
        if (/;base64$/i.test(m[1])) return { data: payload, base64: true };
        try { return { data: decodeURIComponent(payload), base64: false }; }
        catch (e) { return { data: payload, base64: false }; }
      }
      return { data, base64: true }; // plain base64 string
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      return { data: await data.arrayBuffer(), base64: false };
    }
    return { data, base64: false };   // ArrayBuffer, Uint8Array, Buffer …
  }


  /* ═══════════════════════════════════════════════════════════════
     EBook CLASS
  ═══════════════════════════════════════════════════════════════ */

  class EBook {

    /* ──────────────────────────────────────────────────────────────
       CONSTRUCTOR
    ────────────────────────────────────────────────────────────── */

    /**
     * @param {object} [options]
     * @param {string} [options.title="Untitled"]
     * @param {string} [options.author="Unknown"]
     * @param {string} [options.language="en"]
     * @param {string} [options.publisher]
     * @param {string} [options.description]
     * @param {string} [options.date]          ISO date  "YYYY-MM-DD"
     * @param {string} [options.uuid]          Custom book UUID
     * @param {string} [options.direction]     "ltr" | "rtl" (default: inferred from language)
     * @param {string} [options.rights]        Copyright string
     * @param {boolean} [options.sanitize=true] Auto-sanitize chapter HTML
     */
    constructor(options = {}) {
      this._meta = {
        title:       options.title       || "Untitled",
        author:      options.author      || "Unknown",
        language:    options.language    || "en",
        publisher:   options.publisher   || "",
        description: options.description || "",
        date:        options.date        || new Date().toISOString().split("T")[0],
        uuid:        options.uuid        || uuid(),
        rights:      options.rights      || "",
        direction:   options.direction   || "",
      };

      this._autoSanitize = options.sanitize !== false;

      this._chapters     = [];  // { id, title, filename, rawHtml, css[], order, _type }
      this._images       = [];  // { filename, data, mimeType }
      this._stylesheets  = [];  // { filename, content }
      this._fonts        = [];  // { filename, data, mimeType }
      this._cover        = null;
      this._includeToc   = false;
      this._tocOpts      = {};
      this._chapterIdx   = 0;
      this._coverAsPage  = false;
    }


    /* ──────────────────────────────────────────────────────────────
       METADATA
    ────────────────────────────────────────────────────────────── */

    /**
     * Update any metadata field after construction.
     * @param {object} meta  Same keys as constructor options.
     * @returns {EBook} this
     */
    setMeta(meta = {}) {
      Object.assign(this._meta, meta);
      return this;
    }

    /** @returns {object} Copy of current metadata */
    getMeta() { return { ...this._meta }; }


    /* ──────────────────────────────────────────────────────────────
       COVER
    ────────────────────────────────────────────────────────────── */

    /**
     * Set the book cover image.
     *
     * @param {string|ArrayBuffer|Blob} data      Image data (base64, ArrayBuffer, or Blob).
     * @param {string}  [mimeType="image/jpeg"]
     * @param {string}  [filename="cover.jpg"]
     * @param {object}  [opts]
     * @param {boolean} [opts.asPage=true]         Insert a cover page as the first spine item.
     * @param {string}  [opts.altText="Cover"]     Alt text for the cover <img>.
     * @returns {EBook} this
     *
     * @example
     *   book.setCover(base64str, "image/jpeg", "cover.jpg", { asPage: true });
     */
    setCover(data, mimeType = "image/jpeg", filename = "cover.jpg", opts = {}) {
      this._cover = {
        filename,
        data,
        mimeType,
        altText: opts.altText || "Cover",
      };
      // Default asPage = true (most readers expect a visible cover page)
      this._coverAsPage = opts.asPage !== false;
      return this;
    }

    /** Remove cover. @returns {EBook} this */
    removeCover() {
      this._cover      = null;
      this._coverAsPage = false;
      return this;
    }


    /* ──────────────────────────────────────────────────────────────
       TABLE OF CONTENTS PAGE
    ────────────────────────────────────────────────────────────── */

    /**
     * Enable a hard-coded, human-readable TOC page inside the book spine.
     * It is automatically placed after the cover (if any) and before the first chapter.
     *
     * @param {object} [opts]
     * @param {string} [opts.title="Table of Contents"]    Heading text.
     * @param {string[]} [opts.css]                        Stylesheet filenames to link.
     * @param {string}  [opts.inlineStyle]                 Extra inline <style> block.
     * @returns {EBook} this
     *
     * @example
     *   book.addTOCPage({ title: "Contents", css: ["style.css"] });
     */
    addTOCPage(opts = {}) {
      this._includeToc = true;
      this._tocOpts    = opts;
      return this;
    }

    /** Remove the TOC page. @returns {EBook} this */
    removeTOCPage() {
      this._includeToc = false;
      this._tocOpts    = {};
      return this;
    }


    /* ──────────────────────────────────────────────────────────────
       CHAPTERS
    ────────────────────────────────────────────────────────────── */

    /**
     * Add a chapter.
     * The HTML is sanitized automatically (unless opts.raw = true or sanitize:false in constructor).
     *
     * @param {string} title           Chapter title (shown in TOC).
     * @param {string} html            Body HTML. May contain tables, images, links, lists, etc.
     * @param {object} [opts]
     * @param {string}   [opts.id]     Explicit item id (auto-generated if omitted). Invalid or duplicate
     *                                 ids are adjusted automatically; the old id still works in
     *                                 updateChapter / removeChapter / reorderChapters.
     * @param {number}   [opts.order]  Insert position (index). The chapter is placed before any chapter
     *                                 whose order is >= this value. Default: append.
     * @param {string[]} [opts.css]    Stylesheet filenames to link.
     * @param {boolean}  [opts.raw]    Skip sanitizer for this chapter only (output is still made well-formed).
     * @returns {EBook} this
     *
     * @example
     *   book.addChapter("Chapter 1", "<h1>Begin</h1><p>Text…</p>", { css: ["style.css"] });
     */
    addChapter(title, html, opts = {}) {
      const baseId = opts.id
        ? toXmlId(opts.id)
        : `ch-${++this._chapterIdx}-${slugify(title) || this._chapterIdx}`;
      const id = this._uniqueId(baseId);

      const ch = {
        id,
        title,
        rawHtml: html,
        order:   0,
        css:     opts.css   || [],
        raw:     opts.raw   || false,
        _type:   "chapter",
      };
      if (opts.id && id !== String(opts.id)) {
        ch._origId = String(opts.id);
        warn(`epubit: chapter id "${opts.id}" was adjusted to "${id}" (ids must be unique, valid XML names).`);
      }

      const wanted = (opts.order === undefined || opts.order === null || opts.order === "")
        ? NaN : Number(opts.order);

      if (!isNaN(wanted)) {
        ch.order = wanted;
        const at = this._chapters.findIndex(c => c.order >= wanted);
        if (at === -1) this._chapters.push(ch);
        else           this._chapters.splice(at, 0, ch);
      } else {
        ch.order = this._chapters.reduce((m, c) => Math.max(m, c.order), -1) + 1;
        this._chapters.push(ch);
      }
      return this;
    }

    /** @private Find a chapter by its id (or by the id originally passed to addChapter) */
    _findChapter(id) {
      return this._chapters.find(c => c.id === id) ||
             this._chapters.find(c => c._origId === id);
    }

    /** @private Make an id unique among chapters and reserved manifest ids */
    _uniqueId(base) {
      const used = new Set(this._chapters.map(c => c.id));
      let id = base, n = 2;
      while (used.has(id) || RESERVED_IDS.has(id) || RESERVED_ID_RE.test(id)) {
        id = `${base}-${n++}`;
      }
      return id;
    }

    /**
     * Update a chapter's title and/or HTML.
     * @param {string} id
     * @param {string} [title]
     * @param {string} [html]
     * @returns {EBook} this
     */
    updateChapter(id, title, html) {
      const ch = this._findChapter(id);
      if (!ch) throw new Error(`epubit: chapter "${id}" not found`);
      if (title !== undefined) ch.title   = title;
      if (html  !== undefined) ch.rawHtml = html;
      return this;
    }

    /**
     * Remove a chapter by id.
     * @param {string} id
     * @returns {EBook} this
     */
    removeChapter(id) {
      const ch = this._findChapter(id);
      if (ch) this._chapters = this._chapters.filter(c => c !== ch);
      return this;
    }

    /**
     * Reorder chapters by providing an array of ids in the new desired order.
     * Chapters not listed keep their relative order and follow the listed ones.
     * @param {string[]} idArray
     * @returns {EBook} this
     *
     * @example
     *   book.reorderChapters(["ch-3-epilogue", "ch-1-intro", "ch-2-main"]);
     */
    reorderChapters(idArray) {
      const seen   = new Set();
      const listed = [];
      (idArray || []).forEach(id => {
        const ch = this._findChapter(id);
        if (ch && !seen.has(ch)) { seen.add(ch); listed.push(ch); }
      });
      const rest = this._chapters.filter(c => !seen.has(c));
      this._chapters = listed.concat(rest);
      this._chapters.forEach((c, i) => { c.order = i; });
      return this;
    }

    /** @returns {object[]} Chapters list (id, title, order) */
    getChapters() {
      return this._chapters.map(({ id, title, order }) => ({ id, title, order }));
    }


    /* ──────────────────────────────────────────────────────────────
       IMAGES
    ────────────────────────────────────────────────────────────── */

    /**
     * Add an image asset.
     * Reference in chapter HTML as:  <img src="../images/photo.jpg" alt="…"/>
     *
     * @param {string} filename              e.g. "photo.jpg"
     * @param {string|ArrayBuffer|Blob} data
     * @param {string} [mimeType]            Inferred from extension if omitted.
     * @returns {EBook} this
     */
    addImage(filename, data, mimeType) {
      mimeType = mimeType || inferMime(filename);
      // Replace if already exists
      this._images = this._images.filter(i => i.filename !== filename);
      this._images.push({ filename, data, mimeType });
      return this;
    }

    /** Remove image by filename. @returns {EBook} this */
    removeImage(filename) {
      this._images = this._images.filter(i => i.filename !== filename);
      return this;
    }

    /** @returns {string[]} List of added image filenames */
    getImages() {
      return this._images.map(i => i.filename);
    }


    /* ──────────────────────────────────────────────────────────────
       STYLESHEETS
    ────────────────────────────────────────────────────────────── */

    /**
     * Add a CSS stylesheet. Refer to it in addChapter via opts.css: ["style.css"].
     * @param {string} filename   e.g. "style.css"
     * @param {string} content    Raw CSS text.
     * @returns {EBook} this
     */
    addCSS(filename, content) {
      this._stylesheets = this._stylesheets.filter(s => s.filename !== filename);
      this._stylesheets.push({ filename, content });
      return this;
    }

    /** Remove a stylesheet. @returns {EBook} this */
    removeCSS(filename) {
      this._stylesheets = this._stylesheets.filter(s => s.filename !== filename);
      return this;
    }


    /* ──────────────────────────────────────────────────────────────
       FONTS
    ────────────────────────────────────────────────────────────── */

    /**
     * Embed a font file.
     * @param {string} filename              e.g. "OpenSans.woff2"
     * @param {string|ArrayBuffer|Blob} data
     * @param {string} [mimeType]            Inferred from extension if omitted.
     * @returns {EBook} this
     */
    addFont(filename, data, mimeType) {
      mimeType = mimeType || inferMime(filename);
      this._fonts = this._fonts.filter(f => f.filename !== filename);
      this._fonts.push({ filename, data, mimeType });
      return this;
    }


    /* ──────────────────────────────────────────────────────────────
       SANITIZER (public)
    ────────────────────────────────────────────────────────────── */

    /**
     * Sanitize an HTML string manually (useful before passing to addChapter with raw:true).
     * @param {string} html
     * @returns {string}
     */
    sanitize(html) {
      return sanitize(html);
    }


    /* ──────────────────────────────────────────────────────────────
       GENERATION
    ────────────────────────────────────────────────────────────── */

    /**
     * Build the EPUB as a Blob.
     * @returns {Promise<Blob>}
     */
    async generate() {
      await this._ensureJSZip();

      if (!this._chapters.length) {
        throw new Error("epubit: cannot generate — no chapters added.");
      }

      const Zip = getJSZip();
      const zip = new Zip();
      // createFolders:false → no directory entries (no empty-folder warnings, mimetype stays first)
      const put = (path, data, o) => zip.file(path, data, Object.assign({ createFolders: false }, o));

      /* 1 ── mimetype — MUST be the first entry (STORE, uncompressed — EPUB spec requires this) */
      put("mimetype", "application/epub+zip", { compression: "STORE" });

      /* 2 ── META-INF */
      put("META-INF/container.xml", this._buildContainer());

      /* 3 ── Stylesheets */
      for (const s of this._stylesheets) {
        put(`OEBPS/styles/${s.filename}`, s.content);
      }

      /* 4 ── Fonts */
      for (const f of this._fonts) {
        const d = await prepareData(f.data);
        put(`OEBPS/fonts/${f.filename}`, d.data, { base64: d.base64 });
      }

      /* 5 ── Images */
      for (const img of this._images) {
        const d = await prepareData(img.data);
        put(`OEBPS/images/${img.filename}`, d.data, { base64: d.base64 });
      }

      /* 6 ── Cover image (shared with an identical image, or renamed on a name clash) */
      if (this._cover && !this._coverShared()) {
        const d = await prepareData(this._cover.data);
        put(`OEBPS/images/${this._coverFilename()}`, d.data, { base64: d.base64 });
      }

      /* 7 ── Cover XHTML page */
      if (this._cover && this._coverAsPage) {
        put("OEBPS/text/cover.xhtml", this._buildCoverXhtml());
      }

      /* 8 ── TOC XHTML page (hard-coded, navigable) */
      if (this._includeToc) {
        put("OEBPS/text/toc-page.xhtml", this._buildTocPageXhtml());
      }

      /* 9 ── Chapter XHTML files */
      const itemProps = {};
      for (const ch of this._chapters) {
        const body  = (this._autoSanitize && !ch.raw) ? sanitize(ch.rawHtml) : toWellFormed(ch.rawHtml);
        const props = detectItemProps(body);
        if (props) itemProps[ch.id] = props;
        if (/<img\b[^>]*\bsrc\s*=\s*["']\s*https?:/i.test(body)) {
          warn(`epubit: chapter "${ch.title}" references a remote image. EPUB 3 requires images to be inside the book — add it with addImage() and use ../images/<filename>.`);
        }
        put(`OEBPS/text/${ch.id}.xhtml`, buildXhtml(ch.title, body, ch.css, this._meta.language));
      }

      /* 10 ── OPF package document */
      put("OEBPS/content.opf", this._buildOpf(itemProps));

      /* 11 ── NCX (EPUB 2 compat) */
      put("OEBPS/toc.ncx", this._buildNcx());

      /* 12 ── Navigation document (EPUB 3) */
      put("OEBPS/nav.xhtml", this._buildNav());

      return zip.generateAsync({
        type: "blob",
        mimeType: "application/epub+zip",
        compression: "DEFLATE",
        compressionOptions: { level: 6 },
      });
    }

    /**
     * Generate the EPUB and trigger a browser download.
     * @param {string} [filename]  Defaults to "<slugified-title>.epub"
     * @returns {Promise<void>}
     */
    async download(filename) {
      const blob = await this.generate();
      const name = filename || `${slugify(this._meta.title) || "book"}.epub`;
      triggerDownload(blob, name);
    }

    /**
     * Generate and return as a base64-encoded string.
     * Useful when you need to transmit or store the EPUB as text.
     * @returns {Promise<string>}
     */
    async toBase64() {
      const blob = await this.generate();
      return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload  = () => resolve(r.result.split(",")[1]);
        r.onerror = reject;
        r.readAsDataURL(blob);
      });
    }

    /**
     * Generate and return as an object URL (useful to set as <a href> or <iframe src>).
     * Remember to call URL.revokeObjectURL() when done.
     * @returns {Promise<string>}
     */
    async toObjectURL() {
      const blob = await this.generate();
      return URL.createObjectURL(blob);
    }


    /* ──────────────────────────────────────────────────────────────
       PRIVATE BUILDERS
    ────────────────────────────────────────────────────────────── */

    /** @private Is another image identical to the cover (same filename + same data)? */
    _coverDuplicate() {
      return this._cover ? this._images.find(i => i.filename === this._cover.filename) : undefined;
    }

    /** @private Cover shares its file with an identical addImage() entry */
    _coverShared() {
      const d = this._coverDuplicate();
      return !!d && d.data === this._cover.data;
    }

    /** @private Filename the cover image is stored under (renamed if it clashes with a different image) */
    _coverFilename() {
      if (!this._cover) return null;
      const d = this._coverDuplicate();
      if (!d || d.data === this._cover.data) return this._cover.filename;
      const taken = new Set(this._images.map(i => i.filename));
      let name = `cover-${this._cover.filename}`, n = 2;
      while (taken.has(name)) name = `cover-${n++}-${this._cover.filename}`;
      return name;
    }

    /** @private Right-to-left book? (explicit `direction` meta, else inferred from language) */
    _isRtl() {
      const d = String(this._meta.direction || "").toLowerCase();
      if (d) return d === "rtl";
      return /^(ar|he|fa|ur|ps|sd|yi|dv|ug|ckb)(?:[-_]|$)/i.test(String(this._meta.language || ""));
    }

    _buildContainer() {
      return `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf"
              media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
    }

    _buildOpf(itemProps = {}) {
      const m = this._meta;
      const manifest = [];
      const spine    = [];
      const coverShared = this._coverShared();

      /* Nav & NCX */
      manifest.push(`<item id="nav" href="nav.xhtml"
            media-type="application/xhtml+xml" properties="nav"/>`);
      manifest.push(`<item id="ncx" href="toc.ncx"
            media-type="application/x-dtbncx+xml"/>`);

      /* Cover image */
      if (this._cover && !coverShared) {
        manifest.push(`<item id="cover-image" href="images/${escAttr(encPath(this._coverFilename()))}"
            media-type="${escAttr(this._cover.mimeType)}" properties="cover-image"/>`);
      }

      /* Cover page */
      if (this._cover && this._coverAsPage) {
        manifest.push(`<item id="cover-page" href="text/cover.xhtml"
            media-type="application/xhtml+xml"/>`);
        spine.push(`<itemref idref="cover-page" linear="yes"/>`);
      }

      /* TOC page */
      if (this._includeToc) {
        manifest.push(`<item id="toc-page" href="text/toc-page.xhtml"
            media-type="application/xhtml+xml"/>`);
        spine.push(`<itemref idref="toc-page" linear="yes"/>`);
      }

      /* Stylesheets */
      this._stylesheets.forEach((s, i) => {
        manifest.push(`<item id="css-${i}" href="styles/${escAttr(encPath(s.filename))}"
            media-type="text/css"/>`);
      });

      /* Fonts */
      this._fonts.forEach((f, i) => {
        manifest.push(`<item id="font-${i}" href="fonts/${escAttr(encPath(f.filename))}"
            media-type="${escAttr(f.mimeType)}"/>`);
      });

      /* Images (an image identical to the cover doubles as the cover item) */
      this._images.forEach((img, i) => {
        const isCover = coverShared && img.filename === this._cover.filename;
        manifest.push(`<item id="${isCover ? "cover-image" : "img-" + i}" href="images/${escAttr(encPath(img.filename))}"
            media-type="${escAttr(img.mimeType)}"${isCover ? ' properties="cover-image"' : ""}/>`);
      });

      /* Chapters */
      this._chapters.forEach(ch => {
        const props = itemProps[ch.id] ? ` properties="${escAttr(itemProps[ch.id])}"` : "";
        manifest.push(`<item id="${escAttr(ch.id)}" href="text/${escAttr(ch.id)}.xhtml"
            media-type="application/xhtml+xml"${props}/>`);
        spine.push(`<itemref idref="${escAttr(ch.id)}"/>`);
      });

      const ppd = this._isRtl() ? ` page-progression-direction="rtl"` : "";

      return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf"
         xmlns:dc="http://purl.org/dc/elements/1.1/"
         version="3.0"
         unique-identifier="uid">
  <metadata>
    <dc:identifier id="uid">urn:uuid:${escXml(m.uuid)}</dc:identifier>
    <dc:title>${escXml(m.title)}</dc:title>
    <dc:creator id="creator">${escXml(m.author)}</dc:creator>
    <meta refines="#creator" property="role" scheme="marc:relators">aut</meta>
    <dc:language>${escXml(m.language)}</dc:language>
    ${m.publisher   ? `<dc:publisher>${escXml(m.publisher)}</dc:publisher>` : ""}
    ${m.description ? `<dc:description>${escXml(m.description)}</dc:description>` : ""}
    ${m.rights      ? `<dc:rights>${escXml(m.rights)}</dc:rights>` : ""}
    <dc:date>${escXml(m.date)}</dc:date>
    <meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, "Z")}</meta>
    <meta name="generator" content="epubit"/>
    ${this._cover ? `<meta name="cover" content="cover-image"/>` : ""}
  </metadata>
  <manifest>
    ${manifest.join("\n    ")}
  </manifest>
  <spine toc="ncx"${ppd}>
    ${spine.join("\n    ")}
  </spine>
</package>`;
    }

    _buildNcx() {
      const m      = this._meta;
      let   order  = 1;
      const points = [];

      if (this._cover && this._coverAsPage) {
        points.push(`
  <navPoint id="cover-page" playOrder="${order++}">
    <navLabel><text>Cover</text></navLabel>
    <content src="text/cover.xhtml"/>
  </navPoint>`);
      }

      if (this._includeToc) {
        const tocTitle = this._tocOpts.title || "Table of Contents";
        points.push(`
  <navPoint id="toc-page" playOrder="${order++}">
    <navLabel><text>${escXml(tocTitle)}</text></navLabel>
    <content src="text/toc-page.xhtml"/>
  </navPoint>`);
      }

      this._chapters.forEach(ch => {
        points.push(`
  <navPoint id="${escAttr(ch.id)}" playOrder="${order++}">
    <navLabel><text>${escXml(ch.title)}</text></navLabel>
    <content src="text/${escAttr(ch.id)}.xhtml"/>
  </navPoint>`);
      });

      return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN"
  "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="urn:uuid:${escAttr(m.uuid)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escXml(m.title)}</text></docTitle>
  <navMap>${points.join("")}
  </navMap>
</ncx>`;
    }

    _buildNav() {
      const items = [];
      const lang  = escAttr(this._meta.language || "en");
      const navTitle = this._includeToc ? (this._tocOpts.title || "Table of Contents") : "Table of Contents";

      if (this._cover && this._coverAsPage) {
        items.push(`      <li><a href="text/cover.xhtml">Cover</a></li>`);
      }
      if (this._includeToc) {
        items.push(`      <li><a href="text/toc-page.xhtml">${escXml(navTitle)}</a></li>`);
      }
      this._chapters.forEach(ch => {
        items.push(`      <li><a href="text/${escAttr(ch.id)}.xhtml">${escXml(ch.title)}</a></li>`);
      });

      return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops"
      xml:lang="${lang}" lang="${lang}">
  <head><meta charset="UTF-8"/><title>${escXml(navTitle)}</title></head>
  <body>
    <nav epub:type="toc" id="toc">
      <h1>${escXml(navTitle)}</h1>
      <ol>
${items.join("\n")}
      </ol>
    </nav>
  </body>
</html>`;
    }

    /** Full XHTML page for the cover image */
    _buildCoverXhtml() {
      const alt  = escAttr(this._cover.altText || "Cover");
      const src  = `../images/${escAttr(encPath(this._coverFilename()))}`;
      const lang = escAttr(this._meta.language || "en");

      return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops"
      xml:lang="${lang}" lang="${lang}">
  <head>
    <meta charset="UTF-8"/>
    <title>Cover</title>
    <style>
      html, body { margin: 0; padding: 0; width: 100%; height: 100%; }
      .cover-wrap { display: flex; align-items: center; justify-content: center;
                    width: 100%; height: 100%; background: #000; }
      .cover-wrap img { max-width: 100%; max-height: 100%;
                        object-fit: contain; display: block; }
    </style>
  </head>
  <body epub:type="cover">
    <div class="cover-wrap">
      <img src="${src}" alt="${alt}"/>
    </div>
  </body>
</html>`;
    }

    /** Hard-coded TOC XHTML page inserted into the spine */
    _buildTocPageXhtml() {
      const opts  = this._tocOpts;
      const title = opts.title || "Table of Contents";
      const css   = opts.css   || [];
      const lang  = escAttr(this._meta.language || "en");

      const styleLinks = css
        .map(p => `    <link rel="stylesheet" type="text/css" href="../styles/${escAttr(encPath(p))}"/>`)
        .join("\n");

      const inlineStyle = opts.inlineStyle ? `<style>${escCss(opts.inlineStyle)}</style>` : "";

      const defaultStyle = `
    <style>
      body  { font-family: serif; max-width: 40em; margin: 3em auto; padding: 0 1em; }
      h1    { font-size: 1.6em; border-bottom: 1px solid #ccc; padding-bottom: .4em; }
      ol    { padding-left: 1.5em; }
      li    { margin: .5em 0; font-size: 1.05em; }
      a     { color: #1a1a1a; text-decoration: none; }
      a:hover { text-decoration: underline; }
      .ch-num { color: #888; font-size: .85em; margin-right: .5em; }
    </style>`;

      const entries = this._chapters.map(ch =>
        `      <li>
        <a href="${escAttr(ch.id)}.xhtml">
          <span class="ch-num"></span>${escXml(ch.title)}
        </a>
      </li>`
      ).join("\n");

      return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops"
      xml:lang="${lang}" lang="${lang}">
  <head>
    <meta charset="UTF-8"/>
    <title>${escXml(title)}</title>
${styleLinks ? styleLinks + "\n" : ""}${inlineStyle || defaultStyle}
  </head>
  <body epub:type="frontmatter">
    <section epub:type="toc">
      <h1>${escXml(title)}</h1>
      <ol>
${entries}
      </ol>
    </section>
  </body>
</html>`;
    }

    async _ensureJSZip() {
      if (getJSZip()) return;
      await loadScript(JSZIP_CDN, JSZIP_SRI);
      if (!getJSZip()) {
        throw new Error("epubit: JSZip could not be loaded. Please include it manually.");
      }
    }
  }

  /* expose sanitize as a static utility */
  EBook.sanitize = sanitize;

  /**
   * Provide environment pieces explicitly (for Node.js, Electron workers, bundlers …).
   * Browsers don't need this.
   * @param {{JSZip?: Function, DOMParser?: Function, XMLSerializer?: Function}} opts
   * @returns {Function} EBook
   *
   * @example
   *   const { JSDOM } = require("jsdom");
   *   const w = new JSDOM("").window;
   *   EBook.configure({ JSZip: require("jszip"), DOMParser: w.DOMParser, XMLSerializer: w.XMLSerializer });
   */
  EBook.configure = function (opts) {
    Object.assign(env, opts || {});
    return EBook;
  };

  return EBook;
});
