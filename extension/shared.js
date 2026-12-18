(function (root) {
  "use strict";

  const KEY_RE = /^[A-Za-z0-9]{4,16}$/;

  function buildLibraryScope(libraryType, groupId) {
    if (libraryType === "group" && groupId !== null && groupId !== undefined && /^\d+$/.test(String(groupId))) {
      return `groups/${groupId}`;
    }
    return "library";
  }

  function buildZoteroPdfUri({ attachmentKey, libraryType = "user", groupId = null, page = null }) {
    if (!attachmentKey || !KEY_RE.test(attachmentKey)) return null;
    const scope = buildLibraryScope(libraryType, groupId);
    const base = `zotero://open-pdf/${scope}/items/${attachmentKey}`;
    const pageNum = Number(page);
    if (Number.isInteger(pageNum) && pageNum >= 1 && pageNum <= 99999) {
      return `${base}?page=${pageNum}`;
    }
    return base;
  }

  function buildZoteroSelectUri({ itemKey, libraryType = "user", groupId = null }) {
    if (!itemKey || !KEY_RE.test(itemKey)) return null;
    const scope = buildLibraryScope(libraryType, groupId);
    return `zotero://select/${scope}/items/${itemKey}`;
  }

  /**
   * Extract an explicit page number from citation tooltips / labels / surrounding markers.
   * Avoids statistical p-values like "p = 0.05" or "p < 0.001".
   */
  function extractExplicitPage(text) {
    if (!text || typeof text !== "string") return null;
    const patterns = [
      /第\s*(\d{1,4})\s*[页頁]/,
      /\b(?:pages?|pp\.)\s*[:.]?\s*(\d{1,4})(?:\s*[-–—]\s*\d{1,4})?\b/i,
      /(?:^|[\s(\[,;])p\.\s*(\d{1,4})(?:\s*[-–—]\s*\d{1,4})?\b/i,
      /(?:^|[\s(\[,;])p\s*:\s*(\d{1,4})\b/i,
    ];
    for (const re of patterns) {
      const m = text.match(re);
      if (m) {
        const n = parseInt(m[1], 10);
        if (Number.isInteger(n) && n >= 1 && n <= 9999) return n;
      }
    }
    return null;
  }

  function normalizeTitle(text) {
    if (!text || typeof text !== "string") return "";
    let s = text.normalize("NFKC").toLowerCase().trim();
    if (s.endsWith(".pdf")) s = s.slice(0, -4);
    s = s.replace(/[_\-—–:/\\.,;!?()\[\]{}"'`]+/g, " ");
    return s.replace(/\s+/g, " ").trim();
  }

  function tokenizeTitle(text) {
    const norm = normalizeTitle(text);
    if (!norm) return new Set();
    const tokens = new Set(norm.split(" ").filter((t) => t.length >= 2 || /^\d+$/.test(t)));
    const cjkRuns = norm.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) || [];
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.add(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          tokens.add(run.slice(i, i + 2));
        }
      }
    }
    return tokens;
  }

  function scoreSourceMatch(sourceTitle, item) {
    const normSrc = normalizeTitle(sourceTitle);
    if (!normSrc || !item) return 0;
    const nf = normalizeTitle(item.filename || "");
    const nt = normalizeTitle(item.title || "");

    if (nf && normSrc === nf) return 1.0;
    if (nt && normSrc === nt) return 0.98;

    const compactSrc = normSrc.replace(/\s+/g, "");
    let score = 0;
    if (compactSrc.length >= 8) {
      const cf = nf.replace(/\s+/g, "");
      const ct = nt.replace(/\s+/g, "");
      if (cf && (compactSrc.includes(cf) || cf.includes(compactSrc))) {
        const ratio = Math.min(compactSrc.length, cf.length) / Math.max(compactSrc.length, cf.length);
        score = Math.max(score, 0.72 + 0.24 * ratio);
      }
      if (ct && (compactSrc.includes(ct) || ct.includes(compactSrc))) {
        const ratio = Math.min(compactSrc.length, ct.length) / Math.max(compactSrc.length, ct.length);
        score = Math.max(score, 0.70 + 0.24 * ratio);
      }
    }

    const srcTokens = tokenizeTitle(sourceTitle);
    const itemTokens = tokenizeTitle(
      `${item.filename || ""} ${item.title || ""} ${(item.authors || []).join(" ")} ${item.year || ""}`
    );
    if (score < 0.95 && srcTokens.size > 0 && itemTokens.size > 0) {
      let overlap = 0;
      srcTokens.forEach((t) => {
        if (itemTokens.has(t)) overlap++;
      });
      if (overlap > 0) {
        const coverage = overlap / srcTokens.size;
        const jaccard = overlap / (srcTokens.size + itemTokens.size - overlap);
        score = Math.max(score, 0.65 * coverage + 0.35 * jaccard);
      }
    }
    return Math.round(score * 1000) / 1000;
  }

  function extractFallbackHighlightQuery(snippet) {
    if (!snippet || typeof snippet !== "string") return "";
    const firstSeg = snippet.split(/\.{3,}|…+/)[0] || "";
    const cleaned = firstSeg.replace(/\s+/g, " ").trim();
    if (!cleaned) return "";
    const words = cleaned.split(" ");
    if (words.length >= 6) {
      const mid = Math.max(0, Math.floor(words.length / 2) - 3);
      return words.slice(mid, mid + 6).join(" ").replace(/^[.,;:!?"'()\[\]]+|[.,;:!?"'()\[\]]+$/g, "");
    }
    return cleaned.slice(0, 28).replace(/^[.,;:!?"'()\[\]]+|[.,;:!?"'()\[\]]+$/g, "").trim();
  }

  const api = {
    buildZoteroPdfUri,
    buildZoteroSelectUri,
    extractExplicitPage,
    extractFallbackHighlightQuery,
    normalizeTitle,
    tokenizeTitle,
    scoreSourceMatch,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.NlmZoteroShared = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
