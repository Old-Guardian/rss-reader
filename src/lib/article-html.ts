import DOMPurify, { type Config } from "isomorphic-dompurify";

const HTML_TAGS = [
  "p", "br", "b", "i", "em", "strong", "a", "ul", "ol", "li",
  "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "code",
  "img", "figure", "figcaption", "div", "span",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
  "hr", "sub", "sup", "mark", "del", "ins", "abbr", "details", "summary",
  "audio", "video", "source",
];

const HTML_ATTR = [
  "href", "src", "srcset", "alt", "title", "class", "target", "rel",
  "colspan", "rowspan", "controls", "preload", "type", "width", "height", "loading",
];

const MATHML_TAGS = [
  "math", "semantics", "mrow", "mi", "mn", "mo", "ms", "mtext", "mspace",
  "msub", "msup", "msubsup", "mfrac", "msqrt", "mroot", "mstyle", "mpadded",
  "mphantom", "menclose", "mover", "munder", "munderover", "mmultiscripts",
  "mprescripts", "mtable", "mtr", "mtd", "mlabeledtr", "merror",
];

const MATHML_ATTR = [
  "display", "displaystyle", "scriptlevel", "mathvariant", "mathsize",
  "stretchy", "separator", "fence", "form", "accent", "accentunder",
  "lspace", "rspace", "largeop", "movablelimits", "symmetric", "minsize",
  "maxsize", "linethickness", "columnalign", "columnspacing", "columnlines",
  "rowalign", "rowspacing", "rowlines", "frame", "framespacing", "notation",
  "depth", "voffset", "columnspan",
];

const ARTICLE_SANITIZE_CONFIG: Config = {
  ALLOWED_TAGS: [...HTML_TAGS, ...MATHML_TAGS],
  ALLOWED_ATTR: [...HTML_ATTR, ...MATHML_ATTR, "data-callout"],
  ADD_ATTR: ["target"],
  ALLOW_DATA_ATTR: false,
  // Scraped / full-text HTML includes <annotation encoding="application/x-tex">.
  // Stripping only the tag would leak raw TeX next to the rendered MathML formula.
  ADD_FORBID_CONTENTS: ["annotation", "annotation-xml"],
};

function dropKatexHtml(node: Node) {
  if (node.nodeType === 1 && (node as Element).classList?.contains("katex-html")) {
    node.parentNode?.removeChild(node);
  }
}

/**
 * Sanitize article body HTML while preserving MathML formulas and Obsidian
 * callout markers (`data-callout`), and removing KaTeX's HTML visual layer.
 */
export function sanitizeArticleHtml(html: string): string {
  DOMPurify.addHook("uponSanitizeElement", dropKatexHtml);
  try {
    return DOMPurify.sanitize(html, ARTICLE_SANITIZE_CONFIG);
  } finally {
    DOMPurify.removeHook("uponSanitizeElement", dropKatexHtml);
  }
}
