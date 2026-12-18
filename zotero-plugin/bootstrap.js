/* global Zotero, IOUtils, Components */

var PLUGIN_VERSION = "2.0.8";
var PREFIX = "/notebooklm-deeplink";
var KEY_RE = /^[A-Za-z0-9]{4,16}$/;
var YEAR_RE = /\b(19\d{2}|20\d{2})\b/;
var CJK_RUN_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
var CJK_PHRASE_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af，、：（）《》“”A-Za-z0-9]{8,}/g;
var _lastDebugInfo = null;
var _lastResolvePageInfo = null;
var _lastResolveSourcesInfo = null;

var LIGATURE_MAP = {
  "\ufb00": "ff",
  "\ufb01": "fi",
  "\ufb02": "fl",
  "\ufb03": "ffi",
  "\ufb04": "ffl",
  "\ufb05": "st",
  "\ufb06": "st",
  "\u2018": "'",
  "\u2019": "'",
  "\u201c": '"',
  "\u201d": '"',
  "\u2013": "-",
  "\u2014": "-",
  "\u00a0": " ",
};
var LIGATURE_RE = /[\ufb00-\ufb06\u2018\u2019\u201c\u201d\u2013\u2014\u00a0]/g;

var _db = null;
var _dbInitPromise = null;
var _catalogCache = { ts: 0, items: null, byKey: null };
var _pdfPageCache = new Map(); // attachmentKey -> { pages, full }
var _notifierID = null;
var _overlayCleanupByReader = new WeakMap();

function replaceLigatures(text) {
  return String(text || "").replace(LIGATURE_RE, (ch) => LIGATURE_MAP[ch] || ch);
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeTitle(text) {
  if (!text) return "";
  let s = replaceLigatures(String(text).normalize("NFKC")).toLowerCase().trim();
  if (s.endsWith(".pdf")) s = s.slice(0, -4);
  s = s.replace(/[_\-—–:/\\.,;!?()\[\]{}"'`]+/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

function tokenizeTitle(text) {
  const norm = normalizeTitle(text);
  if (!norm) return new Set();
  const tokens = new Set(norm.split(" ").filter((t) => t.length >= 2 || /^\d+$/.test(t)));
  const cjkRuns = norm.match(CJK_RUN_RE) || [];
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

function normalizeRawForFind(text) {
  if (!text) return "";
  return replaceLigatures(String(text).normalize("NFKC")).replace(/\s+/g, " ").trim();
}

function normalizeForMatch(text) {
  if (!text) return { norm: "", compact: "" };
  let s = replaceLigatures(String(text).normalize("NFKC"));
  s = s.replace(/([A-Za-z])-\s+([A-Za-z])/g, "$1$2").toLowerCase();
  const norm = s.replace(/\s+/g, " ").trim();
  const compact = norm.replace(/[^\p{L}\p{N}]/gu, "");
  return { norm, compact };
}

function publicItemView(item) {
  if (!item) return null;
  return {
    attachmentKey: item.attachmentKey,
    parentItemKey: item.parentItemKey,
    libraryType: item.libraryType,
    groupId: item.groupId,
    title: item.title,
    shortTitle: item.shortTitle,
    filename: item.filename,
    authors: item.authors,
    year: item.year,
    doi: item.doi,
    publicationTitle: item.publicationTitle,
    citationLabel: item.citationLabel,
    hasPdfFile: item.hasPdfFile,
  };
}

function scoreSourceCandidates(sourceTitle, items, limit = 5) {
  const normSrc = normalizeTitle(sourceTitle);
  if (!normSrc) return [];
  const srcTokens = tokenizeTitle(sourceTitle);
  const compactSrc = normSrc.replace(/\s+/g, "");

  const scored = [];
  for (const item of items) {
    const nf = item._normFilename;
    const nt = item._normTitle;
    let score = 0;
    let reason = "token";

    if (nf && normSrc === nf) {
      score = 1.0;
      reason = "exact_filename";
    } else if (nt && normSrc === nt) {
      score = 0.98;
      reason = "exact_title";
    } else if (compactSrc.length >= 8) {
      const cf = nf.replace(/\s+/g, "");
      const ct = nt.replace(/\s+/g, "");
      if (cf && (compactSrc.includes(cf) || cf.includes(compactSrc))) {
        const ratio = Math.min(compactSrc.length, cf.length) / Math.max(compactSrc.length, cf.length);
        score = Math.max(score, 0.72 + 0.24 * ratio);
        reason = "substring_filename";
      }
      if (ct && (compactSrc.includes(ct) || ct.includes(compactSrc))) {
        const ratio = Math.min(compactSrc.length, ct.length) / Math.max(compactSrc.length, ct.length);
        const candScore = 0.7 + 0.24 * ratio;
        if (candScore > score) {
          score = candScore;
          reason = "substring_title";
        }
      }
    }

    if (score < 0.95 && srcTokens.size > 0 && item._tokens.size > 0) {
      let overlap = 0;
      srcTokens.forEach((t) => {
        if (item._tokens.has(t)) overlap++;
      });
      if (overlap > 0) {
        const coverage = overlap / srcTokens.size;
        const jaccard = overlap / (srcTokens.size + item._tokens.size - overlap);
        const tokScore = 0.65 * coverage + 0.35 * jaccard;
        if (tokScore > score) {
          score = tokScore;
          reason = "tokens";
        }
      }
    }

    if (score >= 0.32) {
      scored.push({ score: Math.round(score * 1000) / 1000, reason, item });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.item.hasPdfFile !== b.item.hasPdfFile) return a.item.hasPdfFile ? -1 : 1;
    return a.item.title.toLowerCase().localeCompare(b.item.title.toLowerCase());
  });

  return scored.slice(0, limit).map((x) => ({
    item: publicItemView(x.item),
    score: x.score,
    reason: x.reason,
  }));
}

function extractFallbackHighlightQuery(snippet) {
  if (!snippet) return "";
  const firstSeg = String(snippet).split(/\.{3,}|…+/)[0] || "";
  const cleaned = normalizeRawForFind(firstSeg);
  if (!cleaned) return "";
  const words = cleaned.split(" ");
  if (words.length >= 6) {
    const mid = Math.max(0, Math.floor(words.length / 2) - 3);
    return words.slice(mid, mid + 6).join(" ").replace(/^[.,;:!?"'()\[\]]+|[.,;:!?"'()\[\]]+$/g, "");
  }
  return cleaned.slice(0, 28).replace(/^[.,;:!?"'()\[\]]+|[.,;:!?"'()\[\]]+$/g, "").trim();
}

function shortenHighlightQuery(phrase) {
  if (!phrase) return "";
  const words = phrase.split(" ").filter(Boolean);
  if (words.length >= 5) {
    const start = Math.floor((words.length - 3) / 2);
    return words.slice(start, start + 3).join(" ");
  }
  if (phrase.length > 14) {
    return phrase.slice(0, 10);
  }
  return phrase;
}

function pickHighlightQuery(snippet, targetPageNum, pages) {
  const target = pages.find((p) => p.page === targetPageNum);
  if (!target) return extractFallbackHighlightQuery(snippet);
  const rawText = target.raw || target.norm || "";
  if (!rawText) return extractFallbackHighlightQuery(snippet);

  const { norm: snipNorm, compact: snipCompact } = normalizeForMatch(snippet);
  const snipWords = new Set(snipNorm.split(" ").filter((w) => w.length >= 3));
  const otherRaws = pages
    .filter((p) => p.page !== targetPageNum)
    .map((p) => (p.raw || p.norm || "").toLowerCase());

  const candidates = [];
  const rawWords = rawText.split(" ");
  if (rawWords.length >= 4) {
    for (const winLen of [7, 6, 5, 4]) {
      if (rawWords.length < winLen) continue;
      for (let i = 0; i <= rawWords.length - winLen; i++) {
        const chunk = rawWords.slice(i, i + winLen);
        if (chunk.slice(0, -1).some((w) => w.endsWith("-"))) continue;
        const phrase = chunk.join(" ").replace(/^[.,;:!?"'()\[\]]+|[.,;:!?"'()\[\]]+$/g, "");
        if (phrase.length < 16 || phrase.length > 95) continue;
        const pl = phrase.toLowerCase();
        const pw = pl
          .split(" ")
          .map((w) => w.replace(/^[.,;:!?"'()\[\]]+|[.,;:!?"'()\[\]]+$/g, ""))
          .filter((w) => w.length >= 3);
        if (!pw.length) continue;
        let matchedW = 0;
        for (const w of pw) {
          if (snipWords.has(w)) matchedW++;
        }
        let overlap = matchedW / pw.length;
        if (snipNorm.includes(pl)) overlap += 1.0;
        if (overlap < 0.65) continue;
        const isUnique = otherRaws.every((o) => !o.includes(pl)) ? 1.0 : 0.0;
        candidates.push({ score: overlap + 2.0 * isUnique + 0.01 * winLen, phrase });
      }
    }
  }

  const cjkRuns = rawText.match(CJK_PHRASE_RE) || [];
  for (const run of cjkRuns) {
    if (run.length < 8) continue;
    for (const winLen of [20, 14, 10]) {
      if (run.length < winLen) continue;
      for (let i = 0; i <= run.length - winLen; i++) {
        const phrase = run.slice(i, i + winLen).replace(/^[，、：（）《》“” ]+|[，、：（）《》“” ]+$/g, "");
        if (phrase.length < 8) continue;
        const { compact: pCompact } = normalizeForMatch(phrase);
        if (pCompact.length < 8 || !snipCompact.includes(pCompact)) continue;
        const pl = phrase.toLowerCase();
        const isUnique = otherRaws.every((o) => !o.includes(pl)) ? 1.0 : 0.0;
        candidates.push({ score: 1.8 + 2.0 * isUnique + 0.02 * phrase.length, phrase });
      }
    }
  }

  if (candidates.length) {
    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.phrase.length - a.phrase.length;
    });
    return candidates[0].phrase;
  }

  return extractFallbackHighlightQuery(snippet);
}

function matchSnippetToPage(snippet, pages) {
  if (!pages || !pages.length || !snippet) {
    return { page: null, confidence: 0, method: "none", totalPages: pages ? pages.length : 0, highlightQuery: "" };
  }

  let rawSegments = String(snippet)
    .split(/\.{3,}|…+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!rawSegments.length) rawSegments = [snippet];

  const { norm: fullNorm, compact: fullCompact } = normalizeForMatch(snippet);
  if (fullCompact.length < 12) {
    return { page: null, confidence: 0, method: "too_short", totalPages: pages.length, highlightQuery: "" };
  }

  const probeSlices = [];
  for (const seg of rawSegments) {
    const { compact: segCompact } = normalizeForMatch(seg);
    if (segCompact.length >= 18) {
      if (segCompact.length <= 90) {
        probeSlices.push(segCompact);
      } else {
        const step = Math.max(30, Math.floor(segCompact.length / 4));
        for (let pos = 0; pos <= segCompact.length - 45; pos += step) {
          probeSlices.push(segCompact.slice(pos, pos + 55));
        }
        probeSlices.push(segCompact.slice(-55));
      }
    }
  }
  if (!probeSlices.length && fullCompact.length >= 12) {
    probeSlices.push(fullCompact);
  }

  if (probeSlices.length) {
    let bestPage = null;
    let bestHits = 0;
    let bestLen = 0;
    for (const p of pages) {
      const c = p.compact;
      if (!c) continue;
      let hits = 0;
      let maxSliceLen = 0;
      for (const sl of probeSlices) {
        if (c.includes(sl)) {
          hits++;
          if (sl.length > maxSliceLen) maxSliceLen = sl.length;
        }
      }
      if (hits > bestHits || (hits === bestHits && maxSliceLen > bestLen)) {
        bestHits = hits;
        bestLen = maxSliceLen;
        bestPage = p.page;
      }
    }

    if (bestPage !== null && bestHits > 0) {
      const conf = Math.min(1.0, 0.78 + 0.22 * (bestHits / probeSlices.length));
      const hq = pickHighlightQuery(snippet, bestPage, pages);
      return {
        page: bestPage,
        confidence: Math.round(conf * 1000) / 1000,
        method: "exact_phrase",
        totalPages: pages.length,
        highlightQuery: hq,
        fallbackQuery: shortenHighlightQuery(hq),
      };
    }
  }

  const words = fullNorm.split(" ").filter((w) => w.length >= 2);
  let wordShingles = [];
  if (words.length >= 5) {
    for (let i = 0; i <= words.length - 4; i++) {
      wordShingles.push(words.slice(i, i + 4).join(" "));
    }
  }
  let charShingles = [];
  if (fullCompact.length >= 20) {
    for (let i = 0; i <= fullCompact.length - 10; i += 3) {
      charShingles.push(fullCompact.slice(i, i + 10));
    }
  }

  wordShingles = Array.from(new Set(wordShingles)).slice(0, 40);
  charShingles = Array.from(new Set(charShingles)).slice(0, 50);
  const totalShingles = wordShingles.length + charShingles.length;
  if (!totalShingles) {
    return { page: null, confidence: 0, method: "no_shingles", totalPages: pages.length, highlightQuery: "" };
  }

  const scores = [];
  for (const p of pages) {
    let hits = 0;
    for (const ws of wordShingles) {
      if (p.norm.includes(ws)) hits++;
    }
    for (const cs of charShingles) {
      if (p.compact.includes(cs)) hits++;
    }
    if (hits > 0) {
      scores.push({ score: hits / totalShingles, hits, page: p.page });
    }
  }

  if (!scores.length) {
    return { page: null, confidence: 0, method: "no_match", totalPages: pages.length, highlightQuery: "" };
  }

  scores.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.hits !== a.hits) return b.hits - a.hits;
    return a.page - b.page;
  });

  const top = scores[0];
  if ((top.hits >= 2 && top.score >= 0.24) || (fullCompact.length < 30 && top.hits >= 1 && top.score >= 0.2)) {
    const hq = pickHighlightQuery(snippet, top.page, pages);
    return {
      page: top.page,
      confidence: Math.round(Math.min(0.95, top.score) * 1000) / 1000,
      method: "shingle",
      totalPages: pages.length,
      highlightQuery: hq,
      fallbackQuery: shortenHighlightQuery(hq),
    };
  }

  for (const cand of scores.slice(0, 3)) {
    if (cand.score < 0.1) continue;
    const pObj = pages.find((p) => p.page === cand.page);
    if (!pObj) continue;
    const anchorMatch = findPassageCharRange(pObj.compact, snippet, "");
    if (anchorMatch && anchorMatch.method === "start_end_anchors") {
      const hq = pickHighlightQuery(snippet, cand.page, pages);
      return {
        page: cand.page,
        confidence: Math.round(Math.max(0.75, cand.score) * 1000) / 1000,
        method: "anchor_rescue",
        totalPages: pages.length,
        highlightQuery: hq,
        fallbackQuery: shortenHighlightQuery(hq),
      };
    }
  }

  return {
    page: null,
    confidence: Math.round(top.score * 1000) / 1000,
    method: "low_confidence",
    totalPages: pages.length,
    highlightQuery: "",
  };
}

function buildCompactCharIndex(chars) {
  const compactChars = [];
  const charIndexMap = [];
  const len = chars ? chars.length : 0;
  for (let j = 0; j < len; j++) {
    const ch = chars[j];
    if (!ch || ch.ignorable) continue;
    const rawU = String(ch.u || "");
    if (!rawU) continue;
    const normU = replaceLigatures(rawU.normalize("NFKC")).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    for (let k = 0; k < normU.length; k++) {
      compactChars.push(normU[k]);
      charIndexMap.push(j);
    }
  }
  return { compactPage: compactChars.join(""), charIndexMap };
}

function anchorLengths(needleLen, minLen) {
  const out = [];
  if (needleLen >= minLen && needleLen <= 24) out.push(needleLen);
  for (const len of [24, 18, 14, 10, 7, 5]) {
    if (len >= minLen && needleLen >= len && !out.includes(len)) out.push(len);
  }
  return out;
}

function findAnchorHit(haystack, needle, fromIdx, toIdx, minLen) {
  if (!needle || needle.length < minLen) return null;
  const sub = haystack.slice(fromIdx, toIdx);
  for (const len of anchorLengths(needle.length, minLen)) {
    const probe = needle.slice(0, len);
    const pos = sub.indexOf(probe);
    if (pos !== -1) return { index: fromIdx + pos, length: len };
  }
  return null;
}

function findEndAnchorHit(haystack, needle, fromIdx, toIdx, minLen) {
  if (!needle || needle.length < minLen) return null;
  const sub = haystack.slice(fromIdx, toIdx);
  for (const len of anchorLengths(needle.length, minLen)) {
    const probe = needle.slice(-len);
    const pos = sub.lastIndexOf(probe);
    if (pos !== -1) return { index: fromIdx + pos, length: len };
  }
  return null;
}

/**
 * Pure-text start/end anchor matching against pageData.chars, completely ignoring
 * PDF line breaks, spaces, hyphens, and punctuation.
 */
function findPassageCharRange(compactPage, snippet, fallbackQuery = "") {
  if (!compactPage) return null;
  const rawSegments = String(snippet || "")
    .split(/\.{3,}|…+/)
    .map((s) => normalizeForMatch(s).compact)
    .filter((c) => c.length >= 4);

  let firstSeg = rawSegments.find((c) => c.length >= 7) || rawSegments[0] || "";
  let lastSeg = rawSegments[rawSegments.length - 1] || firstSeg;
  const fullCompact = normalizeForMatch(snippet || "").compact;

  if (!firstSeg && fallbackQuery) {
    firstSeg = normalizeForMatch(fallbackQuery).compact;
    lastSeg = firstSeg;
  }
  if (firstSeg.length < 7 && fallbackQuery) {
    const fq = normalizeForMatch(fallbackQuery).compact;
    if (fq.length >= 7) {
      firstSeg = fq;
      lastSeg = fq;
    }
  }
  if (firstSeg.length < 6) return null;

  let startHit = findAnchorHit(compactPage, firstSeg, 0, compactPage.length, 7);
  if (!startHit && firstSeg.length >= 12) {
    // Slide across first half in case NotebookLM truncated or inserted a citation tag at the very start
    const maxOffset = Math.min(firstSeg.length - 10, Math.floor(firstSeg.length * 0.6));
    for (let off = 2; off <= maxOffset; off += 2) {
      const probe = firstSeg.slice(off, off + 12);
      const pos = compactPage.indexOf(probe);
      if (pos !== -1) {
        startHit = { index: pos, length: probe.length };
        break;
      }
    }
  }

  if (!startHit && lastSeg && lastSeg !== firstSeg) {
    const tailHit = findEndAnchorHit(compactPage, lastSeg, 0, compactPage.length, 7);
    if (tailHit) {
      return {
        startK: Math.max(0, tailHit.index - Math.min(lastSeg.length, 160) + tailHit.length),
        endK: Math.min(compactPage.length - 1, tailHit.index + tailHit.length - 1),
        method: "end_anchor_only",
      };
    }
  }

  if (!startHit && fallbackQuery) {
    const fq = normalizeForMatch(fallbackQuery).compact;
    startHit = findAnchorHit(compactPage, fq, 0, compactPage.length, 6);
    if (startHit) {
      return {
        startK: startHit.index,
        endK: Math.min(compactPage.length - 1, startHit.index + fq.length - 1),
        method: "query_pure_text",
      };
    }
  }

  if (!startHit) return null;

  const startK = startHit.index;
  const expectedSpan = Math.max(fullCompact.length, firstSeg.length, 80);
  const searchTo = Math.min(compactPage.length, startK + Math.round(expectedSpan * 1.8) + 120);

  let endHit = findEndAnchorHit(compactPage, lastSeg, startK, searchTo, 5);
  if (!endHit && lastSeg.length >= 14) {
    const minOff = Math.max(0, lastSeg.length - Math.floor(lastSeg.length * 0.6) - 10);
    for (let off = lastSeg.length - 12; off >= minOff; off -= 2) {
      const probe = lastSeg.slice(off, off + 10);
      const sub = compactPage.slice(startK, searchTo);
      const pos = sub.lastIndexOf(probe);
      if (pos !== -1) {
        endHit = { index: startK + pos, length: probe.length };
        break;
      }
    }
  }

  let endK;
  let method = "start_end_anchors";
  if (endHit && endHit.index + endHit.length - 1 >= startK) {
    endK = Math.min(compactPage.length - 1, endHit.index + endHit.length - 1);
  } else {
    endK = Math.min(compactPage.length - 1, startK + Math.min(Math.max(firstSeg.length, 40), 220) - 1);
    method = "start_anchor_span";
  }

  return { startK, endK, method };
}

function buildTightLineRects(chars, startIdx, endIdx) {
  const rects = [];
  let cur = null;
  let curCy = 0;
  let curH = 0;

  for (let i = startIdx; i <= endIdx && i < chars.length; i++) {
    const ch = chars[i];
    if (!ch || !ch.rect) continue;
    const raw = ch.rect;
    const x1 = Math.min(Number(raw[0]), Number(raw[2]));
    const y1 = Math.min(Number(raw[1]), Number(raw[3]));
    const x2 = Math.max(Number(raw[0]), Number(raw[2]));
    const y2 = Math.max(Number(raw[1]), Number(raw[3]));
    if (!(x2 > x1 && y2 > y1)) continue;

    const h = y2 - y1;
    const cy = (y1 + y2) / 2;

    if (!cur) {
      cur = [x1, y1, x2, y2];
      curCy = cy;
      curH = h;
    } else {
      const sameLine = Math.abs(cy - curCy) <= Math.max(4, curH * 0.7);
      const closeHoriz = x1 - cur[2] <= Math.max(24, curH * 2.5) && x2 >= cur[0] - Math.max(10, curH);
      if (sameLine && closeHoriz) {
        cur[0] = Math.min(cur[0], x1);
        cur[1] = Math.min(cur[1], y1);
        cur[2] = Math.max(cur[2], x2);
        cur[3] = Math.max(cur[3], y2);
        curCy = (cur[1] + cur[3]) / 2;
        curH = cur[3] - cur[1];
      } else {
        rects.push(cur);
        cur = [x1, y1, x2, y2];
        curCy = cy;
        curH = h;
      }
    }

    if (ch.lineBreakAfter || ch.paragraphBreakAfter) {
      if (cur) {
        rects.push(cur);
        cur = null;
      }
    }
  }
  if (cur) rects.push(cur);
  return rects;
}

function parseZoteroUriParts(uri) {
  const m = String(uri || "").match(
    /^zotero:\/\/(open-pdf|select)\/(library|groups\/(\d+))\/items\/([A-Za-z0-9]{4,16})(?:\?page=(\d{1,5}))?$/
  );
  if (!m) return null;
  return {
    action: m[1],
    libraryType: m[3] ? "group" : "user",
    groupId: m[3] ? parseInt(m[3], 10) : null,
    key: m[4],
    page: m[5] ? parseInt(m[5], 10) : null,
  };
}

// --- Zotero Runtime Integration ---

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureDb() {
  if (_db && _dbInitPromise) {
    await _dbInitPromise;
    return _db;
  }
  _db = new Zotero.DBConnection("notebooklm_deeplink");
  _dbInitPromise = (async () => {
    await _db.queryAsync(`
      CREATE TABLE IF NOT EXISTS mappings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        notebook_id TEXT NOT NULL DEFAULT '*',
        source_title TEXT NOT NULL,
        source_norm TEXT NOT NULL,
        attachment_key TEXT NOT NULL,
        parent_item_key TEXT,
        library_type TEXT NOT NULL DEFAULT 'user',
        group_id INTEGER NOT NULL DEFAULT 0,
        match_type TEXT NOT NULL DEFAULT 'manual',
        confidence REAL NOT NULL DEFAULT 1.0,
        updated_at TEXT NOT NULL,
        UNIQUE(notebook_id, source_title)
      )
    `);
    await _db.queryAsync("CREATE INDEX IF NOT EXISTS idx_mappings_norm ON mappings(source_norm)");
  })();
  await _dbInitPromise;
  return _db;
}

function rowToMapping(row) {
  return {
    id: row.id,
    notebookId: row.notebook_id,
    sourceTitle: row.source_title,
    sourceNorm: row.source_norm,
    attachmentKey: row.attachment_key,
    parentItemKey: row.parent_item_key,
    libraryType: row.library_type,
    groupId: row.group_id > 0 ? row.group_id : null,
    matchType: row.match_type,
    confidence: row.confidence,
    updatedAt: row.updated_at,
  };
}

async function countMappings() {
  const db = await ensureDb();
  const count = await db.valueQueryAsync("SELECT COUNT(*) FROM mappings");
  return Number(count || 0);
}

async function listMappings(notebookId = null) {
  const db = await ensureDb();
  let rows;
  if (notebookId) {
    rows = await db.queryAsync(
      `SELECT * FROM mappings
       WHERE notebook_id = ? OR notebook_id = '*'
       ORDER BY CASE WHEN notebook_id = ? THEN 0 ELSE 1 END, updated_at DESC`,
      [notebookId, notebookId]
    );
  } else {
    rows = await db.queryAsync("SELECT * FROM mappings ORDER BY updated_at DESC");
  }
  return (rows || []).map(rowToMapping);
}

async function findMapping(sourceTitle, notebookId = "*") {
  const db = await ensureDb();
  const sourceNorm = normalizeTitle(sourceTitle);
  let rows = await db.queryAsync(
    `SELECT * FROM mappings
     WHERE source_title = ? AND notebook_id IN (?, '*')
     ORDER BY CASE WHEN notebook_id = ? THEN 0 ELSE 1 END
     LIMIT 1`,
    [sourceTitle, notebookId, notebookId]
  );
  if (rows && rows.length) return rowToMapping(rows[0]);

  if (sourceNorm) {
    rows = await db.queryAsync(
      `SELECT * FROM mappings
       WHERE source_norm = ? AND notebook_id IN (?, '*')
       ORDER BY CASE WHEN notebook_id = ? THEN 0 ELSE 1 END
       LIMIT 1`,
      [sourceNorm, notebookId, notebookId]
    );
    if (rows && rows.length) return rowToMapping(rows[0]);
  }
  return null;
}

async function upsertMapping({
  sourceTitle,
  attachmentKey,
  parentItemKey = null,
  libraryType = "user",
  groupId = null,
  notebookId = "*",
  matchType = "manual",
  confidence = 1.0,
}) {
  const cleanTitle = String(sourceTitle || "").trim();
  if (!cleanTitle) throw new Error("sourceTitle must not be empty");
  if (!KEY_RE.test(String(attachmentKey || ""))) throw new Error("Invalid attachmentKey format");
  const nbId = String(notebookId || "*").trim() || "*";
  const norm = normalizeTitle(cleanTitle);
  const ts = nowIso();
  const db = await ensureDb();

  await db.queryAsync(
    `INSERT INTO mappings (
       notebook_id, source_title, source_norm, attachment_key,
       parent_item_key, library_type, group_id, match_type, confidence, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(notebook_id, source_title) DO UPDATE SET
       source_norm = excluded.source_norm,
       attachment_key = excluded.attachment_key,
       parent_item_key = excluded.parent_item_key,
       library_type = excluded.library_type,
       group_id = excluded.group_id,
       match_type = excluded.match_type,
       confidence = excluded.confidence,
       updated_at = excluded.updated_at`,
    [
      nbId,
      cleanTitle,
      norm,
      attachmentKey,
      parentItemKey || attachmentKey,
      libraryType || "user",
      groupId != null ? Number(groupId) : 0,
      matchType || "manual",
      Number(confidence || 1.0),
      ts,
    ]
  );

  const rows = await db.queryAsync(
    "SELECT * FROM mappings WHERE notebook_id = ? AND source_title = ?",
    [nbId, cleanTitle]
  );
  return rows && rows.length ? rowToMapping(rows[0]) : null;
}

async function deleteMapping(sourceTitle, notebookId = "*") {
  const db = await ensureDb();
  const nbId = String(notebookId || "*").trim() || "*";
  const cleanTitle = String(sourceTitle || "").trim();
  const before = await db.valueQueryAsync(
    "SELECT COUNT(*) FROM mappings WHERE notebook_id = ? AND source_title = ?",
    [nbId, cleanTitle]
  );
  if (!before) return false;
  await db.queryAsync("DELETE FROM mappings WHERE notebook_id = ? AND source_title = ?", [
    nbId,
    cleanTitle,
  ]);
  return true;
}

async function getCatalogItems(force = false) {
  const now = Date.now();
  if (!force && _catalogCache.items && now - _catalogCache.ts < 5000) {
    return _catalogCache;
  }

  // Important: keep "SELECT " on one line with a space; Zotero db.js checks /^[^a-z]*[^ ]+/i == 'select'.
  const rawRows = await Zotero.DB.queryAsync(
    `SELECT att.itemID AS att_id,
      att_item.key AS attachment_key,
      att.parentItemID AS parent_id,
      par_item.key AS parent_key,
      att.contentType AS content_type,
      att.path AS raw_path,
      lib.type AS library_type,
      grp.groupID AS group_id
    FROM itemAttachments att
    JOIN items att_item ON att_item.itemID = att.itemID
    JOIN libraries lib ON lib.libraryID = att_item.libraryID
    LEFT JOIN groups grp ON grp.libraryID = att_item.libraryID
    LEFT JOIN items par_item ON par_item.itemID = att.parentItemID
    WHERE att.itemID NOT IN (SELECT itemID FROM deletedItems)
      AND (att.parentItemID IS NULL OR att.parentItemID NOT IN (SELECT itemID FROM deletedItems))`
  );
  const rows = (rawRows || []).filter(
    (r) => r.content_type === "application/pdf" || /\.pdf$/i.test(String(r.raw_path || ""))
  );

  const fieldRows = await Zotero.DB.queryAsync(
    "SELECT fieldID, fieldName FROM fields WHERE fieldName IN ('title', 'date', 'DOI', 'shortTitle', 'publicationTitle')"
  );
  const fieldIdToName = new Map();
  for (const fr of fieldRows || []) {
    fieldIdToName.set(fr.fieldID, fr.fieldName);
  }

  const targetIds = new Set();
  for (const r of rows || []) {
    targetIds.add(r.att_id);
    if (r.parent_id !== null && r.parent_id !== undefined) targetIds.add(r.parent_id);
  }

  const fieldsByItem = new Map();
  const creatorsByItem = new Map();
  const idList = Array.from(targetIds);
  const fieldIds = Array.from(fieldIdToName.keys());

  for (let i = 0; i < idList.length; i += 400) {
    const chunk = idList.slice(i, i + 400);
    const idPlaceholders = chunk.map(() => "?").join(",");

    if (fieldIds.length) {
      const fPlaceholders = fieldIds.map(() => "?").join(",");
      const metaRows = await Zotero.DB.queryAsync(
        `SELECT idata.itemID, idata.fieldID, val.value
         FROM itemData idata
         JOIN itemDataValues val ON val.valueID = idata.valueID
         WHERE idata.itemID IN (${idPlaceholders})
           AND idata.fieldID IN (${fPlaceholders})`,
        [...chunk, ...fieldIds]
      );
      for (const mr of metaRows || []) {
        const fname = fieldIdToName.get(mr.fieldID);
        if (fname && mr.value !== null && mr.value !== undefined) {
          if (!fieldsByItem.has(mr.itemID)) fieldsByItem.set(mr.itemID, {});
          fieldsByItem.get(mr.itemID)[fname] = String(mr.value);
        }
      }
    }

    const creatorRows = await Zotero.DB.queryAsync(
      `SELECT ic.itemID, c.firstName, c.lastName, c.fieldMode
       FROM itemCreators ic
       JOIN creators c ON c.creatorID = ic.creatorID
       WHERE ic.itemID IN (${idPlaceholders})
       ORDER BY ic.itemID, ic.orderIndex`,
      chunk
    );
    for (const cr of creatorRows || []) {
      const last = String(cr.lastName || "").trim();
      const first = String(cr.firstName || "").trim();
      const display = cr.fieldMode === 1 || !first ? last : last ? `${last}, ${first}` : first;
      if (display) {
        if (!creatorsByItem.has(cr.itemID)) creatorsByItem.set(cr.itemID, []);
        creatorsByItem.get(cr.itemID).push(display);
      }
    }
  }

  const items = [];
  const byKey = new Map();
  for (const r of rows || []) {
    const attKey = r.attachment_key;
    const parentId = r.parent_id;
    const parentKey = r.parent_key || attKey;
    const attMeta = fieldsByItem.get(r.att_id) || {};
    const parMeta = parentId != null ? fieldsByItem.get(parentId) || {} : {};

    let filename = "";
    if (r.raw_path) {
      const cleaned = String(r.raw_path).replace(/^(?:storage:|attachments:)/, "");
      const parts = cleaned.split(/[\\/]/);
      filename = parts[parts.length - 1] || "";
    }
    if (!filename) filename = attMeta.title || `${attKey}.pdf`;

    const title = parMeta.title || attMeta.title || filename.replace(/\.pdf$/i, "");
    const yearMatch = String(parMeta.date || "").match(YEAR_RE);
    const year = yearMatch ? yearMatch[1] : "";
    const authors = parentId != null ? creatorsByItem.get(parentId) || [] : [];
    const firstAuthor = authors.length ? authors[0].split(",")[0].trim() : "";
    const prefix = [firstAuthor, year ? `(${year})` : ""].filter(Boolean).join(" ");
    const citationLabel = prefix ? `${prefix} — ${title}` : title;

    const record = {
      attachmentKey: attKey,
      parentItemKey: parentKey,
      libraryType: r.library_type || "user",
      groupId: r.group_id ?? null,
      title,
      shortTitle: parMeta.shortTitle || "",
      filename,
      authors,
      year,
      doi: parMeta.DOI || "",
      publicationTitle: parMeta.publicationTitle || "",
      citationLabel,
      hasPdfFile: Boolean(r.raw_path),
      _itemID: r.att_id,
      _normFilename: normalizeTitle(filename),
      _normTitle: normalizeTitle(title),
      _tokens: tokenizeTitle(`${filename} ${title} ${authors.join(" ")} ${year}`),
    };
    items.push(record);
    byKey.set(attKey, record);
  }

  items.sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
  _catalogCache = { ts: now, items, byKey };
  return _catalogCache;
}

function buildNormalizedPages(rawPages) {
  return rawPages.map((rawText, idx) => {
    const { norm, compact } = normalizeForMatch(rawText);
    return {
      page: idx + 1,
      raw: normalizeRawForFind(rawText),
      norm,
      compact,
    };
  });
}

async function resolveLibraryId(libraryType, groupId) {
  if (libraryType === "group" && groupId !== null && groupId !== undefined) {
    const gid = parseInt(groupId, 10);
    if (!Number.isNaN(gid)) {
      const libID = Zotero.Groups.getLibraryIDFromGroupID(gid);
      if (libID) return libID;
    }
  }
  return Zotero.Libraries.userLibraryID;
}

async function getAttachmentItem(attachmentKey, libraryType = null, groupId = null) {
  if (libraryType) {
    const libID = await resolveLibraryId(libraryType, groupId);
    const it = await Zotero.Items.getByLibraryAndKeyAsync(libID, attachmentKey);
    if (it) return it;
  }
  const { byKey } = await getCatalogItems();
  const rec = byKey.get(attachmentKey);
  if (rec) {
    return await Zotero.Items.getAsync(rec._itemID);
  }
  return await Zotero.Items.getByLibraryAndKeyAsync(Zotero.Libraries.userLibraryID, attachmentKey);
}

async function loadPagesForItem(item, forceWorker = false) {
  const cached = _pdfPageCache.get(item.key);
  if (cached && (!forceWorker || cached.full)) {
    return cached;
  }

  if (!forceWorker && Zotero.Fulltext?.getItemCacheFile) {
    try {
      const cacheFile = Zotero.Fulltext.getItemCacheFile(item);
      if (cacheFile && (await IOUtils.exists(cacheFile.path))) {
        const ftText = await IOUtils.readUTF8(cacheFile.path);
        if (ftText) {
          const pages = buildNormalizedPages(ftText.split("\f"));
          const entry = { pages, full: false };
          _pdfPageCache.set(item.key, entry);
          return entry;
        }
      }
    } catch (_) {
      // Fallback to PDFWorker
    }
  }

  if (Zotero.PDFWorker?.getFullText) {
    const res = await Zotero.PDFWorker.getFullText(item.id, null, true);
    if (res?.text) {
      const pages = buildNormalizedPages(res.text.split("\f"));
      const entry = { pages, full: true };
      // Simple LRU cap
      if (_pdfPageCache.size > 40) {
        const firstKey = _pdfPageCache.keys().next().value;
        _pdfPageCache.delete(firstKey);
      }
      _pdfPageCache.set(item.key, entry);
      return entry;
    }
  }
  return { pages: [], full: true };
}

async function findActiveReader(itemId, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const readers = Zotero.Reader._readers || [];
    const match = readers.find((r) => r.itemID === itemId && !r._isTabClosed);
    if (match) return match;
    await sleep(80);
  }
  return null;
}

function raceTimeout(promiseOrThenable, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        reject(new Error(`${label}_timeout`));
      }
    }, timeoutMs);
    try {
      Promise.resolve(promiseOrThenable).then(
        (val) => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(val);
          }
        },
        (err) => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            reject(err);
          }
        }
      );
    } catch (err) {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    }
  });
}

async function waitForPdfReady(reader, timeoutMs = 4500) {
  const deadline = Date.now() + timeoutMs;
  let lastState = { ready: false };
  while (Date.now() < deadline) {
    const internal = reader?._internalReader?.wrappedJSObject || reader?._internalReader;
    const view = internal?._activePrimaryView?.wrappedJSObject || internal?._activePrimaryView;
    const pdfWin = view?._iframeWindow?.wrappedJSObject || view?._iframeWindow;
    const app = pdfWin?.PDFViewerApplication;
    const pdfDoc = app?.pdfDocument || view?._findController?._pdfDocument;
    const viewerPages = app?.pdfViewer?._pages;
    lastState = {
      ready: false,
      hasInternal: Boolean(internal),
      hasView: Boolean(view),
      hasPdfWin: Boolean(pdfWin),
      hasPdfDoc: Boolean(pdfDoc),
      viewerPagesCount: viewerPages ? viewerPages.length : 0,
    };
    if (internal && view && pdfDoc && viewerPages && viewerPages.length) {
      lastState.ready = true;
      return lastState;
    }
    await sleep(60);
  }
  return lastState;
}

function cloneIntoReaderWindow(obj, win) {
  if (typeof Components !== "undefined" && Components.utils && typeof Components.utils.cloneInto === "function") {
    return Components.utils.cloneInto(obj, win);
  }
  return (win.wrappedJSObject || win).JSON.parse(JSON.stringify(obj));
}

function pushFindState(reader, stateObj) {
  const internal = reader?._internalReader?.wrappedJSObject || reader?._internalReader;
  const win = reader._iframeWindow;
  if (!internal || !win) return false;
  const cloned = cloneIntoReaderWindow({ primaryViewFindState: stateObj }, win);
  internal._updateState(cloned);
  return true;
}

function getReaderViewAndDocs(reader) {
  const internal = reader?._internalReader?.wrappedJSObject || reader?._internalReader;
  const rawView = internal?._activePrimaryView?.wrappedJSObject || internal?._activePrimaryView;
  const rawPdfWin = rawView?._iframeWindow?.wrappedJSObject || rawView?._iframeWindow || null;
  const pdfDoc = rawPdfWin?.document || rawView?._iframeWindow?.document || null;
  const readerWin = reader?._iframeWindow?.wrappedJSObject || reader?._iframeWindow || null;
  const rawPdfDoc =
    rawPdfWin?.PDFViewerApplication?.pdfDocument ||
    rawView?._findController?._pdfDocument ||
    null;
  return { internal, rawView, rawPdfWin, pdfDoc, readerWin, rawPdfDoc };
}

function clearTempYellowHighlights(reader) {
  try {
    const prevCleanup = _overlayCleanupByReader.get(reader);
    if (typeof prevCleanup === "function") {
      prevCleanup();
    }
    const { pdfDoc } = getReaderViewAndDocs(reader);
    if (pdfDoc) {
      pdfDoc.querySelectorAll(".nlm-zotero-temp-highlight").forEach((el) => el.remove());
    }
  } catch (_) {
    // Ignore cleanup errors
  }
}

async function waitForPageObj(rawView, pageIdx, timeoutMs = 1500) {
  // Wait for PDF.js PageView & Zotero Page wrapper to mount on the scrolled target page
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pagesArr = rawView?._pages || [];
    for (let i = 0; i < pagesArr.length; i++) {
      if (pagesArr[i] && pagesArr[i].pageIndex === pageIdx && pagesArr[i]._originalPage?.div) {
        return pagesArr[i];
      }
    }
    await sleep(60);
  }
  return null;
}

/**
 * Shared renderer for bright temporary yellow paragraph/match highlights.
 */
function renderYellowOverlayOnPage(reader, rawView, pageObj, targetPos, { autoClearMs = 0, clearOnFindClose = false } = {}) {
  const { rawPdfWin, readerWin, pdfDoc } = getReaderViewAndDocs(reader);
  const pageDiv = pageObj?._originalPage?.div;
  const scale = Number(pageObj?._originalPage?.viewport?.scale || 1) || 1;
  if (!pageObj || !pageDiv) {
    return { painted: false, reason: "no_page_div", viewRectCount: 0 };
  }

  let viewPosRaw = null;
  try {
    const cloneTarget = reader?._iframeWindow || readerWin || rawPdfWin;
    const posForView =
      cloneTarget && targetPos && !targetPos.wrappedJSObject
        ? cloneIntoReaderWindow(targetPos, cloneTarget)
        : targetPos;
    viewPosRaw = pageObj._p2v(posForView);
  } catch (err) {
    return { painted: false, reason: `p2v_error:${String(err?.message || err)}`, viewRectCount: 0 };
  }

  const viewPos = viewPosRaw?.wrappedJSObject || viewPosRaw;
  const rects = viewPos?.rects;
  if (!rects || !rects.length) {
    return { painted: false, reason: "empty_view_rects", viewRectCount: 0 };
  }

  clearTempYellowHighlights(reader);

  const doc = pageDiv.ownerDocument || pdfDoc;
  if (!doc) {
    return { painted: false, reason: "no_owner_doc", viewRectCount: 0 };
  }

  const holder = doc.createElement("div");
  holder.className = "nlm-zotero-temp-highlight";
  holder.style.cssText = "display: contents;";

  const isDark = rawView?._themeColorScheme === "dark";
  const blend = isDark ? "plus-lighter" : "multiply";
  const opacity = isDark ? "0.38" : "0.55";

  let renderedCount = 0;
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    const x1 = Number(r[0]);
    const y1 = Number(r[1]);
    const x2 = Number(r[2]);
    const y2 = Number(r[3]);
    if (!(x2 > x1 && y2 > y1)) continue;
    const rectEl = doc.createElement("div");
    rectEl.className = "nlm-zotero-temp-rect";
    rectEl.style.cssText =
      `position: absolute; z-index: 3; pointer-events: none;` +
      `left: calc(${(x1 / scale).toFixed(4)}px * var(--scale-factor));` +
      `top: calc(${(y1 / scale).toFixed(4)}px * var(--scale-factor));` +
      `width: calc(${((x2 - x1) / scale).toFixed(4)}px * var(--scale-factor));` +
      `height: calc(${((y2 - y1) / scale).toFixed(4)}px * var(--scale-factor));` +
      `background-color: #ffe100; opacity: ${opacity}; mix-blend-mode: ${blend}; border-radius: 3px;`;
    holder.appendChild(rectEl);
    renderedCount++;
  }

  if (!renderedCount) {
    return { painted: false, reason: "degenerate_view_rects", viewRectCount: 0 };
  }

  pageDiv.appendChild(holder);

  const startedAt = Date.now();
  let cleaned = false;
  let pollTimer = null;

  const escapeTargets = [];
  for (const w of [pdfDoc, rawPdfWin, readerWin]) {
    if (w && typeof w.addEventListener === "function" && !escapeTargets.includes(w)) {
      escapeTargets.push(w);
    }
  }

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const t of escapeTargets) {
      try {
        t.removeEventListener("keydown", onKeyDown, true);
      } catch (_) {}
    }
    try {
      if (holder.isConnected) holder.remove();
    } catch (_) {}
    if (_overlayCleanupByReader.get(reader) === cleanup) {
      _overlayCleanupByReader.delete(reader);
    }
  };

  const onKeyDown = (ev) => {
    if (ev && ev.key === "Escape") {
      cleanup();
    }
  };

  for (const t of escapeTargets) {
    try {
      t.addEventListener("keydown", onKeyDown, true);
    } catch (_) {}
  }

  _overlayCleanupByReader.set(reader, cleanup);

  pollTimer = setInterval(() => {
    try {
      const findActive = Boolean(reader._internalReader?._state?.primaryViewFindState?.active);
      const expired = autoClearMs > 0 && Date.now() - startedAt >= autoClearMs;
      if (!holder.isConnected || expired || (clearOnFindClose && !findActive)) {
        cleanup();
      }
    } catch (_) {
      cleanup();
    }
  }, 350);

  const cssScaleFactor = doc.defaultView?.getComputedStyle?.(pageDiv)?.getPropertyValue?.("--scale-factor")?.trim() || null;
  const firstRect = rects[0];
  return {
    painted: true,
    reason: "ok",
    viewRectCount: renderedCount,
    scale,
    cssScaleFactor,
    sampleViewRect: firstRect ? [Number(firstRect[0]), Number(firstRect[1]), Number(firstRect[2]), Number(firstRect[3])] : null,
  };
}

async function highlightPassageByAnchors(reader, pageIdx, snippet, fallbackQuery = "", { autoClearMs = 0 } = {}) {
  const { rawView, rawPdfWin, rawPdfDoc } = getReaderViewAndDocs(reader);
  if (!rawView || (!rawPdfDoc && !rawView?._pdfPages?.[pageIdx])) {
    return { ok: false, reason: "no_pdf_doc", pageIdx };
  }

  let rawPageData = null;
  const cachedPage = rawView?._pdfPages?.[pageIdx];
  const cachedUnwrapped = cachedPage?.wrappedJSObject || cachedPage;
  if (cachedUnwrapped?.chars?.length) {
    rawPageData = cachedUnwrapped;
  } else if (rawPdfDoc && typeof rawPdfDoc.getPageData === "function") {
    try {
      const arg = cloneIntoReaderWindow({ pageIndex: pageIdx }, rawPdfWin || reader?._iframeWindow);
      const pageData = await raceTimeout(rawPdfDoc.getPageData(arg), 3500, "getPageData");
      rawPageData = pageData?.wrappedJSObject || pageData;
    } catch (err) {
      return { ok: false, reason: `getPageData_error:${String(err?.message || err)}`, pageIdx };
    }
  }

  const chars = rawPageData?.chars;
  if (!chars || !chars.length) {
    return { ok: false, reason: "empty_page_chars", pageIdx };
  }

  const { compactPage, charIndexMap } = buildCompactCharIndex(chars);
  const range = findPassageCharRange(compactPage, snippet, fallbackQuery);
  if (!range) {
    return {
      ok: false,
      reason: "no_anchor_match",
      pageIdx,
      compactPageLen: compactPage.length,
      snippetCompactLen: normalizeForMatch(snippet || "").compact.length,
    };
  }

  const startCharIdx = charIndexMap[range.startK];
  const endCharIdx = charIndexMap[range.endK];
  const pdfRects = buildTightLineRects(chars, startCharIdx, endCharIdx);
  if (!pdfRects.length) {
    return { ok: false, reason: "empty_rects", pageIdx, method: range.method };
  }

  const cloneWin = reader?._iframeWindow || rawPdfWin;
  const posObj = { pageIndex: pageIdx, rects: pdfRects };
  const scrollToParagraph = (ifNeeded = false) => {
    try {
      if (typeof rawView.navigateToPosition === "function") {
        rawView.navigateToPosition(
          cloneIntoReaderWindow(posObj, cloneWin),
          cloneIntoReaderWindow({ block: "center", ifNeeded }, cloneWin)
        );
      }
    } catch (navErr) {
      Zotero.logError(navErr);
    }
  };

  const t0 = Date.now();
  scrollToParagraph(false);
  const pageObj = await waitForPageObj(rawView, pageIdx, 2000);
  if (!pageObj) {
    return { ok: false, reason: "no_page_obj", pageIdx, method: range.method, pdfRectCount: pdfRects.length };
  }
  if (Date.now() - t0 > 100) {
    scrollToParagraph(true);
  }

  const paintRes = renderYellowOverlayOnPage(reader, rawView, pageObj, posObj, {
    autoClearMs,
    clearOnFindClose: false,
  });

  return {
    ok: paintRes.painted,
    reason: paintRes.reason,
    pageIdx,
    method: range.method,
    startK: range.startK,
    endK: range.endK,
    pdfRectCount: pdfRects.length,
    viewRectCount: paintRes.viewRectCount || 0,
    scale: paintRes.scale || null,
    cssScaleFactor: paintRes.cssScaleFactor || null,
    sampleViewRect: paintRes.sampleViewRect || null,
  };
}

async function findAnchorMatchAcrossPdf(reader, item, requestedPage, snippet, fallbackQuery, autoClearMs = 0) {
  const { rawPdfDoc } = getReaderViewAndDocs(reader);
  const maxPages = Number(rawPdfDoc?.numPages || 0) || 10000;
  const tried = new Set();
  let lastRes = null;

  const tryPage = async (idx) => {
    if (idx < 0 || idx >= maxPages || tried.has(idx)) return null;
    tried.add(idx);
    const res = await highlightPassageByAnchors(reader, idx, snippet, fallbackQuery, { autoClearMs });
    lastRes = res;
    return res?.ok ? res : null;
  };

  if (requestedPage && requestedPage >= 1) {
    for (const candidateIdx of [requestedPage - 1, requestedPage - 2, requestedPage]) {
      const hit = await tryPage(candidateIdx);
      if (hit) return hit;
    }
  }

  const snippetCompactLen = normalizeForMatch(snippet || "").compact.length;
  const queryCompactLen = normalizeForMatch(fallbackQuery || "").compact.length;
  if (snippetCompactLen >= 10 || queryCompactLen >= 10) {
    let entry = await loadPagesForItem(item, false);
    if (!entry.pages.length) {
      entry = await loadPagesForItem(item, true);
    }
    const candidates = [];
    for (const p of entry.pages) {
      const idx = p.page - 1;
      if (tried.has(idx)) continue;
      const r = findPassageCharRange(p.compact, snippet, fallbackQuery);
      if (!r) continue;
      const rank = r.method === "start_end_anchors" ? 3 : r.method === "start_anchor_span" ? 2 : 1;
      candidates.push({ idx, rank });
    }
    candidates.sort((a, b) => b.rank - a.rank || a.idx - b.idx);
    for (const c of candidates.slice(0, 3)) {
      const hit = await tryPage(c.idx);
      if (hit) return hit;
    }
  }

  return lastRes || { ok: false, reason: "no_anchor_match_any_page", pageIdx: requestedPage ? requestedPage - 1 : -1 };
}

async function paintYellowFindMatch(reader, { autoClearMs = 0, timeoutMs = 1800 } = {}) {
  const { rawView } = getReaderViewAndDocs(reader);
  if (!rawView || !rawView._findController) return { painted: false, total: 0 };

  const fc = rawView._findController;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pendingSize = fc._pendingFindMatches ? fc._pendingFindMatches.size : 0;
    const total = Number(fc._matchesCountTotal || 0);
    const pageIdx = fc.selected ? Number(fc.selected.pageIdx) : -1;
    if (total > 0 && pageIdx >= 0) {
      break;
    }
    if (pendingSize === 0 && Date.now() > deadline - timeoutMs + 350 && total === 0) {
      return { painted: false, total: 0 };
    }
    await sleep(60);
  }

  const total = Number(fc._matchesCountTotal || 0);
  const pageIdx = fc.selected ? Number(fc.selected.pageIdx) : -1;
  const matchIdx = fc.selected && fc.selected.matchIdx >= 0 ? Number(fc.selected.matchIdx) : 0;
  if (total <= 0 || pageIdx < 0) {
    return { painted: false, total };
  }

  let positions = null;
  try {
    positions = await fc.getMatchPositionsAsync(pageIdx);
  } catch (_) {
    positions = null;
  }
  const targetPos = positions && (positions[matchIdx] || positions[0]);
  if (!targetPos) {
    return { painted: false, total };
  }

  const pageObj = await waitForPageObj(rawView, pageIdx, 1200);
  if (!pageObj) {
    return { painted: false, total };
  }

  try {
    if (typeof rawView._render === "function") {
      rawView._render(cloneIntoReaderWindow([pageIdx], reader._iframeWindow));
    }
  } catch (_) {
    // Ignore optional native re-render failure
  }

  const paintRes = renderYellowOverlayOnPage(reader, rawView, pageObj, targetPos, {
    autoClearMs,
    clearOnFindClose: true,
  });
  return { painted: paintRes.painted, total };
}

function jsonResp(status, payload) {
  return [status, "application/json", JSON.stringify(payload)];
}

function defineEndpoint(path, methods, handler) {
  Zotero.Server.Endpoints[path] = function () {};
  Zotero.Server.Endpoints[path].prototype = {
    supportedMethods: methods,
    supportedDataTypes: "*",
    init: async function (req) {
      try {
        return await handler(req);
      } catch (err) {
        Zotero.logError(err);
        return jsonResp(500, { ok: false, error: String(err?.message || err) });
      }
    },
  };
}

function registerEndpoints() {
  const healthHandler = async () => {
    const { items } = await getCatalogItems();
    const mappingCount = await countMappings();
    return jsonResp(200, {
      ok: true,
      plugin: "notebooklm-zotero-deeplink",
      version: PLUGIN_VERSION,
      pdfCount: items.length,
      mappingCount,
      pdfHelperReady: true,
      highlighterPluginReady: true,
    });
  };

  defineEndpoint(`${PREFIX}/ping`, ["GET"], healthHandler);
  defineEndpoint(`${PREFIX}/health`, ["GET"], healthHandler);
  defineEndpoint(`${PREFIX}/debug`, ["GET"], async () => {
    return jsonResp(200, {
      ok: true,
      version: PLUGIN_VERSION,
      lastResolveSources: _lastResolveSourcesInfo,
      lastResolvePage: _lastResolvePageInfo,
      lastOpen: _lastDebugInfo,
    });
  });

  defineEndpoint(`${PREFIX}/items`, ["GET"], async ({ searchParams }) => {
    const q = (searchParams.get("q") || "").trim().toLowerCase();
    const limit = Math.min(500, Math.max(1, parseInt(searchParams.get("limit") || "100", 10) || 100));
    const { items } = await getCatalogItems();
    if (!q) {
      return jsonResp(200, {
        items: items.slice(0, limit).map(publicItemView),
        total: items.length,
      });
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    const filtered = [];
    for (const it of items) {
      const hay = `${it.title} ${it.filename} ${it.authors.join(" ")} ${it.year} ${it.doi} ${it.attachmentKey}`.toLowerCase();
      if (tokens.every((t) => hay.includes(t))) {
        filtered.push(publicItemView(it));
      }
    }
    return jsonResp(200, { items: filtered.slice(0, limit), total: filtered.length });
  });

  defineEndpoint(`${PREFIX}/mappings`, ["GET", "POST", "DELETE"], async ({ method, searchParams, data }) => {
    if (method === "GET") {
      const notebookId = searchParams.get("notebookId") || null;
      return jsonResp(200, { mappings: await listMappings(notebookId) });
    }

    if (method === "DELETE") {
      const sourceTitle = data?.sourceTitle || searchParams.get("sourceTitle") || "";
      const notebookId = data?.notebookId || searchParams.get("notebookId") || "*";
      return jsonResp(200, { deleted: await deleteMapping(sourceTitle, notebookId) });
    }

    // POST upsert
    const attKey = String(data?.attachmentKey || "").trim();
    const { byKey } = await getCatalogItems();
    const zitem = byKey.get(attKey) || null;
    try {
      const saved = await upsertMapping({
        sourceTitle: data?.sourceTitle,
        attachmentKey: attKey,
        parentItemKey: data?.parentItemKey || (zitem ? zitem.parentItemKey : attKey),
        libraryType: data?.libraryType || (zitem ? zitem.libraryType : "user"),
        groupId: data?.groupId !== undefined ? data.groupId : zitem ? zitem.groupId : null,
        notebookId: data?.notebookId || "*",
        matchType: data?.matchType || "manual",
        confidence: data?.confidence ?? 1.0,
      });
      return jsonResp(200, { mapping: saved, item: publicItemView(zitem) });
    } catch (err) {
      return jsonResp(400, { error: String(err?.message || err) });
    }
  });

  defineEndpoint(`${PREFIX}/mappings/delete`, ["POST"], async ({ data }) => {
    return jsonResp(200, {
      deleted: await deleteMapping(data?.sourceTitle || "", data?.notebookId || "*"),
    });
  });

  defineEndpoint(`${PREFIX}/mappings/export`, ["GET"], async () => {
    return jsonResp(200, {
      version: 1,
      exportedAt: nowIso(),
      mappings: await listMappings(),
    });
  });

  defineEndpoint(`${PREFIX}/mappings/import`, ["POST"], async ({ data }) => {
    const entries = data?.mappings;
    if (!Array.isArray(entries)) {
      return jsonResp(400, { error: "mappings must be an array" });
    }
    let imported = 0;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      try {
        await upsertMapping({
          sourceTitle: entry.sourceTitle,
          attachmentKey: entry.attachmentKey,
          parentItemKey: entry.parentItemKey,
          libraryType: entry.libraryType || "user",
          groupId: entry.groupId ?? null,
          notebookId: entry.notebookId || "*",
          matchType: entry.matchType || "manual",
          confidence: entry.confidence ?? 1.0,
        });
        imported++;
      } catch (_) {
        // Skip invalid entry
      }
    }
    return jsonResp(200, { imported });
  });

  defineEndpoint(`${PREFIX}/resolve-sources`, ["POST"], async ({ data }) => {
    const notebookId = String(data?.notebookId || "*");
    const sources = Array.isArray(data?.sources) ? data.sources.slice(0, 200) : [];
    const { items, byKey } = await getCatalogItems();
    const results = {};

    for (const raw of sources) {
      const srcClean = String(raw || "").trim();
      if (!srcClean) continue;

      const saved = await findMapping(srcClean, notebookId);
      if (saved) {
        const zitem = byKey.get(saved.attachmentKey) || null;
        results[srcClean] = {
          status: "mapped",
          mapping: saved,
          item: publicItemView(zitem),
          candidates: [],
        };
        continue;
      }

      const candidates = scoreSourceCandidates(srcClean, items, 5);
      if (candidates.length && candidates[0].score >= 0.9) {
        const best = candidates[0];
        const bestItem = best.item;
        const savedAuto = await upsertMapping({
          sourceTitle: srcClean,
          attachmentKey: bestItem.attachmentKey,
          parentItemKey: bestItem.parentItemKey,
          libraryType: bestItem.libraryType,
          groupId: bestItem.groupId,
          notebookId: "*",
          matchType: "auto",
          confidence: best.score,
        });
        results[srcClean] = {
          status: "auto",
          mapping: savedAuto,
          item: bestItem,
          candidates,
        };
      } else {
        results[srcClean] = {
          status: "unmapped",
          mapping: null,
          item: null,
          candidates,
        };
      }
    }

    _lastResolveSourcesInfo = {
      ts: nowIso(),
      notebookId,
      sourceCount: sources.length,
      matchedCount: Object.values(results).filter((r) => Boolean(r?.mapping?.attachmentKey)).length,
    };

    return jsonResp(200, { results });
  });

  defineEndpoint(`${PREFIX}/resolve-page`, ["POST"], async ({ data }) => {
    const attKey = String(data?.attachmentKey || "").trim();
    const snippet = String(data?.snippet || "");
    const recordResolveDebug = (res) => {
      _lastResolvePageInfo = {
        ts: nowIso(),
        attachmentKey: attKey,
        snippetLen: snippet.length,
        snippetPreview: snippet.slice(0, 140),
        result: res,
      };
      return res;
    };
    if (!KEY_RE.test(attKey)) {
      return jsonResp(200, recordResolveDebug({ page: null, confidence: 0, method: "invalid_key", totalPages: 0, highlightQuery: "" }));
    }
    const item = await getAttachmentItem(attKey, data?.libraryType, data?.groupId);
    if (!item || !item.isFileAttachment()) {
      return jsonResp(200, recordResolveDebug({ page: null, confidence: 0, method: "not_found", totalPages: 0, highlightQuery: "" }));
    }

    let entry = await loadPagesForItem(item, false);
    if (!entry.pages.length) {
      return jsonResp(200, recordResolveDebug({ page: null, confidence: 0, method: "no_pdf_text", totalPages: 0, highlightQuery: "" }));
    }

    let res = matchSnippetToPage(snippet, entry.pages);
    if (!res.page && !entry.full && entry.pages.length >= 95) {
      // Retry full document extraction via PDFWorker when .zotero-ft-cache may be truncated
      entry = await loadPagesForItem(item, true);
      if (entry.pages.length) {
        res = matchSnippetToPage(snippet, entry.pages);
      }
    }
    return jsonResp(200, recordResolveDebug(res));
  });

  defineEndpoint(`${PREFIX}/open`, ["POST"], async ({ data }) => {
    const uriParts = data?.uri ? parseZoteroUriParts(data.uri) : null;
    const action = uriParts?.action || (data?.selectOnly ? "select" : "open-pdf");
    const targetKey = String(data?.attachmentKey || uriParts?.key || "").trim();
    const page = data?.page != null ? parseInt(data.page, 10) : uriParts?.page ?? null;
    const snippet = String(data?.snippet || "").trim();
    const query = String(data?.query ?? data?.highlightQuery ?? "").trim();
    const fallbackQuery = String(data?.fallbackQuery || "").trim();
    const autoClearMs = parseInt(data?.autoClearMs || 0, 10) || 0;

    const debugInfo = {
      ts: nowIso(),
      action,
      attachmentKey: targetKey,
      requestedPage: page,
      snippetLen: snippet.length,
      snippetPreview: snippet.slice(0, 180),
      query,
      fallbackQuery,
      stage: "entered",
      anchorAttempted: false,
      anchorResult: null,
      findFallbackAttempted: false,
      findResult: null,
      finalMethod: null,
      error: null,
    };
    _lastDebugInfo = debugInfo;

    try {
      if (!KEY_RE.test(targetKey)) {
        debugInfo.stage = "invalid_key";
        return jsonResp(400, { ok: false, error: "Invalid attachmentKey or uri" });
      }

      const libraryType = data?.libraryType || uriParts?.libraryType || "user";
      const groupId = data?.groupId !== undefined ? data.groupId : uriParts?.groupId ?? null;
      const item = await getAttachmentItem(targetKey, libraryType, groupId);
      if (!item) {
        debugInfo.stage = "item_not_found";
        return jsonResp(404, { ok: false, error: "Item not found" });
      }

      const win = Zotero.getMainWindow();

      if (action === "select") {
        debugInfo.stage = "select_done";
        if (win?.ZoteroPane?.selectItem) {
          await win.ZoteroPane.selectItem(item.id);
        }
        if (win?.focus) win.focus();
        return jsonResp(200, { ok: true, method: "zotero_plugin", action: "select", highlighted: false });
      }

      if (!item.isFileAttachment()) {
        debugInfo.stage = "not_file_attachment";
        return jsonResp(400, { ok: false, error: "Item is not a file attachment" });
      }

      const location = page && page >= 1 ? { pageIndex: page - 1 } : null;
      const openInWindow = Zotero.Prefs.get("openReaderInNewWindow");

      debugInfo.stage = "opening_file";
      await Zotero.FileHandlers.open(item, {
        location,
        openInWindow,
        fromLink: true,
      });
      if (win?.focus) win.focus();

      let highlighted = false;
      let activeQuery = query || fallbackQuery;
      let findTotal = null;
      let highlightError = null;
      let highlightMethod = null;

      if (snippet || query || fallbackQuery) {
        debugInfo.stage = "finding_reader";
        const reader = await findActiveReader(item.id, 3000);
        if (reader) {
          try {
            debugInfo.stage = "waiting_pdf_ready";
            debugInfo.readyState = await waitForPdfReady(reader, 4500);
            if (typeof reader.focus === "function") {
              try {
                reader.focus();
              } catch (_) {}
            }
            await sleep(180);

            const isBoilerplate = /(?:audio overview\s*[-–—]|generate an ai podcast|deep dive conversation|notebooklm can still be wrong)/i.test(
              snippet || query
            );

            if (!isBoilerplate && (snippet || query || fallbackQuery)) {
              debugInfo.stage = "anchor_matching";
              debugInfo.anchorAttempted = true;
              const anchorRes = await findAnchorMatchAcrossPdf(
                reader,
                item,
                page,
                snippet,
                query || fallbackQuery,
                autoClearMs
              );
              debugInfo.anchorResult = anchorRes;
              if (anchorRes?.ok) {
                highlighted = true;
                highlightMethod = `anchor:${anchorRes.method}`;
                debugInfo.finalMethod = highlightMethod;
                const prevFind = reader._internalReader?._state?.primaryViewFindState;
                if (prevFind?.active) {
                  pushFindState(reader, {
                    popupOpen: false,
                    active: false,
                    query: "",
                    highlightAll: true,
                    caseSensitive: false,
                    entireWord: false,
                    index: null,
                    result: null,
                  });
                }
              }
            } else if (isBoilerplate) {
              debugInfo.stage = "skipped_ui_boilerplate";
            }

            if (!highlighted && !isBoilerplate && (query || fallbackQuery)) {
              debugInfo.stage = "find_fallback";
              debugInfo.findFallbackAttempted = true;
              activeQuery = query || fallbackQuery;

              const prevFind = reader._internalReader?._state?.primaryViewFindState;
              if (prevFind?.active && prevFind?.query === activeQuery) {
                pushFindState(reader, {
                  popupOpen: false,
                  active: false,
                  query: "",
                  highlightAll: true,
                  caseSensitive: false,
                  entireWord: false,
                  index: null,
                  result: null,
                });
                await sleep(40);
              }

              // Keep Find Bar closed (popupOpen: false) so Zotero never flashes "Phrase not found"
              const makeState = (q) => ({
                popupOpen: false,
                active: true,
                query: q,
                highlightAll: data?.highlightAll !== false,
                caseSensitive: false,
                entireWord: false,
                index: null,
                result: null,
              });

              highlighted = pushFindState(reader, makeState(activeQuery));
              let paintRes = highlighted
                ? await paintYellowFindMatch(reader, { autoClearMs, timeoutMs: 1400 })
                : { painted: false, total: 0 };

              if (highlighted && paintRes.total === 0 && fallbackQuery && fallbackQuery !== activeQuery) {
                activeQuery = fallbackQuery;
                pushFindState(reader, makeState(activeQuery));
                paintRes = await paintYellowFindMatch(reader, { autoClearMs, timeoutMs: 1200 });
              }

              findTotal = paintRes.total;
              highlighted = Boolean(paintRes.painted || (highlighted && findTotal > 0));
              debugInfo.findResult = { activeQuery, painted: paintRes.painted, total: findTotal };
              if (highlighted) {
                highlightMethod = "find_fallback";
                debugInfo.finalMethod = highlightMethod;
              } else {
                // Reset inactive find state immediately on 0 matches so nothing lingers
                pushFindState(reader, {
                  popupOpen: false,
                  active: false,
                  query: "",
                  highlightAll: true,
                  caseSensitive: false,
                  entireWord: false,
                  index: null,
                  result: null,
                });
              }

              if (highlighted && autoClearMs > 0) {
                const qAtSet = activeQuery;
                setTimeout(() => {
                  try {
                    const cur = reader._internalReader?._state?.primaryViewFindState;
                    if (cur && cur.query === qAtSet && cur.active) {
                      pushFindState(reader, {
                        popupOpen: false,
                        active: false,
                        query: "",
                        highlightAll: true,
                        caseSensitive: false,
                        entireWord: false,
                        index: null,
                        result: null,
                      });
                    }
                    clearTempYellowHighlights(reader);
                  } catch (_) {
                    // Ignore if reader closed
                  }
                }, autoClearMs);
              }
            }
          } catch (err) {
            highlightError = String(err?.message || err);
            debugInfo.error = highlightError;
            Zotero.logError(err);
          }
        } else {
          highlightError = "reader_not_found";
          debugInfo.error = highlightError;
        }
      }

      debugInfo.stage = "completed";
      return jsonResp(200, {
        ok: true,
        method: "zotero_plugin",
        attachmentKey: targetKey,
        page,
        highlighted,
        highlightMethod,
        query: activeQuery,
        findTotal,
        highlightError,
      });
    } catch (err) {
      debugInfo.stage = "exception";
      debugInfo.error = String(err?.message || err);
      throw err;
    } finally {
      _lastDebugInfo = debugInfo;
    }
  });
}

function unregisterEndpoints() {
  if (!Zotero?.Server?.Endpoints) return;
  for (const suffix of [
    "/ping",
    "/health",
    "/debug",
    "/items",
    "/mappings",
    "/mappings/delete",
    "/mappings/export",
    "/mappings/import",
    "/resolve-sources",
    "/resolve-page",
    "/open",
  ]) {
    delete Zotero.Server.Endpoints[`${PREFIX}${suffix}`];
  }
}

function install() {}
function uninstall() {}
function onMainWindowLoad() {}
function onMainWindowUnload() {}

async function startup() {
  await ensureDb();
  registerEndpoints();
  if (Zotero.Notifier?.registerObserver && !_notifierID) {
    _notifierID = Zotero.Notifier.registerObserver(
      {
        notify: function () {
          _catalogCache.ts = 0;
        },
      },
      ["item"],
      "notebooklm-deeplink"
    );
  }
}

async function shutdown() {
  unregisterEndpoints();
  if (_notifierID && Zotero.Notifier?.unregisterObserver) {
    Zotero.Notifier.unregisterObserver(_notifierID);
    _notifierID = null;
  }
  _pdfPageCache.clear();
  if (_db) {
    try {
      await _db.closeDatabase(true);
    } catch (_) {
      // Ignore close error
    }
    _db = null;
    _dbInitPromise = null;
  }
}
