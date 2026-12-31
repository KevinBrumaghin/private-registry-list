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
// v2: default grouping changed from Site to Type of item (category).
// Bumping the key means an old saved "site" default doesn't stick —
// everyone starts on category grouping; the toggle still lets anyone
// switch, and that new choice is remembered under the v2 key.
const GROUP_KEY = "private-registry-list-group-by-v2";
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
const IMAGE_SLOTS = [
  { id: "hero", label: "Header hero (beside the title)", tip: "Square-ish, ~600×600px or bigger" },
  { id: "tab", label: "Browser tab icon (the little picture in the browser tab)", tip: "Square-ish, ~400×400px" },
  { id: "divider", label: "Section divider (above the gift list)", tip: "Wide, ~1200×300px" },
  { id: "footer", label: "Footer (bottom of the page)", tip: "Square-ish, ~400×400px" },
];
function defaultText(listId) {
  return {
    tabSubtext: "Tap to view",
    pageTitle: listId === "list1" ? "Kevin & Alexis's Baby Registry" : "Baby Registry",
    dueDate: "2027-06-10",
    showerDate: "2027-04-10",
    subtitle: "",
    welcome: listId === "list1"
      ? "A joint baby shower — pick a list below, choose a gift, buy it at that store, then mark it purchased here and leave your name so we can thank you!"
      : "Welcome! Choose a gift, buy it at that store, then mark it purchased here and leave your name so we can thank you!",
    showerDetails: "",
    buyInstructions: "Open the link, find {item} and buy it on that site. Then come back here, mark it as purchased, and leave your name.",
    thankYou: "Thank you, {name}! Marked as purchased.",
    emptyMessage: "No items match those filters.",
    footer: "Thank you for celebrating with us! Open a link, find the item and buy it on that site — then mark it as purchased here and leave your name.",
  };
}
function listText(list) {
  return { ...defaultText(list.id), ...(list.text || {}) };
}
function imageSrc(list, slot) {
  const meta = list.images && list.images[slot];
  if (!meta) return "";
  if (meta.dataUrl) return meta.dataUrl; // localhost preview uploads
  return `/api/image/${list.id}/${slot}?v=${meta.version || meta.updatedAt || ""}`;
}
// Kevin's Hundred Acre Wood sign is the default BROWSER TAB icon
// (favicon) for both lists until a list's admin uploads their own icon
// for that list; removing an upload brings the sign back. The big name
// tabs show name + small text only — no image.
const DEFAULT_FAVICON = "assets/hundred-acre-wood-sign.svg";
function faviconSrc(list) {
  return imageSrc(list, "tab") || DEFAULT_FAVICON;
}
function updateFavicon() {
  const list = curList();
  const src = faviconSrc(list);
  const meta = list.images && list.images.tab;
  const type = meta && meta.contentType ? meta.contentType : "image/svg+xml";
  for (const [id, rel] of [["favicon", "icon"], ["appleTouchIcon", "apple-touch-icon"]]) {
    let link = document.getElementById(id);
    if (link && link.getAttribute("href") === src) continue;
    // Replace the element (not just href) so browsers reliably pick up
    // the new icon when switching lists or uploading/removing one.
    const next = document.createElement("link");
    next.id = id;
    next.rel = rel;
    if (rel === "icon") next.type = type;
    next.href = src;
    if (link) link.replaceWith(next);
    else document.head.appendChild(next);
  }
}
const LOCAL_ADMIN_PASSWORDS = { admin: "list1", admin2: "list2" }; // localhost/file preview ONLY

const isLocalHost =
  location.protocol === "file:" ||
  location.hostname === "localhost" ||
  location.hostname === "127.0.0.1";

let state = null;          // { meta, lists: [{id,name,registries,items,purchases?}] }
let currentListId = (() => {
  const q = new URLSearchParams(location.search).get("list");
  if (q === "2" || q === "list2" || location.hash === "#list2") return "list2";
  return "list1";
})();
let adminListId = null;    // which list this admin may edit
let isAdmin = false;
function curList() {
  if (!state || !Array.isArray(state.lists)) return { id: currentListId, name: "", registries: [], items: [] };
  return state.lists.find((l) => l.id === currentListId) || state.lists[0];
}
function canEdit() { return isAdmin && adminListId === currentListId; }
let adminPassword = sessionStorage.getItem("registry-admin-password") || "";
let localMode = false;     // true only on localhost/file when the API is unreachable
let dirty = false;
let saving = false;
let lastSavedAt = null;
let saveError = "";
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
  const emptyRegistries = () => [
    { id: "babylist", name: "Babylist", url: "", guestUrl: "" },
    { id: "amazon", name: "Amazon", url: "", guestUrl: "" },
    { id: "target", name: "Target", url: "", guestUrl: "" },
    { id: "walmart", name: "Walmart", url: "", guestUrl: "" },
  ];
  return {
    version: 2,
    meta: {
      title: "Kevin & Alexis's Baby Registry",
      dueDate: "2027-06-10",
      showerDate: "2027-04-10",
      note: "A joint baby shower — pick a list below, choose a gift, buy it at that store, then mark it purchased here and leave your name so we can thank you!",
    },
    lists: [
      { id: "list1", name: "Kevin & Alexis", text: defaultText("list1"), images: {}, registries: emptyRegistries(), items: [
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
      ], purchases: [] },
      { id: "list2", name: "List 2", text: defaultText("list2"), images: {}, registries: emptyRegistries(), items: [], purchases: [] },
    ],
  };
}

// Migrate older local-preview state to two lists, preserving List 1.
function migrateLocal(full) {
  if (full && Array.isArray(full.lists)) {
    full.lists = full.lists.map((list) => {
      const text = { ...defaultText(list.id), ...(list.text || {}) };
      // Legacy shared meta seeds per-list title/dates only if unset.
      if (full.meta) {
        if (!(list.text && typeof list.text.pageTitle === "string") && full.meta.title) text.pageTitle = full.meta.title;
        if (!(list.text && typeof list.text.dueDate === "string") && full.meta.dueDate) text.dueDate = full.meta.dueDate;
        if (!(list.text && typeof list.text.showerDate === "string") && full.meta.showerDate) text.showerDate = full.meta.showerDate;
      }
      return { ...list, text, images: list.images || {} };
    });
    return full;
  }
  const seed = seedState();
  if (!full || !Array.isArray(full.items)) return seed;
  return {
    version: 2,
    meta: full.meta || seed.meta,
    lists: [
      { id: "list1", name: "Kevin & Alexis", registries: full.registries || seed.lists[0].registries,
        items: full.items, purchases: full.purchases || [] },
      seed.lists[1],
    ],
  };
}

/* ---------- data layer ---------- */
function withCounts(s) {
  return {
    ...s,
    lists: s.lists.map((list) => ({
      ...list,
      items: list.items.map((it) => ({
        ...it,
        purchasedQty: (list.purchases || [])
          .filter((p) => p.itemId === it.id)
          .reduce((sum, p) => sum + (Number(p.qty) || 0), 0),
      })),
    })),
  };
}
function localLoad() {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    if (raw) return migrateLocal(JSON.parse(raw));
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
    if (data.admin) { isAdmin = true; adminListId = data.adminListId || adminListId; }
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
  counted.lists = counted.lists.map((list) => {
    const copy = { ...list };
    if (!(isAdmin && adminListId === list.id)) delete copy.purchases;
    return copy;
  });
  return counted;
}

/* ---------- rendering ---------- */
function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso + "T12:00:00");
  return isNaN(d) ? iso : d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}
function registryFor(storeId) {
  return (curList().registries || []).find((r) => r.id === storeId) || null;
}
function remaining(item) {
  return Math.max(0, item.qtyNeeded - (item.purchasedQty || 0));
}

function render() {
  if (!state) return;
  const text = listText(curList());
  document.title = text.pageTitle || curList().name || "Baby Registry";
  updateFavicon();
  $("siteTitle").textContent = text.pageTitle || curList().name || "Baby Registry";
  const subtitleEl = $("siteSubtitle");
  subtitleEl.textContent = text.subtitle || "";
  subtitleEl.hidden = !text.subtitle;
  const dates = [];
  if (text.showerDate) dates.push("Baby shower: " + fmtDate(text.showerDate));
  if (text.dueDate) dates.push("Due: " + fmtDate(text.dueDate));
  $("siteDates").textContent = text.showerDetails || dates.join("  ·  ");
  $("siteDates").hidden = !$("siteDates").textContent;
  $("siteNote").textContent = text.welcome || "";
  $("siteNote").hidden = !text.welcome;
  const footerEl = $("footerText");
  footerEl.textContent = text.footer || "";
  footerEl.hidden = !text.footer;
  for (const [slot, id] of [["hero", "heroImage"], ["divider", "dividerImage"], ["footer", "footerImage"]]) {
    const img = $(id);
    const src = imageSrc(curList(), slot);
    if (src) { img.src = src; img.hidden = false; } else { img.removeAttribute("src"); img.hidden = true; }
  }
  $("adminBtn").textContent = isAdmin ? "Admin ✓" : "Admin";
  $("adminPanel").hidden = !canEdit();
  const adminHeading = $("adminHeading");
  if (adminHeading) adminHeading.textContent = canEdit() ? `Editing: ${curList().name} (your page only)` : "Admin";
  renderTabs();
  renderRegistries();
  if (canEdit() && editorsStale) { renderAdminEditors(); editorsStale = false; }
  renderCategories();
  renderItems();
  updateSaveState();
}

function renderTabs() {
  const el = $("listTabs");
  if (!el || !state.lists) return;
  el.innerHTML = state.lists.map((list) => `
    <button type="button" class="list-tab${list.id === currentListId ? " active" : ""}"
      data-list-tab="${esc(list.id)}" aria-pressed="${list.id === currentListId}">
      <span class="list-tab-name">${esc(list.name)}</span>
      ${listText(list).tabSubtext ? `<span class="list-tab-sub">${esc(listText(list).tabSubtext)}</span>` : ""}
    </button>`).join("");
}
function switchList(listId) {
  if (!state || !state.lists.some((l) => l.id === listId)) return;
  if (listId === currentListId) return;
  // Keep unsaved admin edits in memory so switching tabs and back
  // doesn't revert the form to the last saved values.
  if (canEdit()) collectAdminEdits();
  currentListId = listId;
  // Reset filters so the other family's list starts clean.
  $("searchInput").value = "";
  $("storeFilter").value = "";
  $("categoryFilter").value = "";
  $("statusFilter").value = "";
  editorsStale = true;
  const url = new URL(location.href);
  url.searchParams.set("list", listId === "list2" ? "2" : "1");
  history.replaceState(null, "", url.pathname + url.search + (location.hash === "#admin" ? "#admin" : ""));
  render();
}

function renderRegistries() {
  $("registryCards").innerHTML = curList().registries.map((r) => {
    const needed = curList().items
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
  const categories = [...new Set(curList().items.map((it) => canonicalCategory(it.category)))].sort(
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
  return curList().items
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
  const buyers = canEdit() && curList().purchases
    ? curList().purchases.filter((p) => p.itemId === it.id)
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
      ${canEdit() && it.source === "imported" ? `<span class="badge badge-imported">Synced</span>` : ""}
    </div>
    ${it.note ? `<p class="item-note">${esc(it.note)}</p>` : ""}
    <p class="qty-line">Need ${it.qtyNeeded} · Bought ${bought} · <strong>${left} left</strong>${price ? ` · ${price}` : ""}</p>
    ${buyers.length ? `<div class="buyer-list">${buyers.map((p) =>
      `<p><span>Bought by <strong>${esc(p.name)}</strong> × ${p.qty}</span>
       <button class="buyer-remove" type="button" data-remove-purchase="${esc(p.id)}">Remove</button></p>`).join("")}
    </div>` : ""}
    <div class="item-actions">
      ${left > 0 ? `<button class="btn btn-primary btn-small" type="button" data-buy="${esc(it.id)}">Buy at ${esc(STORE_NAMES[it.store] || "store")}</button>` : ""}
      ${canEdit() ? `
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
  const stillNeeded = curList().items.reduce((sum, it) => sum + remaining(it), 0);
  const totalQty = curList().items.reduce((sum, it) => sum + it.qtyNeeded, 0);
  $("listSummary").textContent =
    `${stillNeeded} of ${totalQty} gifts still needed · ${curList().items.length} items on the list`;
  $("emptyState").hidden = items.length > 0;
  $("emptyState").textContent = listText(curList()).emptyMessage || "No items match those filters.";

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
  $("metaListName").value = curList().name || "";
  const text = listText(curList());
  $("metaTitle").value = text.pageTitle || "";
  $("metaDue").value = text.dueDate || "";
  $("metaShower").value = text.showerDate || "";
  $("textTabSubtext").value = text.tabSubtext;
  $("textSubtitle").value = text.subtitle;
  $("textWelcome").value = text.welcome;
  $("textShowerDetails").value = text.showerDetails;
  $("textBuyInstructions").value = text.buyInstructions;
  $("textThankYou").value = text.thankYou;
  $("textEmptyMessage").value = text.emptyMessage;
  $("textFooter").value = text.footer;
  renderImageEditors();
  renderBabylistImport();
  $("registryEditors").innerHTML = curList().registries.map((r) => `
    <div class="registry-editor">
      <h4>${esc(r.name)}</h4>
      <label>${esc(r.name)} sync link (items are pulled from here)
        <input type="url" data-registry-url="${esc(r.id)}" value="${esc(r.url || "")}"
               placeholder="https://… public ${esc(r.name)} registry URL">
        <span class="sync-meta">The public/shareable registry page Sync reads items from.${r.id === "babylist" ? " For Babylist, paste the Share link (my.babylist.com/<name>) in both boxes. Babylist blocks server Sync even for public lists, so import Babylist items with the bookmarklet/paste section below." : ""}${r.id === "target" ? " For Target, the Share link works in both boxes — either target.com/gift-registry/gift/<name> or …/giftgiver?registryId=…. Sync pulls Target items through Target\u2019s registry API (the page itself is a JS shell with no items in it)." : ""}</span>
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
function renderImageEditors() {
  const el = $("imageEditors");
  if (!el) return;
  el.innerHTML = IMAGE_SLOTS.map((slot) => {
    const custom = imageSrc(curList(), slot.id);
    const isTab = slot.id === "tab";
    // Preview shows what's actually in use: the upload if there is one,
    // otherwise the default sign as the browser tab icon.
    const src = isTab ? faviconSrc(curList()) : custom;
    const note = isTab
      ? (custom
        ? "Your uploaded icon shows in the browser tab when visitors view your list. Remove it to go back to the default Hundred Acre Wood sign."
        : "Default Hundred Acre Wood sign shows in the browser tab until you upload your own icon.")
      : `${slot.tip}. Transparent PNG works best, max 2 MB.`;
    return `<div class="image-editor">
      <div class="image-editor-preview">${src
        ? `<img src="${esc(src)}" alt="">`
        : `<span>No image yet</span>`}</div>
      <div class="image-editor-body">
        <strong>${esc(slot.label)}</strong>
        <span class="sync-meta">${esc(note)}</span>
        <div class="image-editor-actions">
          <label class="btn btn-secondary btn-small image-upload-btn">${custom ? "Replace image" : "Upload image"}
            <input type="file" accept="image/png,image/jpeg,image/webp" data-image-upload="${esc(slot.id)}" hidden>
          </label>
          ${custom ? `<button class="btn btn-ghost btn-small" type="button" data-image-remove="${esc(slot.id)}">Remove</button>` : ""}
        </div>
      </div>
    </div>`;
  }).join("");
}
async function uploadImage(slot, file) {
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) { toast("Image is too large — please use a PNG, JPG, or WebP under 2 MB."); return; }
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
    toast("That file isn't a PNG, JPG, or WebP image. Transparent PNG works best.");
    return;
  }
  const draft = snapshotAdminDraft();
  try {
    if (localMode) {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const full = localLoad();
      const list = full.lists.find((l) => l.id === adminListId);
      list.images = list.images || {};
      list.images[slot] = { dataUrl, contentType: file.type, updatedAt: new Date().toISOString(), version: Date.now() };
      localSave(full);
      state = publicView(full);
    } else {
      const res = await fetch(`/api/admin/image/${adminListId}/${slot}`, {
        method: "POST",
        headers: { "x-admin-password": adminPassword, "content-type": file.type },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ("Upload failed (" + res.status + ")"));
      state = data.state;
    }
    restoreAdminDraft(draft);
    editorsStale = true;
    render();
    toast(slot === "tab"
      ? "Browser tab icon uploaded — it's live for your list."
      : "Image uploaded — it's live on your list.");
  } catch (err) {
    toast(err.message);
  }
}
async function removeImage(slot) {
  const draft = snapshotAdminDraft();
  try {
    if (localMode) {
      const full = localLoad();
      const list = full.lists.find((l) => l.id === adminListId);
      if (list.images) delete list.images[slot];
      localSave(full);
      state = publicView(full);
    } else {
      const data = await api(`/admin/image/${adminListId}/${slot}`, { method: "DELETE", admin: true });
      state = data.state;
    }
    restoreAdminDraft(draft);
    editorsStale = true;
    render();
    toast(slot === "tab"
      ? "Icon removed — the default Hundred Acre Wood sign is back in the browser tab."
      : "Image removed.");
  } catch (err) {
    toast(err.message);
  }
}
function markDirty() {
  dirty = true;
  saveError = "";
  updateSaveState();
}
function updateSaveState() {
  const el = $("saveState");
  if (!isAdmin) { el.textContent = ""; return; }
  if (saving) {
    el.textContent = "Saving…";
    el.className = "save-state";
  } else if (saveError) {
    el.textContent = "⚠️ Save failed: " + saveError + " — your edits are still here, press Save changes to retry.";
    el.className = "save-state error";
  } else if (dirty) {
    el.textContent = "Unsaved changes — press Save changes";
    el.className = "save-state dirty";
  } else if (lastSavedAt) {
    el.textContent = "Saved ✓ " + lastSavedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) + " — public list is updated";
    el.className = "save-state saved";
  } else {
    el.textContent = "All changes saved";
    el.className = "save-state";
  }
}
// Snapshot unsaved admin edits so an action that replaces state from the
// server (image upload/remove) can't wipe text/links/items the admin has
// typed but not saved yet. Restored into the fresh state afterwards.
function snapshotAdminDraft() {
  if (!canEdit()) return null;
  collectAdminEdits();
  const list = curList();
  return { name: list.name, text: list.text, registries: list.registries, items: list.items, dirty };
}
function restoreAdminDraft(draft) {
  if (!draft) return;
  const target = state.lists.find((l) => l.id === adminListId);
  if (!target) return;
  target.name = draft.name;
  target.text = draft.text;
  target.registries = draft.registries;
  target.items = draft.items;
  dirty = draft.dirty;
}
function collectAdminEdits() {
  const listName = $("metaListName").value.trim();
  if (listName) curList().name = listName;
  curList().text = {
    tabSubtext: $("textTabSubtext").value.trim().slice(0, 80),
    pageTitle: $("metaTitle").value.trim().slice(0, 120),
    dueDate: $("metaDue").value,
    showerDate: $("metaShower").value,
    subtitle: $("textSubtitle").value.trim().slice(0, 160),
    welcome: $("textWelcome").value.trim().slice(0, 800),
    showerDetails: $("textShowerDetails").value.trim().slice(0, 300),
    buyInstructions: $("textBuyInstructions").value.trim().slice(0, 400),
    thankYou: $("textThankYou").value.trim().slice(0, 240),
    emptyMessage: $("textEmptyMessage").value.trim().slice(0, 240),
    footer: $("textFooter").value.trim().slice(0, 500),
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
  if (saving) return false; // one save at a time — overlapping saves race
  collectAdminEdits();
  const STORE_DOMAINS = { babylist: "babylist.com", amazon: "amazon.com", target: "target.com", walmart: "walmart.com" };
  for (const r of curList().registries) {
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
  const payload = {
    listId: adminListId, name: curList().name, text: curList().text,
    registries: curList().registries, items: curList().items,
  };
  saving = true;
  saveError = "";
  const btn = $("saveBtn");
  btn.disabled = true;
  btn.textContent = "Saving…";
  updateSaveState();
  try {
    if (localMode) {
      const full = localLoad();
      const target = full.lists.find((l) => l.id === adminListId);
      target.name = payload.name;
      target.text = payload.text;
      target.registries = payload.registries;
      target.items = payload.items.map(({ purchasedQty, ...rest }) => rest);
      localSave(full);
      state = publicView(localLoad());
    } else {
      const data = await api("/state", { method: "PUT", admin: true, body: JSON.stringify(payload) });
      state = data.state;
    }
    dirty = false;
    lastSavedAt = new Date();
    editorsStale = true;
    render();
    if (!options.quiet) toast("Saved ✓ — the public list is updated.");
    return true;
  } catch (err) {
    // Never swallow a failed save: keep the edits in the form, mark the
    // save state as failed (persistent, not just a toast), and say so.
    saveError = err.message;
    dirty = true;
    updateSaveState();
    toast("Save failed: " + err.message);
    return false;
  } finally {
    saving = false;
    btn.disabled = false;
    btn.textContent = "Save changes";
    updateSaveState();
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

/* ---------- Babylist browser import (bookmarklet + paste) ----------
   Babylist bot-blocks server fetches, so Babylist items import from the
   admin's own browser: the bookmarklet below runs on their Babylist
   registry page, extracts the items from the page, and POSTs them to
   this site's API (admin password determines which list). Paste import
   is the phone fallback. */
function babylistBookmarkletCode() {
  const origin = location.origin && location.origin !== "null" ? location.origin : "";
  const script = `(async()=>{
var ORIGIN=${JSON.stringify(origin)};
function txt(e){return ((e&&e.innerText)||(e&&e.textContent)||"").replace(/\\s+/g," ").trim()}
var purchasedHead=null;
document.querySelectorAll("h1,h2,h3,h4,h5").forEach(function(h){if(/^(all\\s+)?purchased(\\s+gifts)?$/i.test(txt(h)))purchasedHead=h});
function afterPurchased(el){return !!(purchasedHead&&(purchasedHead.compareDocumentPosition(el)&4))}
function cardFor(marker){
  var card=marker;
  for(var d=0;d<8;d++){
    var parent=card.parentElement;
    if(!parent)break;
    var count=0;
    parent.querySelectorAll("button,a").forEach(function(e){if(/^i purchased this$/i.test(txt(e)))count++});
    if(count>1)break;
    card=parent;
  }
  return card;
}
function extract(card){
  var title="";
  var heads=card.querySelectorAll("h2,h3,h4,h5");
  for(var i=0;i<heads.length&&!title;i++){var t=txt(heads[i]);if(t.length>=3&&!/purchased/i.test(t))title=t}
  var img=card.querySelector("img");
  if(!title&&img)title=(img.alt||"").trim();
  var links=[];
  card.querySelectorAll("a[href]").forEach(function(a){
    if(!title){var lt=(a.getAttribute("aria-label")||a.title||txt(a)||"").trim();if(lt.length>=3&&!/purchased|add to/i.test(lt))title=lt}
    try{links.push(new URL(a.getAttribute("href"),location.href).href)}catch(e){}
  });
  if(!title)return null;
  var body=txt(card);
  var priceMatch=body.match(/\\$\\s?(\\d{1,4}(?:,\\d{3})*(?:\\.\\d{2})?)/);
  var needsMatch=body.match(/(?:still\\s+)?needs?\\s*:?\\s*(\\d{1,2})\\b/i);
  var url="";
  for(var j=0;j<links.length;j++){if(/\\/gp\\//i.test(links[j])){url=links[j];break}}
  if(!url)for(var k=0;k<links.length;k++){if(/^https:\\/\\//i.test(links[k])&&!/babylist\\.com/i.test(links[k])){url=links[k];break}}
  if(!url)for(var m=0;m<links.length;m++){if(/^https:\\/\\//i.test(links[m])){url=links[m];break}}
  var image="";
  if(img){image=img.currentSrc||img.src||"";if(!image&&img.srcset)image=img.srcset.split(",")[0].trim().split(/\\s+/)[0]}
  return {name:title,price:priceMatch?priceMatch[1].replace(/,/g,""):null,
    qtyNeeded:needsMatch?Number(needsMatch[1]):1,url:url,image:image};
}
var items=[],seen={};
var markers=[];
document.querySelectorAll("button,a").forEach(function(e){
  if(/^i purchased this$/i.test(txt(e))&&!afterPurchased(e))markers.push(e);
});
markers.forEach(function(marker){
  var item=extract(cardFor(marker));
  if(!item)return;
  var key=(item.url||item.name).toLowerCase();
  if(seen[key])return;
  seen[key]=1;items.push(item);
});
if(!items.length){
  alert("No Babylist items found on this page. Open your Babylist registry page, scroll so the items load, then click the bookmark again.");
  return;
}
var pw=prompt("Found "+items.length+" Babylist item(s). Enter your registry admin password to import them:");
if(!pw)return;
try{
  var res=await fetch(ORIGIN+"/api/admin/import-babylist",{
    method:"POST",
    headers:{"content-type":"application/json","x-admin-password":pw},
    body:JSON.stringify({items:items,sourceUrl:location.href})
  });
  var data=await res.json().catch(function(){return{}});
  if(!res.ok)throw new Error(data.error||("Import failed ("+res.status+")"));
  alert("Imported "+data.count+" Babylist item(s) to \\""+(data.listName||"your list")+"\\" ("+data.added+" new, "+data.updated+" updated). Refresh your registry site to see them.");
}catch(err){
  alert("Babylist import failed: "+err.message+"\\nIf this keeps happening, use the paste import in your site admin panel instead.");
}
})();`;
  return "javascript:" + encodeURI(script.replace(/\n/g, ""));
}
function renderBabylistImport() {
  const link = $("babylistBookmarklet");
  const code = $("babylistBookmarkletCode");
  if (!link || !code) return;
  const href = babylistBookmarkletCode();
  link.setAttribute("href", href);
  code.value = href;
}
let babylistPastePreviewedFor = "";
async function babylistPasteAction(previewOnly) {
  const resultsEl = $("babylistImportResults");
  const paste = $("babylistPaste").value;
  resultsEl.hidden = false;
  if (!paste.trim()) {
    resultsEl.innerHTML = "<p>Paste your copied Babylist registry page first.</p>";
    return;
  }
  if (localMode || isLocalHost) {
    resultsEl.innerHTML = "<p><strong>Paste import needs the deployed Netlify site</strong> — local preview has no server to import into.</p>";
    return;
  }
  const doPreview = previewOnly || babylistPastePreviewedFor !== paste;
  const btn = $(doPreview ? "babylistPastePreviewBtn" : "babylistPasteImportBtn");
  btn.disabled = true;
  resultsEl.innerHTML = doPreview ? "<p>Reading paste…</p>" : "<p>Importing…</p>";
  try {
    if (!doPreview && !(await saveAdmin({ quiet: true }))) {
      resultsEl.innerHTML = "<p>Fix the registry links above, then import again.</p>";
      return;
    }
    const data = await api("/admin/import-babylist", {
      method: "POST", admin: true,
      body: JSON.stringify({ paste, preview: doPreview }),
    });
    if (doPreview) {
      babylistPastePreviewedFor = data.count ? paste : "";
      resultsEl.innerHTML = data.count
        ? `<p>Found <strong>${data.count} item${data.count === 1 ? "" : "s"}</strong> in the paste:</p>` +
          data.items.map((it) => `<p>• ${esc(it.name)}${it.price != null ? ` — $${Number(it.price).toFixed(2)}` : ""}${it.qtyNeeded > 1 ? ` × ${it.qtyNeeded}` : ""}</p>`).join("") +
          `<p>Press <strong>Import pasted items</strong> to confirm. This replaces your previously imported Babylist items.</p>`
        : "<p>⚠️ No Babylist items found in that paste — nothing was changed. Copy the whole registry page (items visible) and try again.</p>";
      return;
    }
    state = data.state;
    dirty = false;
    editorsStale = true;
    babylistPastePreviewedFor = "";
    render();
    $("babylistImportResults").hidden = false;
    $("babylistImportResults").innerHTML =
      `<p>✅ Imported <strong>${data.count} Babylist item${data.count === 1 ? "" : "s"}</strong> ` +
      `(${data.added} new, ${data.updated} updated${data.removed ? `, ${data.removed} removed` : ""}` +
      `${data.keptPurchased ? `, ${data.keptPurchased} purchased kept` : ""}).</p>`;
    toast("Babylist items imported ✓");
  } catch (err) {
    resultsEl.innerHTML = `<p>⚠️ Import failed: ${esc(err.message)} Existing items were left untouched.</p>`;
  } finally {
    btn.disabled = false;
  }
}

/* ---------- buy popup ---------- */
function openBuy(itemId) {
  const item = curList().items.find((it) => it.id === itemId);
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
  $("buyReminder").textContent = (listText(curList()).buyInstructions || defaultText(curList().id).buyInstructions)
    .replaceAll("{item}", item.name);
  $("buyName").value = "";
  $("buyError").hidden = true;
  const left = remaining(item);
  $("buyQty").innerHTML = Array.from({ length: left }, (_, i) =>
    `<option value="${i + 1}">${i + 1}</option>`).join("");
  const openLink = $("buyOpenLink");
  if (link) {
    openLink.href = link;
    openLink.textContent = "Open the link";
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
      const list = full.lists.find((l) => l.id === currentListId);
      const item = list.items.find((it) => it.id === buyItemId);
      const bought = list.purchases.filter((p) => p.itemId === buyItemId)
        .reduce((sum, p) => sum + p.qty, 0);
      if (!item || qty > item.qtyNeeded - bought) throw new Error("That quantity is no longer needed.");
      list.purchases.push({
        id: "p-" + Date.now().toString(36), itemId: buyItemId, name, qty,
        createdAt: new Date().toISOString(),
      });
      localSave(full);
      state = publicView(full);
    } else {
      const data = await api("/purchase", {
        method: "POST",
        body: JSON.stringify({ listId: currentListId, itemId: buyItemId, name, qty }),
      });
      let draft = null;
      if (canEdit() && dirty) {
        collectAdminEdits();
        draft = { name: curList().name, text: curList().text, registries: curList().registries, items: curList().items };
      }
      state = data.state;
      if (isAdmin) {
        await loadState();
        if (draft) {
          const target = state.lists.find((l) => l.id === adminListId);
          target.name = draft.name; target.text = draft.text; target.registries = draft.registries; target.items = draft.items;
        }
      }
    }
    closeBuy();
    render();
    toast((listText(curList()).thankYou || defaultText(curList().id).thankYou).replaceAll("{name}", name));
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
      const data = await api("/admin/verify", { method: "POST", headers: { "x-admin-password": password } });
      adminPassword = password;
      adminListId = data.adminListId || "list1";
      localMode = false;
      return true;
    } catch (err) {
      if (!isLocalHost) throw err;
      if (/wrong admin password|not set up/i.test(err.message)) throw err;
      if (!LOCAL_ADMIN_PASSWORDS[password]) {
        throw new Error("Wrong password. (Local preview: admin = List 1, admin2 = List 2)");
      }
      localMode = true;
      $("localBanner").hidden = false;
      adminPassword = password;
      adminListId = LOCAL_ADMIN_PASSWORDS[password];
      return true;
    }
  }
  const data = await api("/admin/verify", { method: "POST", headers: { "x-admin-password": password } });
  adminPassword = password;
  adminListId = data.adminListId || "list1";
  return true;
}
async function enterAdmin(password) {
  await tryAdminLogin(password);
  isAdmin = true;
  if (adminListId) currentListId = adminListId; // land on your own list
  sessionStorage.setItem("registry-admin-password", adminPassword);
  $("loginModal").hidden = true;
  await loadState();
  toast("Admin mode on for your list. Guests never see this view.");
}
function exitAdmin() {
  isAdmin = false;
  adminListId = null;
  adminPassword = "";
  dirty = false;
  sessionStorage.removeItem("registry-admin-password");
  if (location.hash === "#admin") history.replaceState(null, "", location.pathname);
  loadState().catch(showLoadError);
}

/* ---------- item editor ---------- */
function openItemEditor(itemId) {
  editingItemId = itemId || null;
  const item = itemId ? curList().items.find((it) => it.id === itemId) : null;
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
    const item = curList().items.find((it) => it.id === editingItemId);
    // A renamed synced item keeps the admin's title across re-syncs.
    if (item && name !== item.name) fields.nameManual = true;
    else if (item) fields.nameManual = Boolean(item.nameManual);
    Object.assign(item, fields);
  } else {
    fields.nameManual = true;
    curList().items.push({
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
    const tab = event.target.closest("[data-list-tab]");
    if (tab) return switchList(tab.getAttribute("data-list-tab"));
    const buy = event.target.closest("[data-buy]");
    if (buy) return openBuy(buy.getAttribute("data-buy"));
    const edit = event.target.closest("[data-edit]");
    if (edit) return openItemEditor(edit.getAttribute("data-edit"));
    const del = event.target.closest("[data-delete]");
    if (del) {
      const item = curList().items.find((it) => it.id === del.getAttribute("data-delete"));
      if (item && confirm(`Delete "${item.name}" from the list?`)) {
        curList().items = curList().items.filter((it) => it.id !== item.id);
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
          const list = full.lists.find((l) => l.id === adminListId);
          list.purchases = list.purchases.filter((p) => p.id !== purchaseId);
          localSave(full);
          state = publicView(full);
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
      if (!canEdit()) switchList(adminListId);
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

  ["metaListName", "metaTitle", "metaDue", "metaShower",
   "textTabSubtext", "textSubtitle", "textWelcome", "textShowerDetails", "textBuyInstructions",
   "textThankYou", "textEmptyMessage", "textFooter"].forEach((id) => {
    $(id).addEventListener("input", markDirty);
  });
  $("registryEditors").addEventListener("input", markDirty);
  $("babylistBookmarklet").addEventListener("click", (e) => {
    e.preventDefault();
    toast("Drag that button to your bookmarks bar, then click it on your Babylist registry page.");
  });
  $("copyBookmarkletBtn").addEventListener("click", async () => {
    const code = $("babylistBookmarkletCode");
    try {
      await navigator.clipboard.writeText(code.value);
      toast("Bookmarklet code copied ✓");
    } catch (err) {
      code.select();
      toast("Copy the selected bookmarklet code.");
    }
  });
  $("babylistPastePreviewBtn").addEventListener("click", () => babylistPasteAction(true));
  $("babylistPasteImportBtn").addEventListener("click", () => babylistPasteAction(false));
  $("babylistPaste").addEventListener("input", () => { babylistPastePreviewedFor = ""; });
  $("imageEditors").addEventListener("change", (e) => {
    const input = e.target.closest("[data-image-upload]");
    if (input && input.files && input.files[0]) uploadImage(input.getAttribute("data-image-upload"), input.files[0]);
  });
  $("imageEditors").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-image-remove]");
    if (btn) removeImage(btn.getAttribute("data-image-remove"));
  });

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
