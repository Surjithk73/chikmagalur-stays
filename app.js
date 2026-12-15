(() => {
  "use strict";

  const NTFY_TOPIC = "ckm_stays_v2_91e3c74a5d2f80b6";
  const NTFY_BASE = `https://ntfy.sh/${NTFY_TOPIC}`;
  const LOCAL_KEY = "ckm_kalasa_stays_meta_v2";
  const CLIENT_ID = Math.random().toString(36).slice(2, 10);
  const STATUS_OPTIONS = ["Unreviewed", "Shortlist", "Backup", "Available", "Full"];

  let baseStays = [];
  let rowMeta = {};
  let loadError = null;
  let syncTimer = null;
  let syncInFlight = false;
  let pendingPush = false;
  let sseConn = null;
  let undoStack = null;
  let undoTimeout = null;

  const filters = {
    bucket: "",
    corridor: "",
    category: "",
    q: "",
    sort: "queue"
  };

  const els = {
    syncStatus: document.getElementById("syncStatus"),
    syncNowBtn: document.getElementById("syncNowBtn"),
    exportCsvBtn: document.getElementById("exportCsvBtn"),
    deleteReviewedBtn: document.getElementById("deleteReviewedBtn"),
    deleteReviewedLabel: document.getElementById("deleteReviewedLabel"),
    tiles: Array.from(document.querySelectorAll(".status-tile")),
    countUnreviewed: document.getElementById("countUnreviewed"),
    countShortlist: document.getElementById("countShortlist"),
    countBackup: document.getElementById("countBackup"),
    countAvailable: document.getElementById("countAvailable"),
    countReviewed: document.getElementById("countReviewed"),
    searchInput: document.getElementById("searchInput"),
    clearSearchBtn: document.getElementById("clearSearchBtn"),
    corridorSelect: document.getElementById("corridorSelect"),
    categorySelect: document.getElementById("categorySelect"),
    sortSelect: document.getElementById("sortSelect"),
    toggleAllVisibleBtn: document.getElementById("toggleAllVisibleBtn"),
    tbody: document.getElementById("staysTbody"),
    resultsSummary: document.getElementById("resultsSummary"),
    restoreLastDeletedBtn: document.getElementById("restoreLastDeletedBtn"),
    undoToast: document.getElementById("undoToast"),
    undoToastText: document.getElementById("undoToastText"),
    undoBtn: document.getElementById("undoBtn")
  };

  const SVG_CHECK = '<svg class="tile-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
  const SVG_EDIT = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>';
  const SVG_TRASH = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>';
  const SVG_EXT = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7"/><path d="M8 7h9v9"/></svg>';

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function buildWhatsAppUrl(phoneStr, placeName) {
    if (!phoneStr) return "";
    const digits = String(phoneStr).replace(/[^0-9]/g, "");
    if (digits.length >= 10) {
      const last10 = digits.slice(-10);
      if ("6789".includes(last10[0])) {
        const msg = `Hi, we are checking availability at ${placeName} for next week. Could you let us know availability and your tariff?`;
        return `https://wa.me/91${last10}?text=${encodeURIComponent(msg)}`;
      }
    }
    return "";
  }

  function buildTelHref(phoneStr) {
    if (!phoneStr) return "";
    const cleaned = String(phoneStr).replace(/[^0-9+]/g, "");
    return cleaned.length >= 6 ? `tel:${cleaned}` : "";
  }

  function shortCorridor(cor) {
    return String(cor || "").replace(/^\d+\.\s*/, "");
  }

  function loadLocalMeta() {
    try {
      const raw = localStorage.getItem(LOCAL_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed.rowMeta === "object" && parsed.rowMeta ? parsed.rowMeta : {};
    } catch {
      return {};
    }
  }

  function saveLocalMeta() {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify({ updatedAt: Date.now(), rowMeta }));
    } catch {
      // Storage quota fallback ignored
    }
  }

  function encodeStateChar(m) {
    if (!m) return "0";
    if (m.deleted) return "X";
    const st = m.status || "Unreviewed";
    const rev = Boolean(m.reviewed) || st === "Full";
    if (st === "Full") return "F";
    if (st === "Shortlist") return rev ? "s" : "S";
    if (st === "Backup") return rev ? "b" : "B";
    if (st === "Available") return rev ? "a" : "A";
    return rev ? "1" : "0";
  }

  function decodeStateChar(ch) {
    switch (ch) {
      case "X": return { deleted: true, reviewed: false, status: "Unreviewed" };
      case "F": return { deleted: false, reviewed: true, status: "Full" };
      case "S": return { deleted: false, reviewed: false, status: "Shortlist" };
      case "s": return { deleted: false, reviewed: true, status: "Shortlist" };
      case "B": return { deleted: false, reviewed: false, status: "Backup" };
      case "b": return { deleted: false, reviewed: true, status: "Backup" };
      case "A": return { deleted: false, reviewed: false, status: "Available" };
      case "a": return { deleted: false, reviewed: true, status: "Available" };
      case "1": return { deleted: false, reviewed: true, status: "Unreviewed" };
      default: return null;
    }
  }

  function encodeCompactPayload() {
    const st = {};
    const edits = {};
    const validIds = new Set(baseStays.map((s) => s.id));
    for (const [id, m] of Object.entries(rowMeta)) {
      if (!validIds.has(id) || !m) continue;
      const k = id.replace(/^STAY-/, "");
      const ch = encodeStateChar(m);
      if (ch !== "0") st[k] = ch;
      if (m.edits && Object.keys(m.edits).length > 0) {
        const e = {};
        if (m.edits.name !== undefined) e.n = m.edits.name;
        if (m.edits.ph !== undefined) e.p = m.edits.ph;
        if (m.edits.cat !== undefined) e.c = m.edits.cat;
        if (m.edits.area !== undefined) e.a = m.edits.area;
        if (Object.keys(e).length > 0) edits[k] = e;
      }
    }
    return JSON.stringify({ v: 2, cid: CLIENT_ID, ts: Date.now(), st, edits });
  }

  function snapshotToMetaMap(msgObj) {
    const out = {};
    if (!msgObj || msgObj.v !== 2 || baseStays.length === 0) return out;
    const ts = Number(msgObj.ts || 0);
    const stMap = msgObj.st || {};
    const editsMap = msgObj.edits || {};
    const keys = new Set([...Object.keys(stMap), ...Object.keys(editsMap)]);
    for (const k of keys) {
      const id = k.startsWith("STAY-") ? k : `STAY-${k}`;
      const dec = stMap[k] ? decodeStateChar(stMap[k]) : null;
      const rawEd = editsMap[k];
      if (!dec && !rawEd) continue;
      const entry = {
        ts,
        deleted: dec ? dec.deleted : false,
        reviewed: dec ? dec.reviewed : false,
        status: dec ? dec.status : "Unreviewed"
      };
      if (rawEd) {
        entry.edits = {};
        if (rawEd.n !== undefined) entry.edits.name = rawEd.n;
        if (rawEd.p !== undefined) entry.edits.ph = rawEd.p;
        if (rawEd.c !== undefined) entry.edits.cat = rawEd.c;
        if (rawEd.a !== undefined) entry.edits.area = rawEd.a;
      }
      out[id] = entry;
    }
    return out;
  }

  function applyRemoteMessage(rawMsgStr) {
    try {
      const parsed = JSON.parse(rawMsgStr);
      if (!parsed || parsed.v !== 2 || parsed.cid === CLIENT_ID) return false;
      const remoteMap = snapshotToMetaMap(parsed);
      const remoteTs = Number(parsed.ts || 0);
      let changed = false;
      for (let i = 0; i < baseStays.length; i++) {
        const id = baseStays[i].id;
        const l = rowMeta[id];
        const r = remoteMap[id];
        const lTs = l ? Number(l.ts || 0) : 0;
        if (remoteTs > lTs) {
          if (r) {
            const same = l &&
              Boolean(l.deleted) === Boolean(r.deleted) &&
              Boolean(l.reviewed) === Boolean(r.reviewed) &&
              (l.status || "Unreviewed") === (r.status || "Unreviewed") &&
              JSON.stringify(l.edits || {}) === JSON.stringify(r.edits || {});
            if (!same) {
              rowMeta[id] = r;
              changed = true;
            }
          } else if (l) {
            delete rowMeta[id];
            changed = true;
          }
        }
      }
      if (changed) {
        saveLocalMeta();
        if (!document.querySelector(".inline-input")) {
          renderAll();
        } else {
          renderCountsAndControls();
        }
      }
      return changed;
    } catch {
      return false;
    }
  }

  function setSyncLabel(text, state) {
    els.syncStatus.textContent = text;
    els.syncStatus.dataset.state = state;
  }

  function connectLiveSse() {
    if (sseConn || typeof EventSource === "undefined") return;
    try {
      sseConn = new EventSource(`${NTFY_BASE}/sse`);
      sseConn.addEventListener("message", (ev) => {
        if (!ev.data) return;
        try {
          const env = JSON.parse(ev.data);
          if (env && env.event === "message" && env.message) {
            applyRemoteMessage(env.message);
            setSyncLabel("Synced across devices", "synced");
          }
        } catch {
          // Ignore non-JSON control frames
        }
      });
      sseConn.onerror = () => {
        // Browser auto-reconnects EventSource
      };
    } catch {
      sseConn = null;
    }
  }

  async function pullAndMergeCloud(pushIfLocalAhead = true) {
    if (syncInFlight || baseStays.length === 0) return;
    syncInFlight = true;
    setSyncLabel("Syncing…", "loading");
    try {
      const res = await fetch(`${NTFY_BASE}/json?poll=1&since=12h`, {
        method: "GET",
        cache: "no-store"
      });
      if (!res.ok) throw new Error(`Sync HTTP ${res.status}`);
      const text = await res.text();
      const lines = text.trim().split("\n").filter(Boolean);
      let latestRemoteTs = 0;

      for (const line of lines) {
        try {
          const env = JSON.parse(line);
          if (env && env.event === "message" && env.message) {
            const inner = JSON.parse(env.message);
            if (inner && Number(inner.ts || 0) > latestRemoteTs) {
              latestRemoteTs = Number(inner.ts || 0);
            }
            applyRemoteMessage(env.message);
          }
        } catch {
          // Skip malformed lines
        }
      }

      const maxLocalTs = Object.values(rowMeta).reduce((acc, m) => Math.max(acc, Number((m && m.ts) || 0)), 0);
      syncInFlight = false;

      if (pushIfLocalAhead && maxLocalTs > latestRemoteTs && Object.keys(rowMeta).length > 0) {
        await pushToCloud(false);
      } else {
        setSyncLabel("Synced across devices", "synced");
      }
      connectLiveSse();
    } catch {
      syncInFlight = false;
      setSyncLabel("Saved locally (offline)", "error");
    }
  }

  async function pushToCloud(useKeepalive = false) {
    if (baseStays.length === 0) return;
    if (syncInFlight) {
      pendingPush = true;
      return;
    }
    syncInFlight = true;
    pendingPush = false;
    setSyncLabel("Saving…", "loading");
    try {
      const body = encodeCompactPayload();
      const postRes = await fetch(NTFY_BASE, {
        method: "POST",
        keepalive: useKeepalive,
        body
      });
      if (!postRes.ok) throw new Error(`POST HTTP ${postRes.status}`);
      syncInFlight = false;
      setSyncLabel("Synced across devices", "synced");
      if (pendingPush) {
        schedulePush();
      }
    } catch {
      syncInFlight = false;
      setSyncLabel("Saved locally (retry on Sync)", "error");
    }
  }

  function schedulePush() {
    saveLocalMeta();
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      pushToCloud(false);
    }, 900);
  }

  function getHydratedStay(base) {
    const m = rowMeta[base.id] || {};
    const edits = m.edits || {};
    const name = edits.name !== undefined ? edits.name : base.name;
    const ph = edits.ph !== undefined ? edits.ph : base.ph;
    const cat = edits.cat !== undefined ? edits.cat : base.cat;
    const area = edits.area !== undefined ? edits.area : base.area;
    const wa = edits.ph !== undefined ? buildWhatsAppUrl(ph, name) : base.wa;
    const status = STATUS_OPTIONS.includes(m.status) ? m.status : "Unreviewed";
    const reviewed = Boolean(m.reviewed) || status === "Full";
    const deleted = Boolean(m.deleted);

    return {
      id: base.id,
      name,
      maps: base.maps,
      cat,
      rat: base.rat,
      rev: base.rev,
      ph,
      wa,
      web: base.web,
      cor: base.cor,
      area,
      status,
      reviewed,
      deleted
    };
  }

  function getActiveStays() {
    const out = [];
    for (const b of baseStays) {
      const item = getHydratedStay(b);
      if (!item.deleted) out.push(item);
    }
    return out;
  }

  function matchesBucket(item, bucket) {
    if (!bucket) return true;
    if (bucket === "reviewed") return item.reviewed;
    if (bucket === "unreviewed") return !item.reviewed && item.status === "Unreviewed";
    return item.status === bucket;
  }

  function getFilteredStays(activeStays) {
    const q = filters.q.trim().toLowerCase();
    const list = activeStays.filter((item) => {
      if (!matchesBucket(item, filters.bucket)) return false;
      if (filters.corridor && item.cor !== filters.corridor) return false;
      if (filters.category && item.cat !== filters.category) return false;
      if (q) {
        const hay = `${item.name} ${item.area} ${item.cat} ${item.ph} ${item.cor}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      if (filters.sort === "queue") {
        if (a.reviewed !== b.reviewed) return a.reviewed ? 1 : -1;
        if (b.rev !== a.rev) return b.rev - a.rev;
        return b.rat - a.rat;
      }
      if (filters.sort === "reviews") {
        if (b.rev !== a.rev) return b.rev - a.rev;
        return b.rat - a.rat;
      }
      if (filters.sort === "rating") {
        if (b.rat !== a.rat) return b.rat - a.rat;
        return b.rev - a.rev;
      }
      if (filters.sort === "name") {
        return a.name.localeCompare(b.name);
      }
      // corridor & village
      const c = a.cor.localeCompare(b.cor);
      if (c !== 0) return c;
      const ar = a.area.localeCompare(b.area);
      if (ar !== 0) return ar;
      return b.rev - a.rev;
    });

    return list;
  }

  function readUrlState() {
    const params = new URLSearchParams(window.location.search);
    filters.bucket = params.get("bucket") || "";
    filters.corridor = params.get("corridor") || "";
    filters.category = params.get("category") || "";
    filters.q = params.get("q") || "";
    filters.sort = params.get("sort") || "queue";

    els.searchInput.value = filters.q;
    els.clearSearchBtn.hidden = !filters.q;
    els.sortSelect.value = filters.sort;
  }

  function writeUrlState() {
    const params = new URLSearchParams();
    if (filters.bucket) params.set("bucket", filters.bucket);
    if (filters.corridor) params.set("corridor", filters.corridor);
    if (filters.category) params.set("category", filters.category);
    if (filters.q.trim()) params.set("q", filters.q.trim());
    if (filters.sort && filters.sort !== "queue") params.set("sort", filters.sort);
    const qs = params.toString();
    const nextUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    window.history.replaceState(null, "", nextUrl);
  }

  function populateDropdowns() {
    const corridors = Array.from(new Set(baseStays.map((s) => s.cor))).sort();
    const categories = Array.from(new Set(baseStays.map((s) => s.cat))).sort();

    els.corridorSelect.innerHTML = '<option value="">All corridors</option>' +
      corridors.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(shortCorridor(c))}</option>`).join("");
    els.categorySelect.innerHTML = '<option value="">All categories</option>' +
      categories.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");

    els.corridorSelect.value = filters.corridor;
    els.categorySelect.value = filters.category;
  }

  function renderCountsAndControls(activeStays = getActiveStays()) {
    let unreviewed = 0;
    let shortlist = 0;
    let backup = 0;
    let available = 0;
    let reviewed = 0;

    for (const s of activeStays) {
      if (s.reviewed) reviewed++;
      if (!s.reviewed && s.status === "Unreviewed") unreviewed++;
      if (s.status === "Shortlist") shortlist++;
      if (s.status === "Backup") backup++;
      if (s.status === "Available") available++;
    }

    els.countUnreviewed.textContent = String(unreviewed);
    els.countShortlist.textContent = String(shortlist);
    els.countBackup.textContent = String(backup);
    els.countAvailable.textContent = String(available);
    els.countReviewed.textContent = String(reviewed);

    for (const tile of els.tiles) {
      const isPressed = tile.dataset.bucket === filters.bucket;
      tile.setAttribute("aria-pressed", isPressed ? "true" : "false");
    }

    els.deleteReviewedBtn.disabled = reviewed === 0;
    els.deleteReviewedLabel.textContent = reviewed > 0 ? `Delete reviewed (${reviewed})` : "Delete reviewed";
  }

  function renderAll() {
    if (loadError) {
      els.tbody.innerHTML = `
        <tr>
          <td colspan="10">
            <div class="state-panel">
              <p class="state-title">Could not load stays dataset</p>
              <p class="state-desc">${escapeHtml(loadError)}</p>
              <button type="button" class="btn" id="retryLoadBtn">Retry</button>
            </div>
          </td>
        </tr>`;
      const retryBtn = document.getElementById("retryLoadBtn");
      if (retryBtn) retryBtn.addEventListener("click", init);
      return;
    }

    const active = getActiveStays();
    renderCountsAndControls(active);
    const visible = getFilteredStays(active);

    const allVisibleReviewed = visible.length > 0 && visible.every((s) => s.reviewed);
    els.toggleAllVisibleBtn.setAttribute("aria-checked", allVisibleReviewed ? "true" : "false");
    els.toggleAllVisibleBtn.querySelector(".check-box-visual").innerHTML = allVisibleReviewed ? SVG_CHECK : "";

    els.resultsSummary.textContent = visible.length === active.length
      ? `Showing all ${active.length} active stays`
      : `Showing ${visible.length} of ${active.length} active stays`;

    const baseIdSet = new Set(baseStays.map((s) => s.id));
    const deletedEntries = Object.entries(rowMeta)
      .filter(([id, m]) => baseIdSet.has(id) && m && m.deleted)
      .sort((a, b) => Number((b[1] && b[1].ts) || 0) - Number((a[1] && a[1].ts) || 0));
    if (els.restoreLastDeletedBtn) {
      els.restoreLastDeletedBtn.hidden = deletedEntries.length === 0;
      if (deletedEntries.length > 0) {
        const lastBase = baseStays.find((s) => s.id === deletedEntries[0][0]);
        const lastName = (deletedEntries[0][1].edits && deletedEntries[0][1].edits.name) || (lastBase && lastBase.name) || "row";
        els.restoreLastDeletedBtn.textContent = `Restore "${lastName}" (${deletedEntries.length} deleted)`;
      }
    }

    if (visible.length === 0) {
      const hasFilter = Boolean(filters.bucket || filters.corridor || filters.category || filters.q.trim());
      els.tbody.innerHTML = `
        <tr>
          <td colspan="10">
            <div class="state-panel">
              <p class="state-title">${hasFilter ? "No stays match the active filters" : "No stays remaining in the list"}</p>
              <p class="state-desc">${hasFilter ? "Clear one or more filters to view the rest of your accommodation list." : "All rows have been deleted."}</p>
              ${hasFilter ? '<button type="button" class="btn" id="resetFiltersBtn">Clear filters</button>' : ""}
            </div>
          </td>
        </tr>`;
      const resetBtn = document.getElementById("resetFiltersBtn");
      if (resetBtn) {
        resetBtn.addEventListener("click", () => {
          filters.bucket = "";
          filters.corridor = "";
          filters.category = "";
          filters.q = "";
          els.searchInput.value = "";
          els.clearSearchBtn.hidden = true;
          els.corridorSelect.value = "";
          els.categorySelect.value = "";
          writeUrlState();
          renderAll();
        });
      }
      return;
    }

    const rowsHtml = visible.map((item) => {
      const telHref = buildTelHref(item.ph);
      const statusOpts = STATUS_OPTIONS.map((opt) =>
        `<option value="${opt}"${item.status === opt ? " selected" : ""}>${opt}</option>`
      ).join("");

      return `
        <tr data-id="${escapeHtml(item.id)}" class="${item.reviewed ? "is-reviewed" : ""}">
          <td class="col-check">
            <button type="button" class="check-btn js-toggle-reviewed" role="checkbox" aria-checked="${item.reviewed ? "true" : "false"}" aria-label="Mark ${escapeHtml(item.name)} reviewed" title="Mark reviewed / push down">
              <span class="check-box-visual">${item.reviewed ? SVG_CHECK : ""}</span>
            </button>
          </td>
          <td>
            <select class="status-select js-status-select" data-status="${escapeHtml(item.status)}" aria-label="Status for ${escapeHtml(item.name)}">
              ${statusOpts}
            </select>
          </td>
          <td data-edit-field="name">
            <div class="editable-cell">
              <span class="place-name-text" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
              <button type="button" class="edit-trigger js-edit-btn" aria-label="Edit place name" title="Edit name">${SVG_EDIT}</button>
            </div>
          </td>
          <td>
            <div class="links-group">
              ${item.maps ? `<a class="ext-link" href="${escapeHtml(item.maps)}" target="_blank" rel="noopener noreferrer"><span>Maps</span>${SVG_EXT}</a>` : ""}
              ${item.wa ? `<a class="ext-link" href="${escapeHtml(item.wa)}" target="_blank" rel="noopener noreferrer"><span>WhatsApp</span>${SVG_EXT}</a>` : ""}
              ${item.web ? `<a class="ext-link" href="${escapeHtml(item.web)}" target="_blank" rel="noopener noreferrer"><span>Web</span>${SVG_EXT}</a>` : ""}
            </div>
          </td>
          <td data-edit-field="ph">
            <div class="editable-cell">
              ${telHref
                ? `<a class="phone-link" href="${escapeHtml(telHref)}">${escapeHtml(item.ph)}</a>`
                : `<span class="cell-text-clip">${escapeHtml(item.ph || "No phone")}</span>`}
              <button type="button" class="edit-trigger js-edit-btn" aria-label="Edit phone number" title="Edit phone">${SVG_EDIT}</button>
            </div>
          </td>
          <td class="col-num num-mono">${Number(item.rat).toFixed(1)}</td>
          <td class="col-num num-mono">${item.rev}</td>
          <td data-edit-field="cat">
            <div class="editable-cell">
              <span class="cell-text-clip" title="${escapeHtml(item.cat)}">${escapeHtml(item.cat)}</span>
              <button type="button" class="edit-trigger js-edit-btn" aria-label="Edit category" title="Edit category">${SVG_EDIT}</button>
            </div>
          </td>
          <td data-edit-field="area">
            <div class="editable-cell">
              <div>
                <span class="cell-text-clip" title="${escapeHtml(item.area)}">${escapeHtml(item.area)}</span>
                <span class="loc-sub" title="${escapeHtml(item.cor)}">${escapeHtml(shortCorridor(item.cor))}</span>
              </div>
              <button type="button" class="edit-trigger js-edit-btn" aria-label="Edit nearest village" title="Edit area">${SVG_EDIT}</button>
            </div>
          </td>
          <td class="col-actions">
            <button type="button" class="delete-row-btn js-delete-row" aria-label="Delete ${escapeHtml(item.name)}" title="Delete row">${SVG_TRASH}</button>
          </td>
        </tr>`;
    }).join("");

    els.tbody.innerHTML = rowsHtml;
  }

  function updateRowMeta(id, mutator) {
    const prev = rowMeta[id] ? JSON.parse(JSON.stringify(rowMeta[id])) : {};
    const next = mutator(prev);
    next.ts = Date.now();
    rowMeta[id] = next;
  }

  function showUndoToast(label, snapshotMap) {
    undoStack = snapshotMap;
    els.undoToastText.textContent = label;
    els.undoToast.hidden = false;
    if (undoTimeout) clearTimeout(undoTimeout);
    undoTimeout = setTimeout(() => {
      els.undoToast.hidden = true;
      undoStack = null;
    }, 8500);
  }

  function startInlineEdit(td, id, field) {
    if (td.querySelector(".inline-input")) return;
    const base = baseStays.find((s) => s.id === id);
    if (!base) return;
    const item = getHydratedStay(base);
    const currentValue = item[field] || "";

    td.innerHTML = `<input type="text" class="inline-input" value="${escapeHtml(currentValue)}" aria-label="Edit ${escapeHtml(field)}">`;
    const input = td.querySelector(".inline-input");
    input.focus();
    input.select();

    let finished = false;
    const commit = (save) => {
      if (finished) return;
      finished = true;
      if (save) {
        const nextVal = input.value.trim();
        if (nextVal !== currentValue && (field === "ph" || nextVal.length > 0)) {
          updateRowMeta(id, (m) => {
            m.edits = m.edits || {};
            m.edits[field] = nextVal;
            return m;
          });
          schedulePush();
        }
      }
      renderAll();
    };

    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        commit(true);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        commit(false);
      }
    });
    input.addEventListener("blur", () => commit(true));
  }

  function exportCsv() {
    const active = getFilteredStays(getActiveStays());
    const headers = [
      "Reviewed",
      "Status",
      "Place Name",
      "Google Maps Link",
      "Category",
      "Rating",
      "Reviews",
      "Phone",
      "WhatsApp",
      "Website",
      "Corridor",
      "Nearest Village / Area"
    ];
    const csvEscape = (v) => {
      const s = String(v ?? "");
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [headers.map(csvEscape).join(",")];
    for (const r of active) {
      lines.push([
        r.reviewed ? "TRUE" : "FALSE",
        r.status,
        r.name,
        r.maps,
        r.cat,
        r.rat,
        r.rev,
        r.ph,
        r.wa,
        r.web,
        r.cor,
        r.area
      ].map(csvEscape).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "chikmagalur_kalasa_stays_edited.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function bindEvents() {
    for (const tile of els.tiles) {
      tile.addEventListener("click", () => {
        const b = tile.dataset.bucket;
        filters.bucket = filters.bucket === b ? "" : b;
        writeUrlState();
        renderAll();
      });
    }

    els.searchInput.addEventListener("input", () => {
      filters.q = els.searchInput.value;
      els.clearSearchBtn.hidden = !filters.q;
      writeUrlState();
      renderAll();
    });

    els.clearSearchBtn.addEventListener("click", () => {
      filters.q = "";
      els.searchInput.value = "";
      els.clearSearchBtn.hidden = true;
      writeUrlState();
      renderAll();
      els.searchInput.focus();
    });

    els.corridorSelect.addEventListener("change", () => {
      filters.corridor = els.corridorSelect.value;
      writeUrlState();
      renderAll();
    });

    els.categorySelect.addEventListener("change", () => {
      filters.category = els.categorySelect.value;
      writeUrlState();
      renderAll();
    });

    els.sortSelect.addEventListener("change", () => {
      filters.sort = els.sortSelect.value;
      writeUrlState();
      renderAll();
    });

    els.toggleAllVisibleBtn.addEventListener("click", () => {
      const visible = getFilteredStays(getActiveStays());
      if (visible.length === 0) return;
      const shouldMark = !visible.every((s) => s.reviewed);
      for (const s of visible) {
        updateRowMeta(s.id, (m) => {
          m.reviewed = shouldMark;
          if (!shouldMark && m.status === "Full") m.status = "Unreviewed";
          return m;
        });
      }
      schedulePush();
      renderAll();
    });

    els.deleteReviewedBtn.addEventListener("click", () => {
      const toDelete = getActiveStays().filter((s) => s.reviewed);
      if (toDelete.length === 0) return;
      const snapshot = {};
      for (const s of toDelete) {
        snapshot[s.id] = rowMeta[s.id] ? JSON.parse(JSON.stringify(rowMeta[s.id])) : null;
        updateRowMeta(s.id, (m) => {
          m.deleted = true;
          return m;
        });
      }
      schedulePush();
      renderAll();
      showUndoToast(`Deleted ${toDelete.length} reviewed stays`, snapshot);
    });

    els.undoBtn.addEventListener("click", () => {
      if (!undoStack) return;
      const now = Date.now();
      for (const [id, prevMeta] of Object.entries(undoStack)) {
        if (prevMeta) {
          prevMeta.deleted = false;
          prevMeta.ts = now;
          rowMeta[id] = prevMeta;
        } else {
          rowMeta[id] = { deleted: false, ts: now };
        }
      }
      undoStack = null;
      els.undoToast.hidden = true;
      schedulePush();
      renderAll();
    });

    if (els.restoreLastDeletedBtn) {
      els.restoreLastDeletedBtn.addEventListener("click", () => {
        const baseIdSet = new Set(baseStays.map((s) => s.id));
        const deletedEntries = Object.entries(rowMeta)
          .filter(([id, m]) => baseIdSet.has(id) && m && m.deleted)
          .sort((a, b) => Number((b[1] && b[1].ts) || 0) - Number((a[1] && a[1].ts) || 0));
        if (deletedEntries.length === 0) return;
        const [lastId] = deletedEntries[0];
        updateRowMeta(lastId, (m) => {
          m.deleted = false;
          return m;
        });
        schedulePush();
        renderAll();
      });
    }

    els.syncNowBtn.addEventListener("click", () => {
      pullAndMergeCloud(true);
    });

    els.exportCsvBtn.addEventListener("click", exportCsv);

    els.tbody.addEventListener("click", (ev) => {
      const tr = ev.target.closest("tr[data-id]");
      if (!tr) return;
      const id = tr.dataset.id;

      if (ev.target.closest(".js-toggle-reviewed")) {
        const base = baseStays.find((s) => s.id === id);
        if (!base) return;
        const curr = getHydratedStay(base);
        const nextRev = !curr.reviewed;
        updateRowMeta(id, (m) => {
          m.reviewed = nextRev;
          if (!nextRev && m.status === "Full") {
            m.status = "Unreviewed";
          }
          return m;
        });
        schedulePush();
        renderAll();
        return;
      }

      if (ev.target.closest(".js-delete-row")) {
        const base = baseStays.find((s) => s.id === id);
        const curr = base ? getHydratedStay(base) : { name: "stay" };
        const snapshot = { [id]: rowMeta[id] ? JSON.parse(JSON.stringify(rowMeta[id])) : null };
        updateRowMeta(id, (m) => {
          m.deleted = true;
          return m;
        });
        schedulePush();
        renderAll();
        showUndoToast(`Deleted "${curr.name}"`, snapshot);
        return;
      }

      const editBtn = ev.target.closest(".js-edit-btn");
      if (editBtn) {
        const td = editBtn.closest("td[data-edit-field]");
        if (td) startInlineEdit(td, id, td.dataset.editField);
      }
    });

    els.tbody.addEventListener("dblclick", (ev) => {
      const td = ev.target.closest("td[data-edit-field]");
      const tr = ev.target.closest("tr[data-id]");
      if (td && tr) {
        startInlineEdit(td, tr.dataset.id, td.dataset.editField);
      }
    });

    els.tbody.addEventListener("change", (ev) => {
      const sel = ev.target.closest(".js-status-select");
      if (!sel) return;
      const tr = sel.closest("tr[data-id]");
      if (!tr) return;
      const id = tr.dataset.id;
      const nextStatus = sel.value;
      updateRowMeta(id, (m) => {
        m.status = nextStatus;
        if (nextStatus === "Full") {
          m.reviewed = true;
        } else if (nextStatus === "Shortlist" || nextStatus === "Backup" || nextStatus === "Available") {
          m.reviewed = false;
        }
        return m;
      });
      schedulePush();
      renderAll();
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        pullAndMergeCloud(true);
      } else if (syncTimer) {
        clearTimeout(syncTimer);
        syncTimer = null;
        pushToCloud(true);
      }
    });

    window.addEventListener("focus", () => {
      pullAndMergeCloud(true);
    });

    // Background sync every 20s while visible so laptop and phone stay synced live
    setInterval(() => {
      if (document.visibilityState === "visible" && !document.querySelector(".inline-input")) {
        pullAndMergeCloud(false);
      }
    }, 20000);
  }

  async function init() {
    loadError = null;
    rowMeta = loadLocalMeta();
    readUrlState();

    try {
      const res = await fetch("./stays.json");
      if (!res.ok) throw new Error(`HTTP ${res.status} loading stays.json`);
      baseStays = await res.json();
      populateDropdowns();
      renderAll();
      await pullAndMergeCloud(true);
    } catch (err) {
      loadError = err && err.message ? err.message : "Network error while loading stays.json";
      setSyncLabel("Load error", "error");
      renderAll();
    }
  }

  bindEvents();
  init();
})();
