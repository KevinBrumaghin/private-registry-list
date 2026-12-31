"use strict";

/* Private Registry List — public guest view + password admin.
   Guests: view, buy via store link, mark purchased + leave name.
   Admin: edit everything, see buyer names. Server enforces the split;
   this file only mirrors it in the UI. */

const STORE_NAMES = {
  babylist: "Babylist",
  amazon: "Amazon",
  target: "Target",
  walmart: "Walmart",
  other: "Other store",
};
const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 };
const LOCAL_KEY = "private-registry-list-local-v1";
const GROUP_KEY = "private-registry-list-group-by";
const TYPE_ORDER = [
  "Diapers & Wipes", "Feeding", "Clothing", "Nursery",
  "Gear/Strollers & Car Seats", "Bath & Health", "Toys & Books", "Other",
];
const CATEGORY_ALIASES = {
  diapering: "Diapers & Wipes", "diapers and wipes": "Diapers & Wipes",
  feeding: "Feeding", clothing: "Clothing", nursery: "Nursery",
  gear: "Gear/Strollers & Car Seats",
  "strollers & car seats": "Gear/Strollers & Car Seats",
  bath: "Bath & Health", health: "Bath & Health", "bath and health": "Bath & Health",
  play: "Toys & Books", toys: "Toys & Books", books: "Toys & Books",
  sleep: "Nursery", essentials: "Other", general: "Other",
};
function canonicalCategory(category) {
  const raw = String(category || "").trim();
  if (!raw) return "Other";
  if (TYPE_ORDER.includes(raw)) return raw;
  return CATEGORY_ALIASES[raw.toLowerCase()] || raw;
}
const LOCAL_ADMIN_PASSWORD = "admin"; // localhost/file preview ONLY — never used on a real hostname

const isLocalHost =
  location.protocol === "file:" ||
  location.hostname === "localhost" ||
  location.hostname === "127.0.0.1";

let state = null;          // { meta, registries, items, purchases? }
let isAdmin = false;
let adminPassword = sessionStorage.getItem("registry-admin-password") || "";
let localMode = false;     // true only on localhost/file when the API is unreachable
let dirty = false;
let editingItemId = null;  // null = adding
let buyItemId = null;
let editorsStale = true; // re-fill admin inputs only on load/save, never mid-edit

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function safeUrl(value) {
  const url = String(value || "").trim();
  return /^https?:\/\//i.test(url) ? url : "";
}
function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { el.hidden = true; }, 3600);
}

/* ---------- seed (local preview fallback; mirrors the server seed) ---------- */
function seedState() {
  const item = (id, name, store, category, priority, qtyNeeded) => ({
    id, name, store, category, categoryManual: true, priority, qtyNeeded,
    price: null, url: "", image: "", note: "", source: "manual",
  });
  return {
    version: 1,
    meta: {
      title: "Kevin & Alexis's Baby Registry",
      dueDate: "2027-06-10",
      showerDate: "2027-04-10",
      note: "One list for all four of our registries. Pick a gift below, buy it at that store, then mark it purchased here and leave your name so we can thank you!",
    },
    registries: [
      { id: "babylist", name: "Babylist", url: "", guestUrl: "" },
      { id: "amazon", name: "Amazon", url: "", guestUrl: "" },
      { id: "target", name: "Target", url: "", guestUrl: "" },
      { id: "walmart", name: "Walmart", url: "", guestUrl: "" },
    ],
    items: [
      item("bl-diaper-bag", "Diaper bag", "babylist", "Gear", "high", 1),
      item("bl-carrier", "Baby carrier", "babylist", "Gear", "high", 1),
      item("bl-swaddles", "Swaddle blankets (set)", "babylist", "Sleep", "medium", 2),
      item("bl-sound-machine", "Sound machine", "babylist", "Sleep", "medium", 1),
      item("bl-burp-cloths", "Burp cloths (pack)", "babylist", "Essentials", "medium", 3),
      item("am-diapers-newborn", "Diapers — newborn", "amazon", "Diapering", "high", 2),
      item("am-diapers-size1", "Diapers — size 1", "amazon", "Diapering", "high", 2),
      item("am-wipes", "Baby wipes (case)", "amazon", "Diapering", "high", 2),
      item("am-bottles", "Bottles (set)", "amazon", "Feeding", "high", 1),
      item("am-pail-refills", "Diaper pail refills", "amazon", "Diapering", "low", 2),
      item("tg-onesies", "Onesies — newborn (pack)", "target", "Clothing", "high", 2),
      item("tg-sleepers", "Footed sleepers — 0–3 months", "target", "Clothing", "medium", 2),
      item("tg-bath-tub", "Baby bath tub", "target", "Bath", "medium", 1),
      item("tg-towels", "Hooded towels", "target", "Bath", "low", 2),
      item("tg-pad-covers", "Changing pad covers", "target", "Nursery", "low", 2),
      item("wm-crib-sheets", "Crib sheets", "walmart", "Nursery", "high", 3),
      item("wm-activity-gym", "Play mat / activity gym", "walmart", "Play", "medium", 1),
      item("wm-monitor", "Baby monitor", "walmart", "Gear", "high", 1),
      item("wm-pacifiers", "Pacifiers (pack)", "walmart", "Essentials", "low", 2),
      item("wm-diaper-cream", "Diaper cream", "walmart", "Health", "medium", 2),
    ],
    purchases: [],
  };
}

/* ---------- data layer ---------- */
function withCounts(s) {
  const purchases = s.purchases || [];
  return {
    ...s,
    items: s.items.map((it) => ({
      ...it,
      purchasedQty: purchases
        .filter((p) => p.itemId === it.id)
        .reduce((sum, p) => sum + (Number(p.qty) || 0), 0),
    })),
  };
}
function localLoad() {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) { /* fall through to seed */ }
  const seed = seedState();
  localStorage.setItem(LOCAL_KEY, JSON.stringify(seed));
  return seed;
}
function localSave(s) {
  localStorage.setItem(LOCAL_KEY, JSON.stringify(s));
}

async function api(path, options = {}) {
  const headers = { "content-type": "application/json", ...(options.headers || {}) };
  if (options.admin && adminPassword) headers["x-admin-password"] = adminPassword;
  const res = await fetch("/api" + path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("Request failed (" + res.status + ")"));
  return data;
}

async function loadState() {
  editorsStale = true;
  try {
    const data = await api("/state", { admin: isAdmin });
    state = data.state;
    if (data.admin) isAdmin = true;
  } catch (err) {
    if (!isLocalHost) throw err;
    localMode = true;
    const full = localLoad();
    state = isAdmin ? withCounts(full) : publicView(full);
    $("localBanner").hidden = false;
  }
  render();
}
function publicView(full) {
  const counted = withCounts(full);
  delete counted.purchases;
  return counted;
}

/* ---------- rendering ---------- */
function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso + "T12:00:00");
  return isNaN(d) ? iso : d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}
function registryFor(storeId) {
  return (state.registries || []).find((r) => r.id === storeId) || null;
}
function remaining(item) {
  return Math.max(0, item.qtyNeeded - (item.purchasedQty || 0));
}

function render() {
  if (!state) return;
  document.title = state.meta.title || "Baby Registry";
  $("siteTitle").textContent = state.meta.title || "Baby Registry";
  const dates = [];
  if (state.meta.showerDate) dates.push("Baby shower: " + fmtDate(state.meta.showerDate));
  if (state.meta.dueDate) dates.push("Due: " + fmtDate(state.meta.dueDate));
  $("siteDates").textContent = dates.join("  ·  ");
  $("siteNote").textContent = state.meta.note || "";
  $("adminBtn").textContent = isAdmin ? "Admin ✓" : "Admin";
  $("adminPanel").hidden = !isAdmin;
  renderRegistries();
  if (isAdmin && editorsStale) { renderAdminEditors(); editorsStale = false; }
  renderCategories();
  renderItems();
  updateSaveState();
}

function renderRegistries() {
  $("registryCards").innerHTML = state.registries.map((r) => {
    const needed = state.items
      .filter((it) => it.store === r.id)
      .reduce((sum, it) => sum + remaining(it), 0);
    const url = safeUrl(r.guestUrl) || safeUrl(r.url);
    return `<div class="registry-card">
      <h3>${esc(r.name)}</h3>
      <p>${needed} item${needed === 1 ? "" : "s"} still needed</p>
      ${url
        ? `<a class="btn btn-secondary btn-small" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open ${esc(r.name)} registry</a>`
        : `<span class="coming-soon">Registry link coming soon</span>`}
    </div>`;
  }).join("");
}

function renderCategories() {
  const select = $("categoryFilter");
  const current = select.value;
  const categories = [...new Set(state.items.map((it) => canonicalCategory(it.category)))].sort(
    (a, b) => (TYPE_ORDER.indexOf(a) === -1 ? 99 : TYPE_ORDER.indexOf(a)) -
              (TYPE_ORDER.indexOf(b) === -1 ? 99 : TYPE_ORDER.indexOf(b)) || a.localeCompare(b));
  select.innerHTML = `<option value="">All categories</option>` +
    categories.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  select.value = categories.includes(current) ? current : "";
}

function filteredItems() {
  const q = $("searchInput").value.trim().toLowerCase();
  const store = $("storeFilter").value;
  const category = $("categoryFilter").value;
  const status = $("statusFilter").value;
  return state.items
    .filter((it) => !q || it.name.toLowerCase().includes(q) || (it.note || "").toLowerCase().includes(q))
    .filter((it) => !store || it.store === store)
    .filter((it) => !category || canonicalCategory(it.category) === category)
    .filter((it) => !status || (status === "needed" ? remaining(it) > 0 : remaining(it) === 0))
    .sort((a, b) =>
      (remaining(a) === 0) - (remaining(b) === 0) ||
      (PRIORITY_ORDER[a.priority] ?? 1) - (PRIORITY_ORDER[b.priority] ?? 1) ||
      a.name.localeCompare(b.name));
}

function itemCard(it) {
  const left = remaining(it);
  const bought = it.purchasedQty || 0;
  const price = it.price != null && it.price !== "" ? `$${Number(it.price).toFixed(2)}` : "";
  const image = safeUrl(it.image);
  const buyers = isAdmin && state.purchases
    ? state.purchases.filter((p) => p.itemId === it.id)
    : [];
  return `<article class="item-card${left === 0 ? " done" : ""}">
    ${image ? `<img class="item-image" src="${esc(image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}
    <div class="item-top">
      <h3>${esc(it.name)}</h3>
      ${left === 0 ? `<span class="purchased-badge">Purchased ✓</span>` : ""}
    </div>
    <div class="badges">
      <span class="badge badge-store-${esc(it.store)}">${esc(STORE_NAMES[it.store] || it.store)}</span>
      <span class="badge">${esc(canonicalCategory(it.category))}</span>
      ${it.priority === "high" && left > 0 ? `<span class="badge badge-priority-high">Most wanted</span>` : ""}
      ${isAdmin && it.source === "imported" ? `<span class="badge badge-imported">Synced</span>` : ""}
    </div>
    ${it.note ? `<p class="item-note">${esc(it.note)}</p>` : ""}
    <p class="qty-line">Need ${it.qtyNeeded} · Bought ${bought} · <strong>${left} left</strong>${price ? ` · ${price}` : ""}</p>
    ${buyers.length ? `<div class="buyer-list">${buyers.map((p) =>
      `<p><span>Bought by <strong>${esc(p.name)}</strong> × ${p.qty}</span>
       <button class="buyer-remove" type="button" data-remove-purchase="${esc(p.id)}">Remove</button></p>`).join("")}
    </div>` : ""}
    <div class="item-actions">
      ${left > 0 ? `<button class="btn btn-primary btn-small" type="button" data-buy="${esc(it.id)}">Buy at ${esc(STORE_NAMES[it.store] || "store")}</button>` : ""}
      ${isAdmin ? `
        <button class="btn btn-ghost btn-small" type="button" data-edit="${esc(it.id)}">Edit</button>
        <button class="btn btn-danger btn-small" type="button" data-delete="${esc(it.id)}">Delete</button>` : ""}
    </div>
  </article>`;
}

function groupItems(items) {
  const mode = $("groupBy").value;
  if (mode === "none") return [{ key: "", label: "", items }];
  const groups = new Map();
  for (const it of items) {
    const key = mode === "site" ? it.store : canonicalCategory(it.category);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }
  const order = mode === "site"
    ? ["babylist", "amazon", "target", "walmart", "other"]
    : TYPE_ORDER;
  return [...groups.entries()]
    .sort((a, b) => {
      const ai = order.indexOf(a[0]) === -1 ? 99 : order.indexOf(a[0]);
      const bi = order.indexOf(b[0]) === -1 ? 99 : order.indexOf(b[0]);
      return ai - bi || String(a[0]).localeCompare(String(b[0]));
    })
    .map(([key, groupItemsList]) => ({
      key,
      label: mode === "site" ? (STORE_NAMES[key] || key) : key,
      items: groupItemsList,
    }));
}

function renderItems() {
  const items = filteredItems();
  const stillNeeded = state.items.reduce((sum, it) => sum + remaining(it), 0);
  const totalQty = state.items.reduce((sum, it) => sum + it.qtyNeeded, 0);
  $("listSummary").textContent =
    `${stillNeeded} of ${totalQty} gifts still needed · ${state.items.length} items on the list`;
  $("emptyState").hidden = items.length > 0;

  $("itemGrid").innerHTML = groupItems(items).map((group) => {
    const groupNeeded = group.items.reduce((sum, it) => sum + remaining(it), 0);
    const heading = group.label
      ? `<h3 class="group-title">${esc(group.label)}
           <span class="group-count">${group.items.length} item${group.items.length === 1 ? "" : "s"} · ${groupNeeded} still needed</span>
         </h3>`
      : "";
    return `<section class="item-group">${heading}
      <div class="item-grid">${group.items.map(itemCard).join("")}</div>
    </section>`;
  }).join("");
}

/* ---------- admin editors ---------- */
function renderAdminEditors() {
  $("metaTitle").value = state.meta.title || "";
  $("metaDue").value = state.meta.dueDate || "";
  $("metaShower").value = state.meta.showerDate || "";
  $("metaNote").value = state.meta.note || "";
  $("registryEditors").innerHTML = state.registries.map((r) => `
    <div class="registry-editor">
      <h4>${esc(r.name)}</h4>
      <label>${esc(r.name)} sync link (items are pulled from here)
        <input type="url" data-registry-url="${esc(r.id)}" value="${esc(r.url || "")}"
               placeholder="https://… public ${esc(r.name)} registry URL">
        <span class="sync-meta">The public/shareable registry page Sync reads items from.</span>
      </label>
      <label>${esc(r.name)} guest list link (where buy buttons send people)
        <input type="url" data-registry-guest-url="${esc(r.id)}" value="${esc(r.guestUrl || "")}"
               placeholder="https://… direct guest-view list URL">
        <span class="sync-meta">Use the Share link from ${esc(r.name)} — the direct list guests land on to add to cart, not the registry home/manage page. Leave blank to use the sync link.</span>
      </label>
      <span class="sync-meta">${r.lastSyncedAt
        ? `Last synced ${esc(new Date(r.lastSyncedAt).toLocaleString())}${r.lastSyncCount != null ? ` · ${r.lastSyncCount} items` : ""}`
        : "Not synced yet"}${r.lastSyncError ? `<br><span class="sync-error">Last sync: ${esc(r.lastSyncError)}</span>` : ""}</span>
    </div>`).join("");
}
function markDirty() {
  dirty = true;
  updateSaveState();
}
function updateSaveState() {
  const el = $("saveState");
  if (!isAdmin) { el.textContent = ""; return; }
  el.textContent = dirty ? "Unsaved changes — press Save changes" : "All changes saved";
  el.className = "save-state" + (dirty ? " dirty" : "");
}
function collectAdminEdits() {
  state.meta = {
    title: $("metaTitle").value.trim(),
    dueDate: $("metaDue").value,
    showerDate: $("metaShower").value,
    note: $("metaNote").value.trim(),
  };
  document.querySelectorAll("[data-registry-url]").forEach((input) => {
    const reg = registryFor(input.getAttribute("data-registry-url"));
    if (reg) reg.url = input.value.trim();
  });
  document.querySelectorAll("[data-registry-guest-url]").forEach((input) => {
    const reg = registryFor(input.getAttribute("data-registry-guest-url"));
    if (reg) reg.guestUrl = input.value.trim();
  });
}

async function saveAdmin(options = {}) {
  collectAdminEdits();
  const STORE_DOMAINS = { babylist: "babylist.com", amazon: "amazon.com", target: "target.com", walmart: "walmart.com" };
  for (const r of state.registries) {
    if (r.url && !safeUrl(r.url)) {
      toast(`The ${r.name} sync link must start with https://`);
      return false;
    }
    if (r.guestUrl) {
      const domain = STORE_DOMAINS[r.id];
      let host = "";
      try { host = new URL(r.guestUrl).hostname.toLowerCase(); } catch (e) { /* handled below */ }
      if (!safeUrl(r.guestUrl) || (domain && host !== domain && !host.endsWith("." + domain))) {
        toast(`The ${r.name} guest list link must be an https://${domain || ""} link — paste the Share link from ${r.name}.`);
        return false;
      }
    }
  }
  const payload = { meta: state.meta, registries: state.registries, items: state.items };
  try {
    if (localMode) {
      const full = localLoad();
      localSave({ ...full, ...payload });
      state = withCounts(localLoad());
    } else {
      const data = await api("/state", { method: "PUT", admin: true, body: JSON.stringify(payload) });
      state = data.state;
    }
    dirty = false;
    editorsStale = true;
    render();
    if (!options.quiet) toast("Saved — the public list is updated.");
    return true;
  } catch (err) {
    toast(err.message);
    return false;
  }
}

/* ---------- registry auto-sync ---------- */
async function syncFromRegistries() {
  const resultsEl = $("syncResults");
  if (localMode || isLocalHost) {
    // Confirm the API really is absent before refusing (netlify dev has one).
    let apiPresent = false;
    try {
      await api("/admin/verify", { method: "POST", admin: true });
      apiPresent = true;
    } catch (err) {
      if (/wrong admin password|admin login|not set up/i.test(err.message)) apiPresent = true;
    }
    if (!apiPresent) {
      resultsEl.hidden = false;
      resultsEl.innerHTML = `<p><strong>Sync needs the deployed Netlify site.</strong>
        In local preview there's no server to fetch the registry pages, so nothing was synced.
        Grouping and everything else still work here. On Netlify: paste the registry links,
        press Save changes, then Sync.</p>`;
      return;
    }
    localMode = false;
  }
  const btn = $("syncBtn");
  btn.disabled = true;
  btn.textContent = "Syncing…";
  resultsEl.hidden = false;
  resultsEl.innerHTML = "<p>Syncing from each registry… this can take a few seconds per store.</p>";
  try {
    // Sync reads the saved registry links, so publish current edits first.
    if (!(await saveAdmin({ quiet: true }))) {
      resultsEl.innerHTML = "<p>Fix the registry links above, then sync again.</p>";
      return;
    }
    const data = await api("/admin/sync", { method: "POST", admin: true, body: "{}" });
    state = data.state;
    dirty = false;
    editorsStale = true;
    render();
    resultsEl.innerHTML = "<h3>Sync results</h3>" + data.results.map((r) => {
      if (r.status === "ok") {
        return `<p>✅ <strong>${esc(r.name)}</strong>: ${r.count} items on the list
          (${r.added} new, ${r.updated} updated${r.removed ? `, ${r.removed} removed` : ""}${r.keptPurchased ? `, ${r.keptPurchased} purchased kept` : ""}).</p>`;
      }
      if (r.status === "no-url") {
        return `<p>➖ <strong>${esc(r.name)}</strong>: no registry link saved yet — skipped.</p>`;
      }
      return `<p>⚠️ <strong>${esc(r.name)}</strong>: ${esc(r.error || "Sync failed.")}
        Existing ${esc(r.name)} items were left untouched.</p>`;
    }).join("");
    const okCount = data.results.filter((r) => r.status === "ok").length;
    toast(okCount ? `Synced ${okCount} registr${okCount === 1 ? "y" : "ies"}.` : "Sync finished — see results above.");
  } catch (err) {
    resultsEl.innerHTML = `<p>⚠️ Sync failed: ${esc(err.message)}</p>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "Sync items from registries";
  }
}

/* ---------- buy popup ---------- */
function openBuy(itemId) {
  const item = state.items.find((it) => it.id === itemId);
  if (!item) return;
  buyItemId = itemId;
  const storeName = STORE_NAMES[item.store] || "the store";
  const registry = registryFor(item.store);
  const registryUrl = registry ? (safeUrl(registry.guestUrl) || safeUrl(registry.url)) : "";
  const productUrl = safeUrl(item.buyUrl) || safeUrl(item.url);
  // Registry credit requires adding to cart FROM the registry page, so
  // the primary buy link is the registry itself whenever we have it —
  // never a bare product page. The product link stays as a secondary
  // "view details" link. Without a saved registry link, fall back to a
  // captured registry-context item link, then the product page.
  const link = registryUrl || productUrl;
  $("buyStore").textContent = storeName + (item.category ? " · " + item.category : "");
  $("buyTitle").textContent = item.name;
  $("buyReminder").innerHTML = registryUrl
    ? `Please buy through our ${esc(storeName)} registry: open the registry below, find <strong>${esc(item.name)}</strong> there, and <strong>add it to your cart from the registry page</strong> so the purchase counts toward our registry. Then come back to this page, <strong>mark this item as purchased</strong>, and <strong>leave your name</strong> below so we know who to thank and nobody buys a duplicate.`
    : `Before you check out: please come back to this page after buying, <strong>mark this item as purchased</strong>, and <strong>leave your name</strong> below so we know who to thank and nobody buys a duplicate.`;
  $("buyName").value = "";
  $("buyError").hidden = true;
  const left = remaining(item);
  $("buyQty").innerHTML = Array.from({ length: left }, (_, i) =>
    `<option value="${i + 1}">${i + 1}</option>`).join("");
  const openLink = $("buyOpenLink");
  if (link) {
    openLink.href = link;
    openLink.textContent = registryUrl
      ? `Buy through our ${storeName} registry`
      : "Open item at " + storeName;
    openLink.hidden = false;
    $("buyNoLink").hidden = true;
  } else {
    openLink.hidden = true;
    $("buyNoLink").hidden = false;
  }
  const viewProduct = $("buyViewProduct");
  if (productUrl && productUrl !== link) {
    viewProduct.href = productUrl;
    viewProduct.textContent = `View product details at ${storeName}`;
    viewProduct.hidden = false;
  } else {
    viewProduct.hidden = true;
  }
  $("buyModal").hidden = false;
  $("buyName").focus();
}
function closeBuy() {
  $("buyModal").hidden = true;
  buyItemId = null;
}
async function markPurchased() {
  const name = $("buyName").value.trim();
  const qty = Number($("buyQty").value) || 1;
  const errorEl = $("buyError");
  if (!name) {
    errorEl.textContent = "Please leave your name so we know who to thank.";
    errorEl.hidden = false;
    $("buyName").focus();
    return;
  }
  $("buyMarkBtn").disabled = true;
  try {
    if (localMode) {
      const full = localLoad();
      const item = full.items.find((it) => it.id === buyItemId);
      const bought = full.purchases.filter((p) => p.itemId === buyItemId)
        .reduce((sum, p) => sum + p.qty, 0);
      if (!item || qty > item.qtyNeeded - bought) throw new Error("That quantity is no longer needed.");
      full.purchases.push({
        id: "p-" + Date.now().toString(36), itemId: buyItemId, name, qty,
        createdAt: new Date().toISOString(),
      });
      localSave(full);
      state = isAdmin ? withCounts(full) : publicView(full);
    } else {
      const data = await api("/purchase", {
        method: "POST",
        body: JSON.stringify({ itemId: buyItemId, name, qty }),
      });
      // Keep admin purchase details if we had them; refresh counts either way.
      const purchases = state.purchases;
      // Refresh buyer names without losing unsaved admin edits.
      let draft = null;
      if (isAdmin && purchases && dirty) {
        collectAdminEdits();
        draft = { meta: state.meta, registries: state.registries, items: state.items };
      }
      state = data.state;
      if (isAdmin && purchases) {
        await loadState();
        if (draft) Object.assign(state, draft);
      }
    }
    closeBuy();
    render();
    toast(`Thank you, ${name}! Marked as purchased.`);
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
  } finally {
    $("buyMarkBtn").disabled = false;
  }
}

/* ---------- admin auth ---------- */
async function tryAdminLogin(password) {
  if (localMode || isLocalHost) {
    // Confirm the API really is absent before trusting the local password.
    try {
      await api("/admin/verify", { method: "POST", headers: { "x-admin-password": password } });
      adminPassword = password;
      localMode = false;
      return true;
    } catch (err) {
      if (!isLocalHost) throw err;
      if (/wrong admin password|not set up/i.test(err.message)) throw err;
      if (password !== LOCAL_ADMIN_PASSWORD) {
        throw new Error("Wrong password. (Local preview password is: admin)");
      }
      localMode = true;
      $("localBanner").hidden = false;
      adminPassword = password;
      return true;
    }
  }
  await api("/admin/verify", { method: "POST", headers: { "x-admin-password": password } });
  adminPassword = password;
  return true;
}
async function enterAdmin(password) {
  await tryAdminLogin(password);
  isAdmin = true;
  sessionStorage.setItem("registry-admin-password", adminPassword);
  $("loginModal").hidden = true;
  await loadState();
  toast("Admin mode on. Guests never see this view.");
}
function exitAdmin() {
  isAdmin = false;
  adminPassword = "";
  dirty = false;
  sessionStorage.removeItem("registry-admin-password");
  if (location.hash === "#admin") history.replaceState(null, "", location.pathname);
  loadState().catch(showLoadError);
}

/* ---------- item editor ---------- */
function openItemEditor(itemId) {
  editingItemId = itemId || null;
  const item = itemId ? state.items.find((it) => it.id === itemId) : null;
  $("itemModalTitle").textContent = item ? "Edit item" : "Add item";
  $("itemName").value = item ? item.name : "";
  $("itemStore").value = item ? item.store : "babylist";
  $("itemCategory").value = item ? item.category : "";
  $("itemPriority").value = item ? item.priority : "medium";
  $("itemQty").value = item ? item.qtyNeeded : 1;
  $("itemPrice").value = item && item.price != null ? item.price : "";
  $("itemUrl").value = item ? item.url || "" : "";
  $("itemNote").value = item ? item.note || "" : "";
  $("itemError").hidden = true;
  $("itemModal").hidden = false;
  $("itemName").focus();
}
function saveItemFromEditor() {
  const name = $("itemName").value.trim();
  const url = $("itemUrl").value.trim();
  const errorEl = $("itemError");
  if (!name) {
    errorEl.textContent = "Item name is required.";
    errorEl.hidden = false;
    return;
  }
  if (url && !safeUrl(url)) {
    errorEl.textContent = "Item link must start with https://";
    errorEl.hidden = false;
    return;
  }
  const priceRaw = $("itemPrice").value.trim();
  const fields = {
    name,
    store: $("itemStore").value,
    category: $("itemCategory").value.trim() || "Other",
    categoryManual: true, // an admin-set category wins over auto-sync
    priority: $("itemPriority").value,
    qtyNeeded: Math.min(99, Math.max(1, Math.floor(Number($("itemQty").value) || 1))),
    price: priceRaw === "" ? null : Number(priceRaw),
    url,
    note: $("itemNote").value.trim(),
  };
  if (editingItemId) {
    const item = state.items.find((it) => it.id === editingItemId);
    // A renamed synced item keeps the admin's title across re-syncs.
    if (item && name !== item.name) fields.nameManual = true;
    else if (item) fields.nameManual = Boolean(item.nameManual);
    Object.assign(item, fields);
  } else {
    fields.nameManual = true;
    state.items.push({
      id: "item-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7),
      purchasedQty: 0,
      image: "",
      source: "manual",
      ...fields,
    });
  }
  $("itemModal").hidden = true;
  markDirty();
  render();
  toast("Item updated — press Save changes to publish it.");
}

/* ---------- events ---------- */
function showLoadError(err) {
  const el = $("loadError");
  el.textContent = "Couldn't load the registry list: " + err.message;
  el.hidden = false;
}

document.addEventListener("DOMContentLoaded", async () => {
  const savedGroup = localStorage.getItem(GROUP_KEY);
  if (["site", "type", "none"].includes(savedGroup)) $("groupBy").value = savedGroup;
  $("groupBy").addEventListener("change", () => {
    localStorage.setItem(GROUP_KEY, $("groupBy").value);
    renderItems();
  });
  ["searchInput", "storeFilter", "categoryFilter", "statusFilter"].forEach((id) => {
    $(id).addEventListener("input", renderItems);
    $(id).addEventListener("change", renderItems);
  });

  document.addEventListener("click", async (event) => {
    const buy = event.target.closest("[data-buy]");
    if (buy) return openBuy(buy.getAttribute("data-buy"));
    const edit = event.target.closest("[data-edit]");
    if (edit) return openItemEditor(edit.getAttribute("data-edit"));
    const del = event.target.closest("[data-delete]");
    if (del) {
      const item = state.items.find((it) => it.id === del.getAttribute("data-delete"));
      if (item && confirm(`Delete "${item.name}" from the list?`)) {
        state.items = state.items.filter((it) => it.id !== item.id);
        markDirty();
        render();
      }
      return;
    }
    const remove = event.target.closest("[data-remove-purchase]");
    if (remove) {
      const purchaseId = remove.getAttribute("data-remove-purchase");
      try {
        if (localMode) {
          const full = localLoad();
          full.purchases = full.purchases.filter((p) => p.id !== purchaseId);
          localSave(full);
          state = withCounts(full);
        } else {
          const data = await api("/purchase/" + encodeURIComponent(purchaseId), { method: "DELETE", admin: true });
          state = data.state;
        }
        render();
        toast("Purchase removed.");
      } catch (err) {
        toast(err.message);
      }
    }
  });

  $("buyClose").addEventListener("click", closeBuy);
  $("buyMarkBtn").addEventListener("click", markPurchased);
  $("buyName").addEventListener("keydown", (e) => { if (e.key === "Enter") markPurchased(); });
  $("buyModal").addEventListener("click", (e) => { if (e.target === $("buyModal")) closeBuy(); });

  $("adminBtn").addEventListener("click", () => {
    if (isAdmin) {
      $("adminPanel").scrollIntoView({ behavior: "smooth" });
    } else {
      $("loginError").hidden = true;
      $("loginModal").hidden = false;
      $("loginPassword").focus();
    }
  });
  $("loginClose").addEventListener("click", () => { $("loginModal").hidden = true; });
  $("loginModal").addEventListener("click", (e) => { if (e.target === $("loginModal")) $("loginModal").hidden = true; });
  const doLogin = async () => {
    const password = $("loginPassword").value;
    try {
      await enterAdmin(password);
      $("loginPassword").value = "";
    } catch (err) {
      const el = $("loginError");
      el.textContent = err.message;
      el.hidden = false;
    }
  };
  $("loginBtn").addEventListener("click", doLogin);
  $("loginPassword").addEventListener("keydown", (e) => { if (e.key === "Enter") doLogin(); });
  $("logoutBtn").addEventListener("click", exitAdmin);
  $("saveBtn").addEventListener("click", () => saveAdmin());
  $("syncBtn").addEventListener("click", syncFromRegistries);
  $("addItemBtn").addEventListener("click", () => openItemEditor(null));
  $("itemClose").addEventListener("click", () => { $("itemModal").hidden = true; });
  $("itemModal").addEventListener("click", (e) => { if (e.target === $("itemModal")) $("itemModal").hidden = true; });
  $("itemSaveBtn").addEventListener("click", saveItemFromEditor);

  ["metaTitle", "metaDue", "metaShower", "metaNote"].forEach((id) => {
    $(id).addEventListener("input", markDirty);
  });
  $("registryEditors").addEventListener("input", markDirty);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeBuy();
      $("loginModal").hidden = true;
      $("itemModal").hidden = true;
    }
  });

  // Restore an admin session from this tab, or open login for /#admin.
  if (adminPassword) {
    try {
      await enterAdmin(adminPassword);
      return;
    } catch (e) {
      adminPassword = "";
      sessionStorage.removeItem("registry-admin-password");
      isAdmin = false;
    }
  }
  try {
    await loadState();
  } catch (err) {
    showLoadError(err);
    return;
  }
  if (location.hash === "#admin") $("adminBtn").click();
});
