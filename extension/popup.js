(function () {
  "use strict";

  const Shared = globalThis.NlmZoteroShared;
  let currentNotebookId = "*";
  let currentBindSource = null;
  let currentOpenMode = "uri";

  function sendMsg(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(resp || { ok: false });
        }
      });
    });
  }

  async function getActiveNotebookTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url) return null;
    if (!/^https:\/\/(notebooklm|notebook)\.google\.com\//.test(tab.url)) return null;
    return tab;
  }

  function sendTabMsg(tabId, msg) {
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, msg, (resp) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(resp);
      });
    });
  }

  async function openZoteroUri(uri) {
    if (!uri) return;
    if (currentOpenMode === "bridge") {
      const res = await sendMsg({ type: "OPEN_ZOTERO_URI", uri });
      if (res?.usedBridge) return;
    }
    chrome.tabs.create({ url: uri, active: false }).then((t) => {
      if (t?.id) setTimeout(() => chrome.tabs.remove(t.id).catch(() => {}), 800);
    }).catch(() => {});
  }

  function makeUriButton(label, uri, cls = "btn btn-secondary") {
    const a = document.createElement("a");
    a.className = cls;
    a.href = uri;
    a.textContent = label;
    a.addEventListener("click", async (e) => {
      if (currentOpenMode === "bridge") {
        e.preventDefault();
        await openZoteroUri(uri);
      }
    });
    return a;
  }

  async function loadStatusAndSettings() {
    const statusLine = document.getElementById("status-line");
    const res = await sendMsg({ type: "GET_STATUS" });

    if (res?.settings) {
      currentOpenMode = res.settings.openMode || "uri";
      document.getElementById("opt-label-mode").value = res.settings.labelMode || "full";
      document.getElementById("opt-open-mode").value = res.settings.openMode || "uri";
      document.getElementById("opt-highlight-citation").checked = res.settings.highlightCitation !== false;
      document.getElementById("opt-autoclear-sec").value = String(res.settings.autoClearHighlightSec ?? 0);
      document.getElementById("opt-auto-expand").checked = Boolean(res.settings.autoExpandCollapsed);
      document.getElementById("opt-bridge-url").value = res.settings.bridgeUrl || "http://127.0.0.1:23120";
      document.getElementById("opt-zotero-url").value = res.settings.zoteroApiUrl || "http://127.0.0.1:23119";
    }

    if (res?.pluginOnline) {
      const h = res.health || {};
      statusLine.textContent = `Zotero Plugin Online · ${h.pdfCount || 0} PDFs · Page & Highlight Ready`;
      statusLine.className = "status-line online";
    } else if (res?.bridgeOnline) {
      const h = res.health || {};
      const hlBadge = h.highlighterPluginReady ? "Highlight Plugin OK" : "Cmd+F fallback";
      statusLine.textContent = `Bridge online · ${h.pdfCount || 0} PDFs · ${h.pdfHelperReady ? "PDFKit" : "No PDFKit"} · ${hlBadge}`;
      statusLine.className = "status-line online";
    } else if (res?.zoteroLocalApiOnline) {
      const h = res.health || {};
      statusLine.textContent = `Zotero Local API · ${h.pdfCount || 0} PDFs (install .xpi for page & highlight)`;
      statusLine.className = "status-line warn";
    } else {
      statusLine.textContent = "Offline · Start Zotero (with .xpi plugin enabled) or Bridge";
      statusLine.className = "status-line offline";
    }
  }

  async function loadNotebookTab() {
    const emptyEl = document.getElementById("notebook-empty");
    const listEl = document.getElementById("notebook-sources");
    listEl.innerHTML = "";

    const tab = await getActiveNotebookTab();
    if (!tab) {
      emptyEl.classList.remove("hidden");
      return;
    }
    emptyEl.classList.add("hidden");

    const state = await sendTabMsg(tab.id, { type: "GET_PAGE_STATE" });
    if (!state?.ok) {
      emptyEl.textContent = "Reload the NotebookLM tab once so the extension content script attaches.";
      emptyEl.classList.remove("hidden");
      return;
    }

    currentNotebookId = state.notebookId || "*";
    const sources = state.sources || [];
    if (!sources.length) {
      const div = document.createElement("div");
      div.className = "empty";
      div.textContent = "No sources or citations detected in this notebook yet.";
      listEl.appendChild(div);
      return;
    }

    for (const src of sources) {
      const res = src.resolution || {};
      const mapping = res.mapping || null;
      const item = res.item || null;
      const card = document.createElement("div");
      card.className = "card";

      const badgeClass =
        res.status === "mapped" ? "pill-mapped" : res.status === "auto" ? "pill-auto" : "pill-unmapped";
      const badgeLabel = res.status === "mapped" ? "Mapped" : res.status === "auto" ? "Auto" : "Unlinked";

      const top = document.createElement("div");
      top.className = "card-top";
      const titleWrap = document.createElement("div");
      const titleEl = document.createElement("div");
      titleEl.className = "card-title";
      titleEl.textContent = src.sourceTitle;
      const subEl = document.createElement("div");
      subEl.className = "card-sub";

      const parts = [];
      if (src.citationNums?.length) parts.push(`Citations: [${src.citationNums.join("], [")}]`);
      if (src.pages?.length) parts.push(`Page: ${src.pages.join(", ")}`);
      if (item) parts.push(`→ ${item.citationLabel || item.title} (${mapping.attachmentKey})`);
      else if (mapping) parts.push(`→ Key: ${mapping.attachmentKey}`);
      subEl.textContent = parts.join(" · ") || "Not matched to a Zotero PDF yet";

      titleWrap.appendChild(titleEl);
      titleWrap.appendChild(subEl);

      const pill = document.createElement("span");
      pill.className = `pill ${badgeClass}`;
      pill.textContent = badgeLabel;
      top.appendChild(titleWrap);
      top.appendChild(pill);
      card.appendChild(top);

      const actions = document.createElement("div");
      actions.className = "card-actions";
      if (mapping?.attachmentKey) {
        const page = src.pages?.[0] || null;
        const pdfUri = Shared.buildZoteroPdfUri({
          attachmentKey: mapping.attachmentKey,
          libraryType: mapping.libraryType || item?.libraryType || "user",
          groupId: mapping.groupId ?? item?.groupId ?? null,
          page,
        });
        const selectUri = Shared.buildZoteroSelectUri({
          itemKey: mapping.parentItemKey || item?.parentItemKey || mapping.attachmentKey,
          libraryType: mapping.libraryType || item?.libraryType || "user",
          groupId: mapping.groupId ?? item?.groupId ?? null,
        });
        if (pdfUri) actions.appendChild(makeUriButton(page ? `Open PDF (p.${page})` : "Open PDF", pdfUri, "btn btn-primary"));
        if (selectUri) actions.appendChild(makeUriButton("Select Item", selectUri));
      }

      const bindBtn = document.createElement("button");
      bindBtn.type = "button";
      bindBtn.className = "btn btn-secondary";
      bindBtn.textContent = mapping ? "Rebind" : "Bind Zotero PDF";
      bindBtn.addEventListener("click", () => openBindDrawer(src.sourceTitle, res.candidates || []));
      actions.appendChild(bindBtn);

      if (mapping) {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn btn-danger";
        delBtn.textContent = "Unlink";
        delBtn.addEventListener("click", async () => {
          await sendMsg({ type: "DELETE_MAPPING", notebookId: mapping.notebookId || "*", sourceTitle: src.sourceTitle });
          await loadNotebookTab();
          await loadMappingsTab();
        });
        actions.appendChild(delBtn);
      }

      card.appendChild(actions);
      listEl.appendChild(card);
    }
  }

  async function openBindDrawer(sourceTitle, candidates) {
    currentBindSource = sourceTitle;
    const drawer = document.getElementById("bind-drawer");
    document.getElementById("bind-source-label").textContent = `Bind: ${sourceTitle}`;
    const input = document.getElementById("bind-search");
    input.value = "";
    drawer.classList.remove("hidden");

    async function renderResults(items) {
      const container = document.getElementById("bind-results");
      container.innerHTML = "";
      if (!items.length) {
        const e = document.createElement("div");
        e.className = "empty";
        e.textContent = "No matching Zotero PDFs found.";
        container.appendChild(e);
        return;
      }
      for (const entry of items) {
        const item = entry.item || entry;
        const card = document.createElement("div");
        card.className = "card";
        const top = document.createElement("div");
        top.className = "card-top";
        const meta = document.createElement("div");
        const t = document.createElement("div");
        t.className = "card-title";
        t.textContent = item.title || item.filename;
        const s = document.createElement("div");
        s.className = "card-sub";
        s.textContent = [item.authors?.[0], item.year, item.filename, item.attachmentKey].filter(Boolean).join(" · ");
        meta.appendChild(t);
        meta.appendChild(s);

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-primary";
        btn.textContent = "Bind";
        btn.addEventListener("click", async () => {
          await sendMsg({
            type: "SAVE_MAPPING",
            notebookId: "*",
            sourceTitle: currentBindSource,
            item,
          });
          drawer.classList.add("hidden");
          await loadNotebookTab();
          await loadMappingsTab();
        });
        top.appendChild(meta);
        top.appendChild(btn);
        card.appendChild(top);
        container.appendChild(card);
      }
    }

    if (candidates.length) {
      await renderResults(candidates);
    } else {
      const res = await sendMsg({ type: "SEARCH_ITEMS", query: sourceTitle, limit: 20 });
      const items = res?.items?.length ? res.items : (await sendMsg({ type: "SEARCH_ITEMS", query: "", limit: 20 }))?.items || [];
      await renderResults(items);
    }

    input.oninput = async () => {
      const res = await sendMsg({ type: "SEARCH_ITEMS", query: input.value.trim(), limit: 25 });
      await renderResults(res?.items || []);
    };
    input.focus();
  }

  async function loadMappingsTab() {
    const query = document.getElementById("db-search").value.trim().toLowerCase();
    const mapList = document.getElementById("mappings-list");
    const libList = document.getElementById("library-list");
    mapList.innerHTML = "";
    libList.innerHTML = "";

    const mapResp = await sendMsg({ type: "LIST_MAPPINGS" });
    const mappings = (mapResp?.mappings || []).filter((m) => {
      if (!query) return true;
      return `${m.sourceTitle} ${m.attachmentKey} ${m.parentItemKey}`.toLowerCase().includes(query);
    });

    if (!mappings.length) {
      const div = document.createElement("div");
      div.className = "empty";
      div.textContent = "No saved mappings yet.";
      mapList.appendChild(div);
    } else {
      for (const m of mappings.slice(0, 50)) {
        const card = document.createElement("div");
        card.className = "card";
        card.innerHTML = `
          <div class="card-top">
            <div>
              <div class="card-title"></div>
              <div class="card-sub"></div>
            </div>
            <span class="pill ${m.matchType === "auto" ? "pill-auto" : "pill-mapped"}"></span>
          </div>
        `;
        card.querySelector(".card-title").textContent = m.sourceTitle;
        card.querySelector(".card-sub").textContent = `PDF Key: ${m.attachmentKey} · Item Key: ${m.parentItemKey || m.attachmentKey} · Scope: ${m.notebookId}`;
        card.querySelector(".pill").textContent = m.matchType;

        const actions = document.createElement("div");
        actions.className = "card-actions";
        const pdfUri = Shared.buildZoteroPdfUri({
          attachmentKey: m.attachmentKey,
          libraryType: m.libraryType,
          groupId: m.groupId,
        });
        const selUri = Shared.buildZoteroSelectUri({
          itemKey: m.parentItemKey || m.attachmentKey,
          libraryType: m.libraryType,
          groupId: m.groupId,
        });
        if (pdfUri) actions.appendChild(makeUriButton("Open PDF", pdfUri, "btn btn-primary"));
        if (selUri) actions.appendChild(makeUriButton("Select Item", selUri));

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn btn-danger";
        delBtn.textContent = "Delete";
        delBtn.addEventListener("click", async () => {
          await sendMsg({ type: "DELETE_MAPPING", notebookId: m.notebookId || "*", sourceTitle: m.sourceTitle });
          await loadMappingsTab();
          await loadNotebookTab();
        });
        actions.appendChild(delBtn);
        card.appendChild(actions);
        mapList.appendChild(card);
      }
    }

    const libResp = await sendMsg({ type: "SEARCH_ITEMS", query, limit: 20 });
    const items = libResp?.items || [];
    if (!items.length) {
      const div = document.createElement("div");
      div.className = "empty";
      div.textContent = "No Zotero PDFs returned (check Bridge / Local API).";
      libList.appendChild(div);
    } else {
      for (const it of items) {
        const card = document.createElement("div");
        card.className = "card";
        const title = document.createElement("div");
        title.className = "card-title";
        title.textContent = it.title || it.filename;
        const sub = document.createElement("div");
        sub.className = "card-sub";
        sub.textContent = [it.authors?.[0], it.year, it.filename, `PDF: ${it.attachmentKey}`, `Item: ${it.parentItemKey}`]
          .filter(Boolean)
          .join(" · ");
        const actions = document.createElement("div");
        actions.className = "card-actions";
        const pdfUri = Shared.buildZoteroPdfUri({
          attachmentKey: it.attachmentKey,
          libraryType: it.libraryType,
          groupId: it.groupId,
        });
        const selUri = Shared.buildZoteroSelectUri({
          itemKey: it.parentItemKey || it.attachmentKey,
          libraryType: it.libraryType,
          groupId: it.groupId,
        });
        if (pdfUri) actions.appendChild(makeUriButton("Open PDF", pdfUri, "btn btn-primary"));
        if (selUri) actions.appendChild(makeUriButton("Select Item", selUri));
        card.appendChild(title);
        card.appendChild(sub);
        card.appendChild(actions);
        libList.appendChild(card);
      }
    }
  }

  document.querySelectorAll(".tab").forEach((tabBtn) => {
    tabBtn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
      tabBtn.classList.add("active");
      document.getElementById(`tab-${tabBtn.dataset.tab}`).classList.add("active");
      if (tabBtn.dataset.tab === "mappings") loadMappingsTab();
    });
  });

  document.getElementById("bind-close").addEventListener("click", () => {
    document.getElementById("bind-drawer").classList.add("hidden");
  });

  document.getElementById("rescan-btn").addEventListener("click", async () => {
    const tab = await getActiveNotebookTab();
    if (tab) await sendTabMsg(tab.id, { type: "RESCAN_NOW" });
    await loadStatusAndSettings();
    await loadNotebookTab();
  });

  let dbTimer = null;
  document.getElementById("db-search").addEventListener("input", () => {
    clearTimeout(dbTimer);
    dbTimer = setTimeout(loadMappingsTab, 180);
  });

  document.getElementById("export-btn").addEventListener("click", async () => {
    const res = await sendMsg({ type: "EXPORT_MAPPINGS" });
    if (!res?.ok) return;
    const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `notebooklm-zotero-mappings-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  document.getElementById("import-input").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const list = Array.isArray(parsed) ? parsed : parsed.mappings || [];
      await sendMsg({ type: "IMPORT_MAPPINGS", mappings: list });
      await loadMappingsTab();
      await loadNotebookTab();
    } catch (_) {
      // Ignore malformed JSON
    }
    e.target.value = "";
  });

  document.getElementById("save-settings-btn").addEventListener("click", async () => {
    const settings = {
      labelMode: document.getElementById("opt-label-mode").value,
      openMode: document.getElementById("opt-open-mode").value,
      highlightCitation: document.getElementById("opt-highlight-citation").checked,
      autoClearHighlightSec: Math.max(0, Math.min(120, parseInt(document.getElementById("opt-autoclear-sec").value || "0", 10) || 0)),
      autoExpandCollapsed: document.getElementById("opt-auto-expand").checked,
      bridgeUrl: document.getElementById("opt-bridge-url").value.trim().replace(/\/+$/, ""),
      zoteroApiUrl: document.getElementById("opt-zotero-url").value.trim().replace(/\/+$/, ""),
    };
    const res = await sendMsg({ type: "UPDATE_SETTINGS", settings });
    if (res?.ok) {
      currentOpenMode = settings.openMode;
      const msg = document.getElementById("settings-msg");
      msg.textContent = "Saved!";
      setTimeout(() => (msg.textContent = ""), 1500);
      await loadStatusAndSettings();
    }
  });

  (async () => {
    await loadStatusAndSettings();
    await loadNotebookTab();
  })();
})();
