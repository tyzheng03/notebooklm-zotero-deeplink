(function () {
  "use strict";

  const Shared = globalThis.NlmZoteroShared;
  const CITATION_SELECTOR = "button.citation-marker, button.xap-inline-dialog.citation-marker, button[data-citation]";
  const CONTAINER_SELECTOR = ".to-user-container";
  const ICON_LIGATURES = new Set([
    "more_horiz",
    "more_vert",
    "picture_as_pdf",
    "description",
    "article",
    "link",
    "language",
    "video_youtube",
    "audio_file",
    "note",
    "check_box",
    "check_box_outline_blank",
    "close",
    "open_in_new",
  ]);

  let currentSettings = {
    labelMode: "full",
    openMode: "uri",
    highlightCitation: true,
    autoClearHighlightSec: 0,
    autoExpandCollapsed: false,
  };

  // State caches
  const sourceResolutionCache = new Map(); // sourceTitle -> resolution record from bridge/fallback
  const citationMetaByButton = new WeakMap(); // button -> { citationNum, sourceTitle, snippet, page, highlightQuery, probed }
  const linkByButton = new WeakMap(); // button -> <a class="nlm-zotero-link">
  const clickedEllipses = new WeakSet();

  let activePopover = null;
  let scanTimer = null;
  let scanning = false;
  let activeInteraction = null; // { button, ts }

  function getNotebookId() {
    const m = location.pathname.match(/\/notebook\/([^/?#]+)/);
    return m ? m[1] : "default";
  }

  function sendMsg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(resp || { ok: false });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: String(err) });
      }
    });
  }

  function isEllipsisButton(btn) {
    const t = (btn.textContent || "").trim();
    return t === "more_horiz" || t === "..." || t === "…";
  }

  function getCitationNumber(btn) {
    const span = btn.querySelector("span");
    const raw = (span ? span.textContent : btn.textContent || "").trim();
    return /^\d+$/.test(raw) ? raw : null;
  }

  function collectContainerLabelMap(container) {
    const map = {};
    container.querySelectorAll("span[aria-label], [aria-label]").forEach((el) => {
      if (el.hasAttribute("data-nlm-zotero-link")) return;
      const label = (el.getAttribute("aria-label") || "").trim();
      const m = label.match(/^(\d+)\s*[:：]\s*(.+)$/);
      if (m) {
        map[m[1]] = m[2].trim();
      }
    });
    return map;
  }

  function extractDescribedByText(btn) {
    const ids = (btn.getAttribute("aria-describedby") || "").trim().split(/\s+/).filter(Boolean);
    const parts = [];
    for (const id of ids) {
      const node = document.getElementById(id);
      if (node && node.textContent) parts.push(node.textContent.trim());
    }
    return parts.join(" ").trim();
  }

  function resolveCitationSourceTitle(btn, citationNum, localLabelMap) {
    // 1. Direct aria-label on button or nested span
    const candidates = [
      btn.getAttribute("aria-label"),
      btn.querySelector("[aria-label]")?.getAttribute("aria-label"),
    ];
    for (const raw of candidates) {
      if (!raw) continue;
      const clean = raw.trim();
      const prefixed = clean.match(/^(\d+)\s*[:：]\s*(.+)$/);
      if (prefixed) return prefixed[2].trim();
      if (!/^(?:citation\s*)?\d+$/i.test(clean) && !/^source\s*\d*$/i.test(clean)) {
        return clean;
      }
    }

    // 2. Per-response aria-label map (NotebookLM primary DOM contract)
    if (localLabelMap && localLabelMap[citationNum]) {
      return localLabelMap[citationNum];
    }

    // 3. Global document aria-label fallback
    const globalLabelMap = collectContainerLabelMap(document);
    if (globalLabelMap[citationNum]) {
      return globalLabelMap[citationNum];
    }

    // 4. aria-describedby fallback
    const desc = extractDescribedByText(btn);
    const descMatch = desc.match(/^(\d+)\s*[:：]\s*(.+)$/);
    if (descMatch) return descMatch[2].trim();

    return null;
  }

  function collectSidebarSources() {
    const titles = [];
    const seen = new Set();
    document.querySelectorAll(".single-source-container").forEach((row) => {
      const titleNode =
        row.querySelector('[class*="source-title"], [class*="title"], span:not(.mat-icon)') || row;
      let text = (titleNode.textContent || "").trim();
      if (!text || ICON_LIGATURES.has(text)) {
        // Collect non-icon child text
        const parts = [];
        row.querySelectorAll("span, div, p").forEach((el) => {
          if (el.children.length === 0) {
            const t = (el.textContent || "").trim();
            if (t && !ICON_LIGATURES.has(t)) parts.push(t);
          }
        });
        text = parts[0] || "";
      }
      if (text && !seen.has(text)) {
        seen.add(text);
        titles.push(text);
      }
    });
    return titles;
  }

  function isUiBoilerplate(text) {
    if (!text) return true;
    const t = text.trim();
    if (!t) return true;
    return /^(?:audio overview|video overview|studio|study guide|briefing doc|mind map|timeline|faq)\b/i.test(t) ||
      /(?:generate an ai podcast|deep dive conversation|notebooklm can still be wrong|based on your sources|create your own|customize|audio overview\s*[-–—])/i.test(t);
  }

  function isJustSourceLabel(text, sourceTitle) {
    if (!text) return true;
    const stripped = text.replace(/^(?:citation\s*)?\d+\s*[:：]\s*/i, "").trim();
    if (!stripped) return true;
    if (sourceTitle && Shared.normalizeTitle(stripped) === Shared.normalizeTitle(sourceTitle)) {
      return true;
    }
    return false;
  }

  function extractSnippetFromPane(pane, sourceTitle) {
    if (!pane || pane.closest(".nlm-zotero-popover")) return null;
    if (pane.closest("header, nav, .studio-panel, [class*='studio'], [class*='audio-overview']")) return null;
    const rect = pane.getBoundingClientRect?.();
    if (rect && (rect.width < 20 || rect.height < 16)) return null;
    const cs = getComputedStyle(pane);
    if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return null;

    const rawText = (pane.innerText || pane.textContent || "").trim();
    if (!rawText || rawText.length < 15 || isUiBoilerplate(rawText)) return null;

    const lines = rawText
      .split(/\n+/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !ICON_LIGATURES.has(l));
    const filtered = lines.filter((l) => {
      if (isJustSourceLabel(l, sourceTitle)) return false;
      if (isUiBoilerplate(l)) return false;
      if (/^(open|close|copy|source|sources|citation|查看来源|打开|play|pause|share)$/i.test(l)) return false;
      return true;
    });
    if (!filtered.length) return null;
    const body = filtered.join(" ").trim();
    if (body.length < 15 || isJustSourceLabel(body, sourceTitle) || isUiBoilerplate(body)) {
      return null;
    }
    return body;
  }

  function extractSnippetFromOverlay(sourceTitle, { btn = null, excludeTexts = null } = {}) {
    if (btn) {
      const ids = (btn.getAttribute("aria-describedby") || "").trim().split(/\s+/).filter(Boolean);
      for (const id of ids) {
        const el = document.getElementById(id);
        if (!el) continue;
        const body = extractSnippetFromPane(el, sourceTitle);
        if (body && (!excludeTexts || !excludeTexts.has(body))) return body;
      }
    }

    const panes = Array.from(
      document.querySelectorAll('.cdk-overlay-container .cdk-overlay-pane, .cdk-overlay-container [role="tooltip"]')
    );
    const btnRect = btn?.getBoundingClientRect?.() || null;

    for (let i = panes.length - 1; i >= 0; i--) {
      const pane = panes[i];
      const body = extractSnippetFromPane(pane, sourceTitle);
      if (!body) continue;
      if (excludeTexts && excludeTexts.has(body)) continue;
      if (btnRect && pane.getBoundingClientRect) {
        const pr = pane.getBoundingClientRect();
        const dy = Math.max(0, pr.top - btnRect.bottom, btnRect.top - pr.bottom);
        const dx = Math.max(0, pr.left - btnRect.right, btnRect.left - pr.right);
        if (Math.hypot(dx, dy) > 650) continue;
      }
      return body;
    }
    return null;
  }

  function extractSnippetFromSourceViewer() {
    const nodes = Array.from(document.querySelectorAll(".paragraph .highlighted, .highlighted"));
    if (!nodes.length) return null;
    const text = nodes
      .map((n) => (n.textContent || "").trim())
      .filter(Boolean)
      .join(" ")
      .trim();
    return text.length >= 15 ? text : null;
  }

  function getButtonState(btn) {
    let state = citationMetaByButton.get(btn);
    if (!state) {
      state = { citationNum: null, sourceTitle: null, snippet: null, page: null, highlightQuery: "", probed: false };
      citationMetaByButton.set(btn, state);
    }
    return state;
  }

  function renderLinkElement(link, btnState) {
    const { sourceTitle, page } = btnState;
    const resolved = sourceTitle ? sourceResolutionCache.get(sourceTitle) : null;
    const mapping = resolved?.mapping || null;
    const item = resolved?.item || null;

    const compact = currentSettings.labelMode === "compact";
    const baseLabel = compact ? "Zotero" : "Open in Zotero";

    if (mapping && mapping.attachmentKey) {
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

      link.href = pdfUri || "#";
      link.dataset.status = resolved?.status === "auto" ? "auto" : "mapped";
      link.dataset.hasPage = page ? "1" : "0";
      link.dataset.attachmentKey = mapping.attachmentKey;
      link.dataset.selectUri = selectUri || "";

      const pageSuffix = page ? ` · p.${page}` : "";
      link.innerHTML = `<span class="nlm-zotero-dot"></span><span>${baseLabel}${pageSuffix}</span>`;

      const paperDesc = item?.citationLabel || item?.title || sourceTitle;
      const pageDesc = page ? ` (Page ${page})` : "";
      const hlDesc = btnState.highlightQuery ? `\nHighlight query: "${btnState.highlightQuery}"` : "";
      link.title = `${paperDesc}${pageDesc}${hlDesc}\nClick: Open PDF in Zotero${currentSettings.highlightCitation ? " (with yellow highlight)" : ""}\nAlt+Click: Locate entry in Zotero`;
    } else {
      link.href = "#zotero-link";
      link.dataset.status = "unmapped";
      link.dataset.hasPage = "0";
      delete link.dataset.attachmentKey;
      delete link.dataset.selectUri;

      const unmappedLabel = compact ? "Link Zotero" : "Link to Zotero";
      link.innerHTML = `<span class="nlm-zotero-dot"></span><span>${unmappedLabel}</span>`;
      link.title = sourceTitle
        ? `Source "${sourceTitle}" is not linked to Zotero yet. Click to bind.`
        : "Source could not be detected yet. Click to bind manually.";
    }
  }

  async function resolvePageForButton(btn, snippet) {
    const state = getButtonState(btn);
    if (!snippet || snippet.length < 12 || isUiBoilerplate(snippet)) return null;
    state.snippet = snippet;

    const explicit = Shared.extractExplicitPage(snippet);
    if (explicit) {
      state.page = explicit;
      if (!state.highlightQuery) {
        state.highlightQuery = Shared.extractFallbackHighlightQuery(snippet);
      }
      const link = linkByButton.get(btn);
      if (link) renderLinkElement(link, state);
      return explicit;
    }

    const resolved = state.sourceTitle ? sourceResolutionCache.get(state.sourceTitle) : null;
    const attKey = resolved?.mapping?.attachmentKey;
    if (!attKey) {
      state.highlightQuery = Shared.extractFallbackHighlightQuery(snippet);
      return null;
    }

    const res = await sendMsg({
      type: "RESOLVE_PAGE",
      attachmentKey: attKey,
      snippet,
    });
    if (res?.ok && res.page) {
      state.page = res.page;
      state.highlightQuery = res.highlightQuery || Shared.extractFallbackHighlightQuery(snippet);
      state.fallbackQuery = res.fallbackQuery || "";
      const link = linkByButton.get(btn);
      if (link) renderLinkElement(link, state);
      return res.page;
    }
    state.highlightQuery = res?.highlightQuery || "";
    state.fallbackQuery = "";
    return null;
  }

  async function probeSnippetViaHover(btn) {
    const state = getButtonState(btn);
    if ((state.page && state.highlightQuery) || state.probed) return state.page;
    state.probed = true;

    // 1. Check aria-describedby only if it contains actual passage text (not just "1: Filename.pdf" or UI chrome)
    const desc = extractDescribedByText(btn);
    if (desc.length >= 18 && !isJustSourceLabel(desc, state.sourceTitle) && !isUiBoilerplate(desc)) {
      const p = await resolvePageForButton(btn, desc);
      if (p) return p;
    }

    // 2. Dispatch hover events with real button coordinates and capture newly-opened citation overlay
    try {
      const existingTexts = new Set();
      document
        .querySelectorAll('.cdk-overlay-container .cdk-overlay-pane, .cdk-overlay-container [role="tooltip"]')
        .forEach((pane) => {
          const b = extractSnippetFromPane(pane, state.sourceTitle);
          if (b) existingTexts.add(b);
        });

      const br = btn.getBoundingClientRect();
      const evtCoords = {
        bubbles: true,
        cancelable: true,
        clientX: br.left + br.width / 2,
        clientY: br.top + br.height / 2,
      };
      activeInteraction = { button: btn, ts: Date.now() };
      btn.dispatchEvent(new PointerEvent("pointerover", evtCoords));
      btn.dispatchEvent(new MouseEvent("mouseover", evtCoords));
      btn.dispatchEvent(new PointerEvent("pointerenter", { ...evtCoords, bubbles: false }));
      btn.dispatchEvent(new MouseEvent("mouseenter", { ...evtCoords, bubbles: false }));

      let snippet = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise((r) => setTimeout(r, 60));
        snippet =
          extractSnippetFromOverlay(state.sourceTitle, { btn, excludeTexts: existingTexts }) ||
          extractSnippetFromOverlay(state.sourceTitle, { btn });
        if (snippet) break;
      }

      btn.dispatchEvent(new MouseEvent("mouseleave", { ...evtCoords, bubbles: false }));
      btn.dispatchEvent(new PointerEvent("pointerleave", { ...evtCoords, bubbles: false }));
      btn.dispatchEvent(new MouseEvent("mouseout", evtCoords));
      btn.dispatchEvent(new PointerEvent("pointerout", evtCoords));
      if (snippet) {
        return await resolvePageForButton(btn, snippet);
      }
      setTimeout(() => {
        if (!state.snippet) state.probed = false;
      }, 1500);
    } catch (_) {
      // Ignore synthetic event errors
    }
    return null;
  }

  function closePopover() {
    if (activePopover) {
      activePopover.remove();
      activePopover = null;
    }
  }

  async function openBinderPopover(anchorEl, sourceTitle, initialCandidates) {
    closePopover();
    const notebookId = getNotebookId();

    const pop = document.createElement("div");
    pop.className = "nlm-zotero-popover";
    pop.innerHTML = `
      <div class="nlm-zotero-popover-header">
        <div class="nlm-zotero-popover-title">Bind Zotero PDF: <span class="nlm-src-name"></span></div>
        <button class="nlm-zotero-popover-close" type="button" aria-label="Close">×</button>
      </div>
      <input class="nlm-zotero-popover-search" type="text" placeholder="Search Zotero title, author, filename, DOI..." />
      <div class="nlm-zotero-popover-list"></div>
    `;
    pop.querySelector(".nlm-src-name").textContent = sourceTitle || "(Unnamed Source)";
    document.body.appendChild(pop);
    activePopover = pop;

    // Position near anchor while staying inside viewport
    const rect = anchorEl.getBoundingClientRect();
    const top = Math.min(window.innerHeight - 320, Math.max(12, rect.bottom + 6));
    const left = Math.min(window.innerWidth - 376, Math.max(12, rect.left));
    pop.style.top = `${top}px`;
    pop.style.left = `${left}px`;

    const listEl = pop.querySelector(".nlm-zotero-popover-list");
    const searchInput = pop.querySelector(".nlm-zotero-popover-search");
    pop.querySelector(".nlm-zotero-popover-close").addEventListener("click", closePopover);

    function renderItems(items, emptyMsg) {
      listEl.innerHTML = "";
      if (!items || !items.length) {
        const empty = document.createElement("div");
        empty.className = "nlm-zotero-popover-empty";
        empty.textContent = emptyMsg || "No matching Zotero PDFs found. Check local bridge or Zotero Local API.";
        listEl.appendChild(empty);
        return;
      }
      for (const entry of items) {
        const item = entry.item || entry;
        const row = document.createElement("div");
        row.className = "nlm-zotero-popover-item";
        row.innerHTML = `
          <div class="nlm-zotero-popover-item-meta">
            <div class="nlm-zotero-popover-item-title"></div>
            <div class="nlm-zotero-popover-item-sub"></div>
          </div>
          <button class="nlm-zotero-popover-bind" type="button">Bind</button>
        `;
        row.querySelector(".nlm-zotero-popover-item-title").textContent = item.title || item.filename;
        const subParts = [item.authors?.[0], item.year, item.filename, item.attachmentKey].filter(Boolean);
        row.querySelector(".nlm-zotero-popover-item-sub").textContent = subParts.join(" · ");
        row.querySelector(".nlm-zotero-popover-bind").addEventListener("click", async () => {
          const effectiveTitle = sourceTitle || item.title;
          const resp = await sendMsg({
            type: "SAVE_MAPPING",
            notebookId: "*",
            sourceTitle: effectiveTitle,
            item,
          });
          if (resp?.ok) {
            sourceResolutionCache.set(effectiveTitle, {
              status: "mapped",
              mapping: resp.mapping,
              item: resp.item || item,
              candidates: [],
            });
            closePopover();
            await scanAndInject();
          }
        });
        listEl.appendChild(row);
      }
    }

    if (initialCandidates && initialCandidates.length) {
      renderItems(initialCandidates);
    } else {
      const res = await sendMsg({ type: "SEARCH_ITEMS", query: sourceTitle || "", limit: 25 });
      if (res?.items?.length) {
        renderItems(res.items);
      } else {
        const fallback = await sendMsg({ type: "SEARCH_ITEMS", query: "", limit: 25 });
        renderItems(fallback?.items || [], res?.ok === false ? "Zotero Bridge / Local API is offline." : "No PDFs found.");
      }
    }

    let searchDebounce = null;
    searchInput.addEventListener("input", () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(async () => {
        const res = await sendMsg({ type: "SEARCH_ITEMS", query: searchInput.value.trim(), limit: 30 });
        renderItems(res?.items || []);
      }, 180);
    });
    searchInput.focus();
  }

  function createOrUpdateLink(btn, citationNum, sourceTitle) {
    const state = getButtonState(btn);
    state.citationNum = citationNum;
    state.sourceTitle = sourceTitle;

    // Check explicit page in button label / describedby if not already set
    if (!state.page) {
      const labelPage =
        Shared.extractExplicitPage(btn.getAttribute("aria-label") || "") ||
        Shared.extractExplicitPage(extractDescribedByText(btn));
      if (labelPage) state.page = labelPage;
    }

    let link = linkByButton.get(btn);
    if (!link || !link.isConnected) {
      const next = btn.nextElementSibling;
      if (next && next.matches('a.nlm-zotero-link[data-nlm-zotero-link="1"]')) {
        link = next;
      } else {
        link = document.createElement("a");
        link.className = "nlm-zotero-link";
        link.dataset.nlmZoteroLink = "1";
        link.rel = "noopener noreferrer";
        btn.insertAdjacentElement("afterend", link);

        link.addEventListener("mouseenter", () => {
          const st = getButtonState(btn);
          if ((!st.page || !st.highlightQuery) && st.sourceTitle && sourceResolutionCache.get(st.sourceTitle)?.mapping) {
            probeSnippetViaHover(btn);
          }
        });

        link.addEventListener("click", async (e) => {
          e.stopPropagation();
          const st = getButtonState(btn);
          const resolved = st.sourceTitle ? sourceResolutionCache.get(st.sourceTitle) : null;

          if (!resolved?.mapping?.attachmentKey) {
            e.preventDefault();
            await openBinderPopover(link, st.sourceTitle, resolved?.candidates || []);
            return;
          }

          if (e.altKey && link.dataset.selectUri) {
            e.preventDefault();
            if (currentSettings.openMode === "bridge") {
              await sendMsg({ type: "OPEN_ZOTERO_URI", uri: link.dataset.selectUri });
            } else {
              window.location.href = link.dataset.selectUri;
            }
            return;
          }

          if (currentSettings.openMode === "bridge" || currentSettings.highlightCitation) {
            e.preventDefault();
            if (!st.page || !st.highlightQuery) {
              await probeSnippetViaHover(btn);
            }
            const uri = Shared.buildZoteroPdfUri({
              attachmentKey: resolved.mapping.attachmentKey,
              libraryType: resolved.mapping.libraryType || resolved.item?.libraryType || "user",
              groupId: resolved.mapping.groupId ?? resolved.item?.groupId ?? null,
              page: st.page,
            });
            const highlightQuery =
              st.page && st.highlightQuery
                ? st.highlightQuery
                : st.highlightQuery || "";
            if (uri) {
              const res = await sendMsg({
                type: "OPEN_ZOTERO_URI",
                uri,
                attachmentKey: resolved.mapping.attachmentKey,
                libraryType: resolved.mapping.libraryType || resolved.item?.libraryType || "user",
                groupId: resolved.mapping.groupId ?? resolved.item?.groupId ?? null,
                page: st.page,
                snippet: st.snippet || "",
                highlightQuery,
                fallbackQuery: st.fallbackQuery || "",
              });
              console.debug("[NLM-Zotero] open:", {
                source: st.sourceTitle,
                page: st.page,
                snippetLen: (st.snippet || "").length,
                highlightQuery,
                res,
              });
              if (!res?.usedBridge) {
                console.warn("[NLM-Zotero] fell back to URI navigation; plugin/bridge /open not used:", res);
                if (res?.error && /Extension context invalidated/i.test(res.error)) {
                  const prevHtml = link.innerHTML;
                  link.innerHTML = `<span class="nlm-zotero-dot"></span><span>Refresh tab to enable highlight</span>`;
                  link.title = "Extension was just updated. Please reload this NotebookLM tab to enable paragraph jump and yellow highlight.";
                  setTimeout(() => {
                    if (link.isConnected) link.innerHTML = prevHtml;
                  }, 3500);
                }
                window.location.href = uri;
              }
            }
          }
          // In "uri" mode without highlight, allow native <a href="zotero://..."> navigation synchronously!
        });

        // Right-click (with Shift) or context menu? Keep normal right-click intact;
        // clicking popup lets user rebind any mapped source anytime.
      }
      linkByButton.set(btn, link);
    }

    renderLinkElement(link, state);
  }

  async function maybeExpandEllipses() {
    if (!currentSettings.autoExpandCollapsed) return;
    const buttons = Array.from(document.querySelectorAll(CITATION_SELECTOR)).filter(
      (b) => isEllipsisButton(b) && !clickedEllipses.has(b)
    );
    if (!buttons.length) return;
    buttons.forEach((b) => {
      clickedEllipses.add(b);
      b.click();
    });
    await new Promise((r) => setTimeout(r, 350));
  }

  async function scanAndInject() {
    if (scanning) return;
    scanning = true;
    try {
      await maybeExpandEllipses();

      const containers = Array.from(document.querySelectorAll(CONTAINER_SELECTOR));
      const scopeList = containers.length ? containers : [document];
      const discoveredCitations = [];
      const sidebarSources = collectSidebarSources();
      const uniqueSourceTitles = new Set(sidebarSources);
      const singleSidebarFallback = sidebarSources.length === 1 ? sidebarSources[0] : null;

      for (const container of scopeList) {
        const localLabelMap = collectContainerLabelMap(container);
        container.querySelectorAll(CITATION_SELECTOR).forEach((btn) => {
          if (btn.closest(".cdk-visually-hidden") || btn.closest(".nlm-zotero-popover")) return;
          if (isEllipsisButton(btn)) return;
          const num = getCitationNumber(btn);
          if (!num) return;
          const sourceTitle = resolveCitationSourceTitle(btn, num, localLabelMap) || singleSidebarFallback;
          if (sourceTitle) uniqueSourceTitles.add(sourceTitle);
          discoveredCitations.push({ btn, num, sourceTitle });
        });
      }

      if (uniqueSourceTitles.size > 0) {
        const resp = await sendMsg({
          type: "RESOLVE_SOURCES",
          notebookId: getNotebookId(),
          sources: Array.from(uniqueSourceTitles),
        });
        if (resp?.results) {
          for (const [title, val] of Object.entries(resp.results)) {
            sourceResolutionCache.set(title, val);
          }
        }
      }

      for (const { btn, num, sourceTitle } of discoveredCitations) {
        createOrUpdateLink(btn, num, sourceTitle);
      }
    } finally {
      scanning = false;
    }
  }

  function scheduleScan(delayMs = 280) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanAndInject();
    }, delayMs);
  }

  // Watch genuine NotebookLM citation hovers & clicks so we capture verbatim passages
  document.addEventListener(
    "mouseenter",
    (e) => {
      const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
      const btn = targetEl?.closest?.(CITATION_SELECTOR);
      if (!btn || isEllipsisButton(btn)) return;
      activeInteraction = { button: btn, ts: Date.now() };
      setTimeout(async () => {
        const state = getButtonState(btn);
        if (state.page && state.highlightQuery) return;
        const snippet = extractSnippetFromOverlay(state.sourceTitle, { btn });
        if (snippet) await resolvePageForButton(btn, snippet);
      }, 280);
    },
    true
  );

  document.addEventListener(
    "click",
    (e) => {
      const targetEl = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
      if (activePopover && !targetEl?.closest?.(".nlm-zotero-popover") && !targetEl?.closest?.(".nlm-zotero-link")) {
        closePopover();
      }
      const btn = targetEl?.closest?.(CITATION_SELECTOR);
      if (!btn || isEllipsisButton(btn)) return;
      activeInteraction = { button: btn, ts: Date.now() };
      const prevViewerSnippet = extractSnippetFromSourceViewer();
      [280, 680].forEach((wait, idx) => {
        setTimeout(async () => {
          const state = getButtonState(btn);
          const overlaySnippet = extractSnippetFromOverlay(state.sourceTitle, { btn });
          const viewerSnippet = extractSnippetFromSourceViewer();
          const freshViewer = viewerSnippet && (viewerSnippet !== prevViewerSnippet || idx === 1) ? viewerSnippet : null;
          const snippet = overlaySnippet || freshViewer;
          if (snippet && snippet !== state.snippet) {
            await resolvePageForButton(btn, snippet);
          }
        }, wait);
      });
    },
    true
  );

  const observer = new MutationObserver((mutations) => {
    let relevantDomChange = false;
    let overlayAdded = false;

    for (const m of mutations) {
      if (m.target?.closest?.(".nlm-zotero-popover")) continue;
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.hasAttribute?.("data-nlm-zotero-link") || node.classList?.contains("nlm-zotero-popover")) {
          continue;
        }
        if (node.closest?.(".cdk-overlay-container") || node.classList?.contains("cdk-overlay-pane")) {
          overlayAdded = true;
        } else {
          relevantDomChange = true;
        }
      }
    }

    if (overlayAdded && activeInteraction && Date.now() - activeInteraction.ts < 2500) {
      const btn = activeInteraction.button;
      const state = getButtonState(btn);
      if (!state.page || !state.highlightQuery) {
        const snippet = extractSnippetFromOverlay(state.sourceTitle, { btn });
        if (snippet) resolvePageForButton(btn, snippet);
      }
    }

    if (relevantDomChange) {
      scheduleScan(350);
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "MAPPINGS_UPDATED") {
      sourceResolutionCache.clear();
      scanAndInject().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg?.type === "SETTINGS_UPDATED") {
      currentSettings = { ...currentSettings, ...(msg.settings || {}) };
      scanAndInject().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg?.type === "RESCAN_NOW") {
      sourceResolutionCache.clear();
      scanAndInject().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg?.type === "GET_PAGE_STATE") {
      (async () => {
        await scanAndInject();
        const sourceMap = new Map();
        for (const t of collectSidebarSources()) {
          sourceMap.set(t, { sourceTitle: t, citationNums: [], pages: [], resolution: sourceResolutionCache.get(t) || null });
        }
        document.querySelectorAll(CITATION_SELECTOR).forEach((btn) => {
          if (isEllipsisButton(btn)) return;
          const st = citationMetaByButton.get(btn);
          if (!st || !st.sourceTitle) return;
          if (!sourceMap.has(st.sourceTitle)) {
            sourceMap.set(st.sourceTitle, {
              sourceTitle: st.sourceTitle,
              citationNums: [],
              pages: [],
              resolution: sourceResolutionCache.get(st.sourceTitle) || null,
            });
          }
          const entry = sourceMap.get(st.sourceTitle);
          if (st.citationNum && !entry.citationNums.includes(st.citationNum)) {
            entry.citationNums.push(st.citationNum);
          }
          if (st.page && !entry.pages.includes(st.page)) {
            entry.pages.push(st.page);
          }
        });
        sendResponse({
          ok: true,
          notebookId: getNotebookId(),
          sources: Array.from(sourceMap.values()),
        });
      })();
      return true;
    }
  });

  // Initialize settings and run first scan
  (async () => {
    const status = await sendMsg({ type: "GET_STATUS" });
    if (status?.settings) {
      currentSettings = { ...currentSettings, ...status.settings };
    }
    observer.observe(document.body, { childList: true, subtree: true });
    scheduleScan(400);
  })();
})();
