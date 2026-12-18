importScripts("shared.js");

const Shared = globalThis.NlmZoteroShared;

const DEFAULT_SETTINGS = {
  bridgeUrl: "http://127.0.0.1:23120",
  zoteroApiUrl: "http://127.0.0.1:23119",
  labelMode: "full", // "full" ("Open in Zotero") | "compact" ("Zotero")
  openMode: "uri", // "uri" (<a href="zotero://...">) | "bridge" (macOS open via bridge)
  highlightCitation: true,
  autoClearHighlightSec: 0,
  autoExpandCollapsed: false,
};

const pageCache = new Map();
let fallbackCatalogCache = { ts: 0, items: [] };

async function getSettings() {
  const res = await chrome.storage.local.get(["settings"]);
  return { ...DEFAULT_SETTINGS, ...(res.settings || {}) };
}

async function fetchJson(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (_) {
      json = null;
    }
    return { ok: resp.ok, status: resp.status, json, text };
  } catch (err) {
    return { ok: false, status: 0, error: String(err), json: null };
  } finally {
    clearTimeout(timer);
  }
}

async function checkPlugin(settings) {
  const r = await fetchJson(
    `${settings.zoteroApiUrl}/notebooklm-deeplink/health`,
    { headers: { "Zotero-Allowed-Request": "1" } },
    1500
  );
  return r.ok && r.json && r.json.ok ? r.json : null;
}

async function checkBridge(settings) {
  const r = await fetchJson(`${settings.bridgeUrl}/api/health`, {}, 1200);
  return r.ok && r.json && r.json.ok ? r.json : null;
}

/**
 * Call Zotero integrated plugin first (http://127.0.0.1:23119/notebooklm-deeplink/...),
 * falling back to standalone bridge (http://127.0.0.1:23120/api/...) if needed.
 */
async function callBackend(settings, pluginRoute, bridgeRoute, options = {}, timeoutMs = 4000) {
  const headers = {
    ...(options.headers || {}),
    "Zotero-Allowed-Request": "1",
  };
  const pRes = await fetchJson(
    `${settings.zoteroApiUrl}/notebooklm-deeplink${pluginRoute}`,
    { ...options, headers },
    timeoutMs
  );
  if (pRes.ok) {
    return { ...pRes, backend: "plugin" };
  }
  const bRes = await fetchJson(
    `${settings.bridgeUrl}/api${bridgeRoute}`,
    options,
    timeoutMs
  );
  if (bRes.ok) {
    return { ...bRes, backend: "bridge" };
  }
  return {
    ok: false,
    status: bRes.status || pRes.status,
    error: pRes.error || bRes.error || "",
    json: null,
    backend: null,
  };
}

async function fetchZoteroLocalApiItems(settings, force = false) {
  if (!force && fallbackCatalogCache.items.length > 0 && Date.now() - fallbackCatalogCache.ts < 30000) {
    return { online: true, items: fallbackCatalogCache.items };
  }
  const base = settings.zoteroApiUrl;
  const headers = { "Zotero-Allowed-Request": "1" };

  // Probe attachments first
  const attachments = [];
  let start = 0;
  const limit = 100;
  while (start < 2000) {
    const res = await fetchJson(
      `${base}/api/users/0/items?itemType=attachment&format=json&limit=${limit}&start=${start}`,
      { headers },
      3000
    );
    if (!res.ok || !Array.isArray(res.json)) {
      return { online: false, items: fallbackCatalogCache.items };
    }
    attachments.push(...res.json);
    if (res.json.length < limit) break;
    start += limit;
  }

  // Fetch non-attachment top items so we can show parent paper titles/authors/years
  const parentsByKey = new Map();
  start = 0;
  while (start < 2000) {
    const res = await fetchJson(
      `${base}/api/users/0/items/top?format=json&limit=${limit}&start=${start}`,
      { headers },
      3000
    );
    if (!res.ok || !Array.isArray(res.json)) break;
    for (const entry of res.json) {
      if (entry && entry.key && entry.data) parentsByKey.set(entry.key, entry.data);
    }
    if (res.json.length < limit) break;
    start += limit;
  }

  const normalized = [];
  for (const att of attachments) {
    const d = att.data || {};
    const fname = d.filename || d.title || "";
    const isPdf = d.contentType === "application/pdf" || /\.pdf$/i.test(fname);
    if (!isPdf) continue;

    const parentKey = d.parentItem || att.key;
    const pdata = parentsByKey.get(parentKey) || {};
    const creators = Array.isArray(pdata.creators)
      ? pdata.creators
          .map((c) => c.lastName || c.name || "")
          .filter(Boolean)
      : [];
    const yearMatch = String(pdata.date || "").match(/\b(19\d{2}|20\d{2})\b/);
    const year = yearMatch ? yearMatch[1] : "";
    const title = pdata.title || d.title || fname.replace(/\.pdf$/i, "") || att.key;
    const lib = att.library || {};

    normalized.push({
      attachmentKey: att.key,
      parentItemKey: parentKey,
      libraryType: lib.type === "group" ? "group" : "user",
      groupId: lib.type === "group" ? lib.id : null,
      title,
      shortTitle: pdata.shortTitle || "",
      filename: fname || `${att.key}.pdf`,
      authors: creators,
      year,
      doi: pdata.DOI || "",
      publicationTitle: pdata.publicationTitle || "",
      citationLabel: creators[0] ? `${creators[0]}${year ? ` (${year})` : ""} — ${title}` : title,
      hasPdfFile: false, // Zotero Local API does not expose local filesystem path for PDFKit search
    });
  }

  fallbackCatalogCache = { ts: Date.now(), items: normalized };
  return { online: true, items: normalized };
}

async function getLocalFallbackMappings() {
  const res = await chrome.storage.local.get(["localMappings"]);
  return Array.isArray(res.localMappings) ? res.localMappings : [];
}

async function saveLocalFallbackMapping(record) {
  const list = await getLocalFallbackMappings();
  const idx = list.findIndex(
    (m) => m.notebookId === record.notebookId && m.sourceTitle === record.sourceTitle
  );
  if (idx >= 0) list[idx] = record;
  else list.unshift(record);
  await chrome.storage.local.set({ localMappings: list });
  return record;
}

async function deleteLocalFallbackMapping(notebookId, sourceTitle) {
  const list = await getLocalFallbackMappings();
  const next = list.filter(
    (m) => !(m.notebookId === notebookId && m.sourceTitle === sourceTitle)
  );
  await chrome.storage.local.set({ localMappings: next });
  return next.length !== list.length;
}

function resolveWithLocalFallback(notebookId, sources, items, savedMappings) {
  const results = {};
  const byKey = new Map(items.map((it) => [it.attachmentKey, it]));

  for (const raw of sources) {
    const src = String(raw || "").trim();
    if (!src) continue;
    const normSrc = Shared.normalizeTitle(src);

    const exact =
      savedMappings.find((m) => m.notebookId === notebookId && m.sourceTitle === src) ||
      savedMappings.find((m) => m.notebookId === "*" && m.sourceTitle === src) ||
      savedMappings.find((m) => m.notebookId === notebookId && Shared.normalizeTitle(m.sourceTitle) === normSrc) ||
      savedMappings.find((m) => m.notebookId === "*" && Shared.normalizeTitle(m.sourceTitle) === normSrc);

    if (exact) {
      results[src] = {
        status: "mapped",
        mapping: exact,
        item: byKey.get(exact.attachmentKey) || null,
        candidates: [],
      };
      continue;
    }

    const candidates = items
      .map((item) => ({ item, score: Shared.scoreSourceMatch(src, item), reason: "local" }))
      .filter((c) => c.score >= 0.32)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);

    if (candidates.length > 0 && candidates[0].score >= 0.90) {
      const best = candidates[0].item;
      results[src] = {
        status: "auto",
        mapping: {
          notebookId: "*",
          sourceTitle: src,
          attachmentKey: best.attachmentKey,
          parentItemKey: best.parentItemKey,
          libraryType: best.libraryType,
          groupId: best.groupId,
          matchType: "auto",
          confidence: candidates[0].score,
        },
        item: best,
        candidates,
      };
    } else {
      results[src] = {
        status: "unmapped",
        mapping: null,
        item: null,
        candidates,
      };
    }
  }
  return results;
}

async function notifyNotebookTabs(type, payload = {}) {
  const tabs = await chrome.tabs.query({
    url: ["https://notebooklm.google.com/*", "https://notebook.google.com/*"],
  });
  for (const tab of tabs) {
    if (tab.id) {
      chrome.tabs.sendMessage(tab.id, { type, ...payload }).catch(() => {});
    }
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    const settings = await getSettings();

    switch (msg?.type) {
      case "GET_STATUS": {
        const pluginHealth = await checkPlugin(settings);
        if (pluginHealth) {
          sendResponse({
            ok: true,
            mode: "plugin",
            pluginOnline: true,
            bridgeOnline: true,
            zoteroLocalApiOnline: false,
            health: pluginHealth,
            settings,
          });
          return;
        }
        const health = await checkBridge(settings);
        if (health) {
          sendResponse({
            ok: true,
            mode: "bridge",
            pluginOnline: false,
            bridgeOnline: true,
            zoteroLocalApiOnline: false,
            health,
            settings,
          });
          return;
        }
        const zapi = await fetchZoteroLocalApiItems(settings);
        const localMappings = await getLocalFallbackMappings();
        sendResponse({
          ok: zapi.online,
          mode: zapi.online ? "zotero_api" : "offline",
          pluginOnline: false,
          bridgeOnline: false,
          zoteroLocalApiOnline: zapi.online,
          health: {
            pdfCount: zapi.items.length,
            mappingCount: localMappings.length,
            pdfHelperReady: false,
          },
          settings,
        });
        return;
      }

      case "RESOLVE_SOURCES": {
        const notebookId = msg.notebookId || "*";
        const sources = Array.isArray(msg.sources) ? msg.sources : [];
        const res = await callBackend(
          settings,
          "/resolve-sources",
          "/resolve-sources",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ notebookId, sources }),
          },
          4000
        );
        if (res.ok && res.json?.results) {
          sendResponse({ ok: true, mode: res.backend, results: res.json.results });
          return;
        }
        const zapi = await fetchZoteroLocalApiItems(settings);
        const localMappings = await getLocalFallbackMappings();
        const results = resolveWithLocalFallback(notebookId, sources, zapi.items, localMappings);
        sendResponse({ ok: zapi.online || localMappings.length > 0, mode: zapi.online ? "zotero_api" : "offline", results });
        return;
      }

      case "RESOLVE_PAGE": {
        const attachmentKey = msg.attachmentKey || "";
        const snippet = String(msg.snippet || "").trim();
        if (!attachmentKey || snippet.length < 12) {
          sendResponse({ ok: false, page: null, method: "skipped" });
          return;
        }
        const cacheKey = `${attachmentKey}::${snippet.slice(0, 160)}`;
        if (pageCache.has(cacheKey)) {
          sendResponse({ ok: true, ...pageCache.get(cacheKey), cached: true });
          return;
        }
        const res = await callBackend(
          settings,
          "/resolve-page",
          "/resolve-page",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ attachmentKey, snippet }),
          },
          15000
        );
        if (res.ok && res.json) {
          pageCache.set(cacheKey, res.json);
          sendResponse({ ok: true, ...res.json });
          return;
        }
        sendResponse({ ok: false, page: null, method: "bridge_offline" });
        return;
      }

      case "SEARCH_ITEMS": {
        const query = String(msg.query || "").trim();
        const limit = Number(msg.limit || 80);
        const qs = `?q=${encodeURIComponent(query)}&limit=${limit}`;
        const res = await callBackend(settings, `/items${qs}`, `/items${qs}`, {}, 3000);
        if (res.ok && res.json) {
          sendResponse({ ok: true, mode: res.backend, ...res.json });
          return;
        }
        const zapi = await fetchZoteroLocalApiItems(settings);
        const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
        const filtered = tokens.length
          ? zapi.items.filter((it) => {
              const hay = `${it.title} ${it.filename} ${(it.authors || []).join(" ")} ${it.year} ${it.doi} ${it.attachmentKey}`.toLowerCase();
              return tokens.every((t) => hay.includes(t));
            })
          : zapi.items;
        sendResponse({
          ok: zapi.online,
          mode: zapi.online ? "zotero_api" : "offline",
          items: filtered.slice(0, limit),
          total: filtered.length,
        });
        return;
      }

      case "LIST_MAPPINGS": {
        const notebookId = msg.notebookId || "";
        const qs = notebookId ? `?notebookId=${encodeURIComponent(notebookId)}` : "";
        const res = await callBackend(settings, `/mappings${qs}`, `/mappings${qs}`, {}, 3000);
        if (res.ok && res.json) {
          sendResponse({ ok: true, mode: res.backend, mappings: res.json.mappings || [] });
          return;
        }
        const localMappings = await getLocalFallbackMappings();
        sendResponse({ ok: true, mode: "local_storage", mappings: localMappings });
        return;
      }

      case "SAVE_MAPPING": {
        const payload = {
          notebookId: msg.notebookId || "*",
          sourceTitle: msg.sourceTitle,
          attachmentKey: msg.item?.attachmentKey || msg.attachmentKey,
          parentItemKey: msg.item?.parentItemKey || msg.parentItemKey,
          libraryType: msg.item?.libraryType || msg.libraryType || "user",
          groupId: msg.item?.groupId ?? msg.groupId ?? null,
          matchType: msg.matchType || "manual",
          confidence: 1.0,
        };
        const res = await callBackend(
          settings,
          "/mappings",
          "/mappings",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
          3000
        );
        await saveLocalFallbackMapping({ ...payload, updatedAt: new Date().toISOString() });
        await notifyNotebookTabs("MAPPINGS_UPDATED");
        sendResponse({
          ok: true,
          mapping: res.ok && res.json ? res.json.mapping : payload,
          item: res.ok && res.json ? res.json.item : msg.item || null,
        });
        return;
      }

      case "DELETE_MAPPING": {
        const payload = {
          notebookId: msg.notebookId || "*",
          sourceTitle: msg.sourceTitle,
        };
        await callBackend(
          settings,
          "/mappings/delete",
          "/mappings",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
          3000
        );
        await deleteLocalFallbackMapping(payload.notebookId, payload.sourceTitle);
        await notifyNotebookTabs("MAPPINGS_UPDATED");
        sendResponse({ ok: true });
        return;
      }

      case "EXPORT_MAPPINGS": {
        const res = await callBackend(settings, "/mappings/export", "/mappings/export", {}, 3000);
        if (res.ok && res.json) {
          sendResponse({ ok: true, data: res.json });
          return;
        }
        const localMappings = await getLocalFallbackMappings();
        sendResponse({
          ok: true,
          data: { version: 1, exportedAt: new Date().toISOString(), mappings: localMappings },
        });
        return;
      }

      case "IMPORT_MAPPINGS": {
        const mappings = Array.isArray(msg.mappings) ? msg.mappings : [];
        const res = await callBackend(
          settings,
          "/mappings/import",
          "/mappings/import",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mappings }),
          },
          4000
        );
        for (const m of mappings) {
          if (m?.sourceTitle && m?.attachmentKey) {
            await saveLocalFallbackMapping(m);
          }
        }
        await notifyNotebookTabs("MAPPINGS_UPDATED");
        sendResponse({ ok: true, imported: res.ok && res.json ? res.json.imported : mappings.length });
        return;
      }

      case "OPEN_ZOTERO_URI": {
        const uri = String(msg.uri || "");
        if (!/^zotero:\/\/(?:open-pdf|select)\//.test(uri)) {
          sendResponse({ ok: false, error: "Invalid URI" });
          return;
        }
        const highlightQuery = settings.highlightCitation ? String(msg.highlightQuery || "").trim() : "";
        const highlightMode = settings.highlightCitation ? (msg.highlightMode || "auto") : "off";
        const autoClearMs = Math.max(0, Number(settings.autoClearHighlightSec || 0) * 1000);

        const res = await callBackend(
          settings,
          "/open",
          "/open-zotero",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-NLM-Zotero-Client": "1",
            },
            body: JSON.stringify({
              uri,
              attachmentKey: msg.attachmentKey || undefined,
              libraryType: msg.libraryType || undefined,
              groupId: msg.groupId ?? undefined,
              page: msg.page ?? undefined,
              snippet: String(msg.snippet || "").slice(0, 2000),
              query: highlightQuery,
              highlightQuery,
              fallbackQuery: String(msg.fallbackQuery || "").trim(),
              highlightMode,
              autoClearMs,
            }),
          },
          12000
        );
        sendResponse({
          ok: res.ok,
          usedBridge: res.ok,
          status: res.status || 0,
          error: res.json?.error || res.error || "",
          uri,
          highlighted: Boolean(res.json?.highlighted),
          method: res.json?.method || "uri_only",
        });
        return;
      }

      case "UPDATE_SETTINGS": {
        const next = { ...settings, ...(msg.settings || {}) };
        await chrome.storage.local.set({ settings: next });
        await notifyNotebookTabs("SETTINGS_UPDATED", { settings: next });
        sendResponse({ ok: true, settings: next });
        return;
      }

      default:
        sendResponse({ ok: false, error: "Unknown message type" });
    }
  })();
  return true;
});
