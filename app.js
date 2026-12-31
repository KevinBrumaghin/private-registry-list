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
  if (/^https?:\/\//i.test(url)) return url;
  // Item photos cropped from Babylist screenshots are stored on this
  // site and served from /api/item-image/<list>/<item-id>.
  if (/^\/api\/item-image\/(list1|list2)\/[A-Za-z0-9_-]+(\?v=[A-Za-z0-9_-]+)?$/.test(url)) return url;
  // Localhost preview keeps cropped photos as data URLs.
  if (isLocalHost && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url)) return url;
  return "";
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
  $("registryEditors").innerHTML = curList().registries.map((r) => `
    <div class="registry-editor">
      <h4>${esc(r.name)}</h4>
      ${r.id === "babylist" ? `
      <label>Babylist guest list link (where buy buttons send people)
        <input type="url" data-registry-guest-url="babylist" value="${esc(r.guestUrl || r.url || "")}"
               placeholder="https://my.babylist.com/…">
        <span class="sync-meta">Paste the Share link (my.babylist.com/&lt;name&gt;). Babylist blocks Sync, so Babylist items are added from screenshots in the section below — this link is just where guests go to buy.</span>
      </label>` : `
      <label>${esc(r.name)} sync link (items are pulled from here)
        <input type="url" data-registry-url="${esc(r.id)}" value="${esc(r.url || "")}"
               placeholder="https://… public ${esc(r.name)} registry URL">
        <span class="sync-meta">The public/shareable registry page Sync reads items from.${r.id === "target" ? " For Target, the Share link works in both boxes — either target.com/gift-registry/gift/<name> or …/giftgiver?registryId=…. Sync pulls Target items through Target\u2019s registry API (the page itself is a JS shell with no items in it)." : ""}</span>
      </label>
      <label>${esc(r.name)} guest list link (where buy buttons send people)
        <input type="url" data-registry-guest-url="${esc(r.id)}" value="${esc(r.guestUrl || "")}"
               placeholder="https://… direct guest-view list URL">
        <span class="sync-meta">Use the Share link from ${esc(r.name)} — the direct list guests land on to add to cart, not the registry home/manage page. Leave blank to use the sync link.</span>
      </label>`}
      <span class="sync-meta">${r.lastSyncedAt
        ? `Last synced ${esc(new Date(r.lastSyncedAt).toLocaleString())}${r.lastSyncCount != null ? ` · ${r.lastSyncCount} items` : ""}`
        : "Not synced yet"}${r.lastSyncError ? `<br><span class="sync-error">Last sync: ${esc(r.lastSyncError)}</span>` : ""}</span>
    </div>`).join("");
  renderNyxImportButton();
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
    // Babylist has one link box (guest); keep url mirrored for buy routing.
    if (reg && reg.id === "babylist") reg.url = reg.guestUrl;
  });
}

async function saveAdmin(options = {}) {
  if (saving) return false; // one save at a time — overlapping saves race
  collectAdminEdits();
  const STORE_DOMAINS = { babylist: "babylist.com", amazon: "amazon.com", target: "target.com", walmart: "walmart.com" };
  for (const r of curList().registries) {
    if (r.url && !/^https?:\/\//i.test(r.url)) {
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

/* ---------- Babylist screenshot import (the ONE Babylist path) ----------
   Babylist bot-blocks server fetches (403 even for public lists), the
   bookmarklet died on CSP/mobile, and item names/prices aren't copyable
   for paste. Screenshots always work: the admin screenshots their
   Babylist list on their phone, uploads here, and Tesseract.js OCR
   (loaded from CDN only when needed, runs on-device — screenshots never
   leave the browser) reads names/prices into editable rows. The admin
   confirms/corrects rows before anything imports. */
// BEGIN OCR PARSER (extracted by tests)
// Lines may carry OCR bounding boxes ({text, bbox:{x0,y0,x1,y1}} in
// screenshot pixels); each found item keeps the union box of its text
// lines as _bbox so the product photo next to/above the text can be
// cropped from the same screenshot.
function parseBabylistOcrLines(inputLines) {
  const JUNK = /^(i purchased this|purchased this|add to cart|add to registry|buy now|view( item| details)?|reserve( gift)?|group gift|cash fund|most wanted|still needed|quantity|qty|share|print|filter|sort( by)?|all gifts|gift list|registry|baby registry|babylist|babylist shop|amazon|target|walmart|etsy|feeding|diapering|diapers( &| and)? wipes|clothing|nursery|gear|bath( &| and)? health|toys( &| and)? books|sleep|essentials|health|play|strollers( &| and)? car seats|home|search|sign in|log in|menu|back|done|next|see all|view all|gift tracker|checklist)$/i;
  const found = [];
  let candidate = null;
  let lastJunkBox = null; // brand line above a title (e.g. "Babylist")
  const flush = () => {
    if (candidate && candidate.name && candidate.price !== null) found.push(candidate);
    candidate = null;
  };
  const touch = (bbox) => {
    if (!candidate || !bbox) return;
    // Text column left edge: OCR sometimes merges packaging text inside
    // the photo into a title line, stretching its box left into the
    // photo. The rightmost title-line left edge is the real column.
    candidate._left = Math.max(candidate._left || 0, bbox.x0);
    const b = candidate._bbox;
    candidate._bbox = b ? {
      x0: Math.min(b.x0, bbox.x0), y0: Math.min(b.y0, bbox.y0),
      x1: Math.max(b.x1, bbox.x1), y1: Math.max(b.y1, bbox.y1),
    } : { ...bbox };
  };
  for (const inputLine of Array.isArray(inputLines) ? inputLines : []) {
    const rawLine = typeof inputLine === "string" ? inputLine : (inputLine && inputLine.text) || "";
    const bbox = inputLine && typeof inputLine === "object" ? inputLine.bbox : null;
    let line = rawLine.replace(/\s+/g, " ").trim().replace(/^[-•*|]+\s*/, "").replace(/[|]+$/, "").trim();
    if (!line) continue;
    if (/^(all\s+)?purchased(\s+gifts)?$/i.test(line)) break;
    if (/^i purchased this$/i.test(line)) { flush(); continue; }
    // Page header / meta lines from the screenshot.
    if (/baby registry|registry at babylist/i.test(line)) continue;
    if (/['’]s$/i.test(line) && line.split(" ").length <= 6) continue; // "Alexis and Kevin Brumaghin's" header line
    if (/^(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2},?\s+\d{4}$/i.test(line)) continue;
    if (/^[A-Z][a-z]+(?: [A-Z][a-z]+)?, [A-Z]{2}$/.test(line)) continue; // "Brewster, NY"
    if (/^\d+\s+(items?|gifts?|days?)\b/i.test(line)) continue;
    const needs = line.match(/(?:still\s+)?needs?\s*:?\s*(\d{1,2})\b/i);
    const prices = [...line.matchAll(/\$\s?(\d{1,4}(?:,\d{3})*(?:\.\d{2})?)/g)];
    if (needs && line.length < 40 && !prices.length) {
      if (candidate) { candidate.qtyNeeded = Number(needs[1]); }
      continue;
    }
    if (prices.length) {
      const before = line.slice(0, prices[0].index).replace(/[\s:·|-]+$/, "").trim();
      if (!candidate && before && !JUNK.test(before)) {
        candidate = { name: before, price: null, qtyNeeded: 1, url: "", image: "" };
        if (lastJunkBox && bbox && bbox.y0 - lastJunkBox.y1 < 160) candidate._left = lastJunkBox.x0;
      }
      if (candidate && candidate.price === null) {
        candidate.price = Number(prices[0][1].replace(/,/g, ""));
        if (needs) candidate.qtyNeeded = Number(needs[1]);
      }
      // A second price on the card is the "was" price — ignore it.
      continue;
    }
    if (JUNK.test(line) || line.length < 3 || !/[a-z]/i.test(line)) {
      if (bbox && JUNK.test(line)) lastJunkBox = bbox;
      continue;
    }
    if (/^(needs?|purchased|quantity|was|now|sale|save)\b/i.test(line)) continue;
    if (/^\$/.test(line)) continue;
    // Title line. After a priced card this starts the next card; before
    // the price it may be brand + title lines, so join them.
    if (candidate && candidate.price !== null) flush();
    if (!candidate) {
      candidate = { name: line, price: null, qtyNeeded: 1, url: "", image: "" };
      if (lastJunkBox && bbox && bbox.y0 - lastJunkBox.y1 < 160) candidate._left = lastJunkBox.x0;
      touch(bbox);
    } else if ((candidate.name + " " + line).length <= 140) {
      candidate.name = candidate.name + " " + line;
      touch(bbox);
    }
  }
  flush();
  // Dedupe (overlapping screenshots repeat cards), keep first.
  const seen = new Set();
  return found.filter((it) => {
    const key = it.name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 200);
}
// END OCR PARSER
function parseBabylistOcrText(text) {
  return parseBabylistOcrLines(String(text || "").split(/\r?\n/));
}

/* Product-photo regions in a screenshot: solid blocks of non-white
   pixels (a photo or its placeholder tile). Text strokes and the wide
   "I purchased this" buttons are filtered out by shape. Works on the
   original screenshot canvas; returns boxes in screenshot pixels. */
function findPhotoRegions(canvas) {
  const W = canvas.width, H = canvas.height;
  if (!W || !H) return [];
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  let data;
  try { data = ctx.getImageData(0, 0, W, H).data; } catch (e) { return []; }
  const CELL = Math.max(6, Math.round(W / 140));
  const cols = Math.ceil(W / CELL), rows = Math.ceil(H / CELL);
  const filled = new Uint8Array(cols * rows);
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      let nonWhite = 0, total = 0;
      for (let y = cy * CELL; y < Math.min(H, (cy + 1) * CELL); y += 2) {
        for (let x = cx * CELL; x < Math.min(W, (cx + 1) * CELL); x += 2) {
          const i = (y * W + x) * 4;
          total++;
          // Near-white / page background doesn't count; product photos
          // and their tiles are visibly darker or more saturated.
          if (data[i] < 238 || data[i + 1] < 238 || data[i + 2] < 232) nonWhite++;
        }
      }
      if (total && nonWhite / total > 0.55) filled[cy * cols + cx] = 1;
    }
  }
  const seen = new Uint8Array(cols * rows);
  const regions = [];
  for (let start = 0; start < filled.length; start++) {
    if (!filled[start] || seen[start]) continue;
    const stack = [start];
    seen[start] = 1;
    let minCx = cols, maxCx = 0, minCy = rows, maxCy = 0, cells = 0;
    while (stack.length) {
      const cur = stack.pop();
      const cx = cur % cols, cy = Math.floor(cur / cols);
      cells++;
      if (cx < minCx) minCx = cx;
      if (cx > maxCx) maxCx = cx;
      if (cy < minCy) minCy = cy;
      if (cy > maxCy) maxCy = cy;
      for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
        const n = ny * cols + nx;
        if (filled[n] && !seen[n]) { seen[n] = 1; stack.push(n); }
      }
    }
    const box = {
      x0: minCx * CELL, y0: minCy * CELL,
      x1: Math.min(W, (maxCx + 1) * CELL), y1: Math.min(H, (maxCy + 1) * CELL),
    };
    const w = box.x1 - box.x0, h = box.y1 - box.y0;
    const fillRatio = cells / Math.max(1, (maxCx - minCx + 1) * (maxCy - minCy + 1));
    // A product photo: solid, roughly square-ish, not a full-width
    // button/banner and not a thin text line.
    if (w >= W * 0.12 && h >= W * 0.12 && w <= W * 0.72 &&
        h / w >= 0.45 && h / w <= 2.2 && fillRatio >= 0.62) {
      regions.push(box);
    }
  }
  return regions;
}
// Nearest photo region for an item's text box: left of the text (list
// layout) or above it (grid layout), with sensible overlap. Each region
// is used at most once across rows from the same screenshot.
function matchPhotoRegion(textBox, regions, used) {
  if (!textBox) return null;
  let best = null, bestScore = Infinity;
  regions.forEach((r, i) => {
    if (used.has(i)) return;
    const vOverlap = Math.min(r.y1, textBox.y1) - Math.max(r.y0, textBox.y0);
    const hOverlap = Math.min(r.x1, textBox.x1) - Math.max(r.x0, textBox.x0);
    let score = null;
    if (r.x1 <= textBox.x0 + 8 && vOverlap > (r.y1 - r.y0) * 0.3) {
      score = (textBox.x0 - r.x1) + Math.abs((r.y0 + r.y1) / 2 - (textBox.y0 + textBox.y1) / 2) * 0.5;
    } else if (r.y1 <= textBox.y0 + 8 && hOverlap > (r.x1 - r.x0) * 0.3) {
      score = (textBox.y0 - r.y1) + Math.abs((r.x0 + r.x1) / 2 - (textBox.x0 + textBox.x1) / 2) * 0.5;
    }
    if (score !== null && score < bestScore) { bestScore = score; best = i; }
  });
  if (best === null) return null;
  used.add(best);
  return regions[best];
}
// Fallback when no solid photo block is detected — white-background
// product photos (very common on Babylist) are mostly white, so region
// detection misses them. Babylist cards put the photo in a tile left of
// the text (list layout) or above it (grid layout); crop that tile area
// geometrically, but only keep it if it actually contains picture
// content (not blank page, not the green button).
function geometricPhotoBox(canvas, textBox, nextTextTop) {
  const W = canvas.width, H = canvas.height;
  let box = null;
  if (textBox.x0 > W * 0.18) {
    const x1 = textBox.x0 - W * 0.02;
    const x0 = Math.max(W * 0.02, x1 - W * 0.26);
    const w = x1 - x0;
    const y0 = Math.max(0, textBox.y0 - w * 0.12);
    box = { x0, y0, x1, y1: Math.min(H, y0 + w * 1.02) };
  } else if (textBox.y0 > W * 0.2) {
    const w = Math.min(W * 0.62, Math.max(textBox.x1 - textBox.x0, W * 0.4));
    const cx = (textBox.x0 + textBox.x1) / 2;
    const y1 = textBox.y0 - W * 0.015;
    box = {
      x0: Math.max(0, cx - w / 2), x1: Math.min(W, cx + w / 2),
      y0: Math.max(0, y1 - w * 0.85), y1,
    };
  }
  if (!box) return null;
  if (nextTextTop && box.y1 > nextTextTop - 8) box.y1 = nextTextTop - 8;
  if (box.x1 - box.x0 < 40 || box.y1 - box.y0 < 40) return null;
  // Content check: enough non-white pixels, not dominated by one flat
  // button color.
  try {
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const data = ctx.getImageData(
      Math.floor(box.x0), Math.floor(box.y0),
      Math.floor(box.x1 - box.x0), Math.floor(box.y1 - box.y0)).data;
    let nonWhite = 0, total = 0;
    const colors = new Map();
    for (let i = 0; i < data.length; i += 16) {
      total++;
      if (data[i] < 242 || data[i + 1] < 242 || data[i + 2] < 238) {
        nonWhite++;
        const key = (data[i] >> 5) + "," + (data[i + 1] >> 5) + "," + (data[i + 2] >> 5);
        colors.set(key, (colors.get(key) || 0) + 1);
      }
    }
    if (!total || nonWhite / total < 0.03) return null;
    const dominant = Math.max(0, ...colors.values());
    if (nonWhite && dominant / nonWhite > 0.92) return null;
  } catch (e) {
    return null;
  }
  return box;
}
// Crop a photo region to a small JPEG data URL (max 400px) for import.
function cropPhotoDataUrl(canvas, box) {
  try {
    const pad = Math.round((box.x1 - box.x0) * 0.02);
    const x = Math.max(0, box.x0 - pad), y = Math.max(0, box.y0 - pad);
    const w = Math.min(canvas.width - x, box.x1 - box.x0 + pad * 2);
    const h = Math.min(canvas.height - y, box.y1 - box.y0 + pad * 2);
    if (w < 24 || h < 24) return "";
    const scale = Math.min(1, 400 / Math.max(w, h));
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(w * scale));
    out.height = Math.max(1, Math.round(h * scale));
    const ctx = out.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(canvas, x, y, w, h, 0, 0, out.width, out.height);
    const url = out.toDataURL("image/jpeg", 0.82);
    return url.length <= 260000 ? url : "";
  } catch (e) {
    return "";
  }
}

let babylistShotRows = [];
function renderBabylistShotRows() {
  const el = $("babylistShotRows");
  if (!el) return;
  el.innerHTML = babylistShotRows.map((row, i) => `
    <div class="shot-row">
      <div class="shot-photo">
        ${row.imageData
          ? `<img src="${esc(row.imageData)}" alt="Item photo from screenshot">`
          : row.image
            ? `<img src="${esc(row.image)}" alt="" onerror="this.remove()">`
            : `<span>No photo</span>`}
        <div class="shot-photo-actions">
          <label class="btn btn-ghost btn-small">${row.imageData ? "Replace photo" : "Add photo"}
            <input type="file" accept="image/*" data-shot-photo="${i}" hidden>
          </label>
          ${row.imageData ? `<button class="btn btn-ghost btn-small" type="button" data-shot-photo-remove="${i}">Remove</button>` : ""}
        </div>
      </div>
      <label>Item name
        <input type="text" data-shot="${i}" data-field="name" value="${esc(row.name)}" maxlength="160">
      </label>
      <label>Price $
        <input type="number" data-shot="${i}" data-field="price" value="${row.price == null ? "" : esc(row.price)}" min="0" step="0.01">
      </label>
      <label>Qty
        <input type="number" data-shot="${i}" data-field="qtyNeeded" value="${esc(row.qtyNeeded || 1)}" min="1" max="99" step="1">
      </label>
      <button class="btn btn-ghost btn-small" type="button" data-shot-remove="${i}" aria-label="Remove row">✕</button>
      <div class="shot-links">
        <label>Item link (optional)
          <input type="url" data-shot="${i}" data-field="url" value="${esc(row.url || "")}" placeholder="Blank = your Babylist list link">
        </label>
        <label>Image link (optional)
          <input type="url" data-shot="${i}" data-field="image" value="${esc(row.image || "")}" placeholder="https://…">
        </label>
      </div>
    </div>`).join("");
  $("babylistImportBtn").disabled = babylistShotRows.length === 0;
}
function collectBabylistShotRows() {
  document.querySelectorAll("[data-shot]").forEach((input) => {
    const row = babylistShotRows[Number(input.getAttribute("data-shot"))];
    if (!row) return;
    const field = input.getAttribute("data-field");
    row[field] = field === "price" || field === "qtyNeeded"
      ? (input.value === "" ? null : Number(input.value))
      : input.value.trim();
  });
  return babylistShotRows.filter((r) => r.name && r.name.trim());
}
let tesseractLoad = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractLoad) {
    tesseractLoad = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
      script.onload = () => window.Tesseract ? resolve(window.Tesseract) : reject(new Error("reader failed to load"));
      script.onerror = () => reject(new Error("reader failed to download — check your connection and try again"));
      document.head.appendChild(script);
    });
  }
  return tesseractLoad;
}
// Upscale + grayscale: OCR reads phone screenshots far better this way.
// Also keep the original-color canvas so product photos can be cropped
// from the screenshot (OCR line boxes are scaled back to original pixels).
async function prepareShotForOcr(file) {
  try {
    const bitmap = await createImageBitmap(file);
    const original = document.createElement("canvas");
    original.width = bitmap.width;
    original.height = bitmap.height;
    original.getContext("2d").drawImage(bitmap, 0, 0);
    const scale = Math.min(2, Math.max(1, 1500 / bitmap.width));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d");
    ctx.filter = "grayscale(1) contrast(1.15)";
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return { ocr: canvas, original, scale };
  } catch (e) {
    return { ocr: file, original: null, scale: 1 }; // OCR the original
  }
}
// OCR lines with bounding boxes (Tesseract blocks), in OCR-canvas pixels.
function ocrLinesWithBoxes(data) {
  const lines = [];
  for (const block of (data && data.blocks) || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        if (line.text && line.text.trim() && line.bbox) {
          lines.push({ text: line.text, bbox: line.bbox });
        }
      }
    }
  }
  // Drop tiny text printed inside product photos (packaging labels) —
  // it otherwise garbles item names. Real card text is far larger.
  const heights = lines.map((l) => l.bbox.y1 - l.bbox.y0).sort((a, b) => a - b);
  if (heights.length >= 4) {
    const median = heights[Math.floor(heights.length / 2)];
    return lines.filter((l) =>
      (l.bbox.y1 - l.bbox.y0) >= median * 0.45 || /\$\s?\d/.test(l.text));
  }
  return lines;
}
async function readBabylistScreenshots() {
  const resultsEl = $("babylistImportResults");
  const files = [...($("babylistShots").files || [])];
  resultsEl.hidden = false;
  if (!files.length) {
    resultsEl.innerHTML = "<p>Choose your Babylist screenshot(s) first — screenshot your Babylist list on your phone, then upload them here.</p>";
    return;
  }
  const btn = $("babylistReadBtn");
  btn.disabled = true;
  try {
    resultsEl.innerHTML = "<p>Loading the screenshot reader… (first time only)</p>";
    const Tesseract = await loadTesseract();
    const worker = await Tesseract.createWorker("eng", 1, {
      logger: (m) => {
        if (m.status === "recognizing text") {
          resultsEl.innerHTML = `<p>Reading screenshots… ${Math.round(m.progress * 100)}%</p>`;
        }
      },
    });
    const all = [];
    try {
      for (let i = 0; i < files.length; i++) {
        resultsEl.innerHTML = `<p>Reading screenshot ${i + 1} of ${files.length}…</p>`;
        const shot = await prepareShotForOcr(files[i]);
        const { data } = await worker.recognize(shot.ocr, {}, { text: true, blocks: true });
        const lines = ocrLinesWithBoxes(data);
        const items = lines.length
          ? parseBabylistOcrLines(lines)
          : parseBabylistOcrText(data.text);
        // Crop each item's product photo from the screenshot. A row
        // whose photo can't be found imports without one — never blocks.
        if (shot.original) {
          const regions = findPhotoRegions(shot.original);
          const used = new Set();
          items.forEach((item, idx) => {
            if (!item._bbox) return;
            const textBox = {
              x0: (item._left || item._bbox.x0) / shot.scale, y0: item._bbox.y0 / shot.scale,
              x1: item._bbox.x1 / shot.scale, y1: item._bbox.y1 / shot.scale,
            };
            const next = items[idx + 1];
            const nextTextTop = next && next._bbox ? next._bbox.y0 / shot.scale : null;
            const region = matchPhotoRegion(textBox, regions, used) ||
              geometricPhotoBox(shot.original, textBox, nextTextTop);
            if (region) item.imageData = cropPhotoDataUrl(shot.original, region);
          });
        }
        for (const item of items) { delete item._bbox; delete item._left; }
        all.push(...items);
      }
    } finally {
      await worker.terminate();
    }
    const seen = new Set();
    babylistShotRows = all.filter((it) => {
      const key = it.name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    renderBabylistShotRows();
    resultsEl.innerHTML = babylistShotRows.length
      ? `<p>Found <strong>${babylistShotRows.length} item${babylistShotRows.length === 1 ? "" : "s"}</strong>. Check each row below, fix anything misread, then press <strong>Import these Babylist items</strong>.</p>`
      : "<p>⚠️ No items could be read from those screenshots — nothing was changed. Make sure the item names and prices are clearly visible (zoom in on Babylist before screenshotting helps), or use <strong>+ Add a row</strong> and type the item in.</p>";
  } catch (err) {
    resultsEl.innerHTML = `<p>⚠️ Reading failed: ${esc(err.message)}. Nothing was changed — try again, or use <strong>+ Add a row</strong>.</p>`;
  } finally {
    btn.disabled = false;
  }
}
async function importBabylistShotRows() {
  const resultsEl = $("babylistImportResults");
  const rows = collectBabylistShotRows();
  resultsEl.hidden = false;
  if (!rows.length) {
    resultsEl.innerHTML = "<p>No rows to import — read screenshots first, or add a row.</p>";
    return;
  }
  const items = rows.map((r) => ({
    name: r.name, price: r.price, qtyNeeded: r.qtyNeeded || 1,
    url: r.url || "", image: r.image || "",
    // Cropped screenshot photo (small JPEG data URL); the server stores
    // it and serves it back as the item's thumbnail. A typed image link
    // wins over the crop.
    imageData: r.image ? "" : (r.imageData || ""),
    preserveTitle: true,
  }));
  const btn = $("babylistImportBtn");
  btn.disabled = true;
  try {
    if (localMode) {
      // Local preview: same merge rules, applied to this browser's copy.
      const purchasedIds = new Set((curList().purchases || []).map((p) => p.itemId));
      const kept = curList().items.filter((it) =>
        it.store !== "babylist" || it.source !== "imported" || purchasedIds.has(it.id));
      const guest = (registryFor("babylist") || {}).guestUrl || "";
      curList().items = kept.concat(items.map((it, i) => ({
        id: `bl-shot-${Date.now().toString(36)}-${i}`, name: it.name, store: "babylist",
        category: "Other", categoryManual: false, priority: "medium",
        qtyNeeded: it.qtyNeeded, price: it.price, url: it.url || guest,
        buyUrl: "", image: it.image || it.imageData || "", note: "", source: "imported",
      })));
      if (!(await saveAdmin({ quiet: true }))) throw new Error("could not save");
    } else {
      if (!(await saveAdmin({ quiet: true }))) {
        resultsEl.innerHTML = "<p>Fix the registry links above, then import again.</p>";
        return;
      }
      const data = await api("/admin/import-babylist", {
        method: "POST", admin: true, body: JSON.stringify({ items }),
      });
      state = data.state;
      dirty = false;
      editorsStale = true;
      render();
      $("babylistImportResults").hidden = false;
      $("babylistImportResults").innerHTML =
        `<p>✅ Imported <strong>${data.count} Babylist item${data.count === 1 ? "" : "s"}</strong> ` +
        `(${data.added} new, ${data.updated} updated${data.removed ? `, ${data.removed} removed` : ""}` +
        `${data.keptPurchased ? `, ${data.keptPurchased} purchased kept` : ""}).</p>`;
      babylistShotRows = [];
      renderBabylistShotRows();
      toast("Babylist items imported ✓");
      return;
    }
    babylistShotRows = [];
    renderBabylistShotRows();
    resultsEl.innerHTML = `<p>✅ Imported <strong>${items.length} Babylist item${items.length === 1 ? "" : "s"}</strong> (local preview).</p>`;
    toast("Babylist items imported ✓");
  } catch (err) {
    resultsEl.innerHTML = `<p>⚠️ Import failed: ${esc(err.message)}. Existing items were left untouched.</p>`;
  } finally {
    btn.disabled = babylistShotRows.length === 0;
  }
}

/* ---------- Nyx Babylist import link ----------
   Nyx's browser can read a public Babylist registry even though the
   server can't, so Nyx can hand an admin a link carrying the items:
     <site>/#babylist-import=<base64url JSON>
     { v: 1, store: "babylist",
       items: [{ name, price, qty, image, url, category }] }
   Opening it shows a confirmation listing the items; nothing imports
   until the admin enters their password (which picks their list —
   isolation preserved) and presses Import. The payload is stripped
   from the address bar immediately. Screenshot import stays the
   visible admin method; this is invisible unless a link is opened. */
const IMPORT_LINK_MAX_CHARS = 60000;
const IMPORT_LINK_MAX_ITEMS = 200;
let pendingImportLink = null; // { items } or { error }

function importLinkHttpsUrl(value, field) {
  if (value == null || value === "") return "";
  if (typeof value !== "string" || value.length > 2000) {
    throw new Error(`an item ${field} link is invalid`);
  }
  let parsed;
  try { parsed = new URL(value.trim()); } catch { throw new Error(`an item ${field} link is invalid`); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
      !parsed.hostname.includes(".")) {
    throw new Error(`an item ${field} link must be a plain https:// link`);
  }
  return parsed.toString();
}
function decodeBabylistImportLink(encoded) {
  if (!encoded || encoded.length > IMPORT_LINK_MAX_CHARS ||
      !/^[A-Za-z0-9_-]+={0,2}$/.test(encoded)) {
    throw new Error("the link data is missing or too large");
  }
  let json;
  try {
    const b64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch { throw new Error("the link data could not be read"); }
  let payload;
  try { payload = JSON.parse(json); } catch { throw new Error("the link data could not be read"); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      payload.v !== 1 || payload.store !== "babylist") {
    throw new Error("the link does not contain a valid Babylist item list");
  }
  return validateBabylistImportItems(payload.items);
}
// Shared by the import link and the one-tap Nyx button payload
// (nyx-babylist-import.js). Throws with a plain-language reason.
function validateBabylistImportItems(rawItems) {
  if (!Array.isArray(rawItems) ||
      rawItems.length < 1 || rawItems.length > IMPORT_LINK_MAX_ITEMS) {
    throw new Error("the link does not contain a valid Babylist item list");
  }
  return rawItems.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("an item in the link is invalid");
    }
    const name = typeof raw.name === "string"
      ? raw.name.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
      : "";
    if (!name || name.length > 160) throw new Error("an item name in the link is invalid");
    let price = null;
    if (raw.price != null && raw.price !== "") {
      price = Number(raw.price);
      if (!Number.isFinite(price) || price < 0 || price > 100000) {
        throw new Error("an item price in the link is invalid");
      }
      price = Math.round(price * 100) / 100;
    }
    const qtyRaw = raw.qty ?? raw.qtyNeeded ?? 1;
    const qty = Number(qtyRaw);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
      throw new Error("an item quantity in the link is invalid");
    }
    const category = typeof raw.category === "string"
      ? canonicalCategory(raw.category.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 60))
      : "Other";
    return {
      name, price, qtyNeeded: qty, category,
      url: importLinkHttpsUrl(raw.url, "item"),
      image: importLinkHttpsUrl(raw.image, "image"),
      preserveTitle: true,
    };
  });
}
// Capture + strip the payload before anything renders, so it never
// lingers in the address bar, history, or a shared screenshot.
function captureBabylistImportLink() {
  const match = location.hash.match(/^#babylist-import=(.+)$/);
  if (!match) return;
  history.replaceState(null, "", location.pathname + location.search);
  try {
    pendingImportLink = { items: decodeBabylistImportLink(match[1]) };
  } catch (err) {
    pendingImportLink = { error: err.message };
  }
}
function showBabylistImportLink() {
  if (!pendingImportLink) return;
  const body = $("importLinkBody");
  const errorEl = $("importLinkError");
  errorEl.hidden = true;
  $("importLinkPassword").value = "";
  if (pendingImportLink.error) {
    $("importLinkTitle").textContent = "That import link didn't work";
    body.innerHTML = `<p>⚠️ This Babylist import link is broken (${esc(pendingImportLink.error)}), so nothing was changed. Ask Nyx for a fresh link, or use screenshot import in admin.</p>`;
    $("importLinkPasswordWrap").hidden = true;
    $("importLinkBtn").hidden = true;
    $("importLinkCancel").textContent = "Close";
  } else {
    const items = pendingImportLink.items;
    $("importLinkTitle").textContent =
      `Import ${items.length} Babylist item${items.length === 1 ? "" : "s"}?`;
    body.innerHTML =
      `<p>Nyx read these from your Babylist registry. Importing replaces your previously imported Babylist items; manual items, purchases, and your edits are preserved.</p>` +
      `<ul class="import-link-list">${items.map((it) => `
        <li>${it.image ? `<img src="${esc(it.image)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}
          <div><strong>${esc(it.name)}</strong>
          <div class="import-link-meta">${it.price == null ? "Price not listed" : "$" + it.price.toFixed(2)} · Qty ${it.qtyNeeded} · ${esc(it.category)}</div></div>
        </li>`).join("")}</ul>` +
      (isAdmin
        ? `<p>You're signed in as admin — these import into <strong>${esc((state.lists.find((l) => l.id === adminListId) || {}).name || "your list")}</strong>.</p>`
        : "");
    $("importLinkPasswordWrap").hidden = isAdmin;
    $("importLinkBtn").hidden = false;
    $("importLinkBtn").disabled = false;
    $("importLinkCancel").textContent = "Cancel";
  }
  $("importLinkModal").hidden = false;
  if (!isAdmin && !pendingImportLink.error) $("importLinkPassword").focus();
}
function closeBabylistImportLink() {
  $("importLinkModal").hidden = true;
  pendingImportLink = null;
}
async function confirmBabylistImportLink() {
  if (!pendingImportLink || pendingImportLink.error) return;
  const items = pendingImportLink.items;
  const errorEl = $("importLinkError");
  const btn = $("importLinkBtn");
  errorEl.hidden = true;
  btn.disabled = true;
  try {
    if (!isAdmin) {
      const password = $("importLinkPassword").value;
      if (!password) throw new Error("Enter your admin password to import.");
      await enterAdmin(password); // wrong password throws; modal stays open
      $("importLinkPassword").value = "";
    }
    if (localMode) {
      const list = state.lists.find((l) => l.id === adminListId);
      const purchasedIds = new Set((list.purchases || []).map((p) => p.itemId));
      const kept = list.items.filter((it) =>
        it.store !== "babylist" || it.source !== "imported" || purchasedIds.has(it.id));
      const guest = ((list.registries || []).find((r) => r.id === "babylist") || {}).guestUrl || "";
      list.items = kept.concat(items.map((it, i) => ({
        id: `bl-link-${Date.now().toString(36)}-${i}`, name: it.name, store: "babylist",
        category: it.category, categoryManual: false, priority: "medium",
        qtyNeeded: it.qtyNeeded, price: it.price, url: it.url || guest,
        buyUrl: it.url || "", image: it.image, note: "", source: "imported",
      })));
      currentListId = adminListId;
      if (!(await saveAdmin({ quiet: true }))) throw new Error("could not save");
    } else {
      const data = await api("/admin/import-babylist", {
        method: "POST", admin: true, body: JSON.stringify({ items }),
      });
      state = data.state;
      currentListId = adminListId;
      dirty = false;
      editorsStale = true;
    }
    closeBabylistImportLink();
    render();
    toast("Babylist items imported ✓");
    $("itemGrid").scrollIntoView({ behavior: "smooth" });
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
    btn.disabled = false;
  }
}

/* ---------- one-tap Nyx Babylist import ----------
   Nyx reads the Babylist registry in-browser, updates
   nyx-babylist-import.js in the repo, and Netlify redeploys. The admin
   then taps one button here — no link to copy, paste, or append. The
   payload is keyed by list, so each admin only ever sees/imports their
   own list's items, through the same confirmation modal as the link. */
function nyxBabylistPayload(listId) {
  const all = window.NYX_BABYLIST_IMPORT;
  const entry = all && typeof all === "object" ? all[listId] : null;
  if (!entry || !Array.isArray(entry.items) || !entry.items.length) return null;
  try {
    return { updatedAt: entry.updatedAt || "", items: validateBabylistImportItems(entry.items) };
  } catch (e) {
    return null;
  }
}
function nyxImportUpToDate(payload) {
  const current = (curList().items || []).filter(
    (it) => it.store === "babylist" && it.source === "imported");
  if (current.length !== payload.items.length) return false;
  const key = (name, price) =>
    String(name).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + "|" +
    (price == null ? "" : Number(price).toFixed(2));
  const have = new Set(current.map((it) => key(it.name, it.price)));
  return payload.items.every((it) => have.has(key(it.name, it.price)));
}
function renderNyxImportButton() {
  const btn = $("nyxImportBtn");
  const note = $("nyxImportNote");
  if (!btn || !note) return;
  const payload = canEdit() ? nyxBabylistPayload(adminListId) : null;
  if (!payload) {
    btn.disabled = true;
    btn.textContent = "🍯 Import Babylist items Nyx found";
    note.textContent = "Nyx hasn't read this list's Babylist registry yet — ask Nyx to refresh Babylist, or use screenshots below.";
    return;
  }
  const count = payload.items.length;
  btn.disabled = false;
  btn.textContent = `🍯 Import ${count} Babylist item${count === 1 ? "" : "s"} Nyx found`;
  const when = payload.updatedAt ? ` Nyx last read your Babylist list on ${payload.updatedAt}.` : "";
  note.textContent = nyxImportUpToDate(payload)
    ? `✅ Up to date — these ${count} item${count === 1 ? " is" : "s are"} already on your list.${when} You can re-import anyway.`
    : `One tap — no link to copy or paste.${when}`;
}
function startNyxBabylistImport() {
  const payload = nyxBabylistPayload(adminListId);
  if (!payload) { renderNyxImportButton(); return; }
  pendingImportLink = { items: payload.items, source: "nyx-button" };
  showBabylistImportLink();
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

// Tapping an import link while the site is already open in a tab only
// changes the hash (no reload), so listen for that too.
window.addEventListener("hashchange", () => {
  captureBabylistImportLink();
  if (pendingImportLink && state) showBabylistImportLink();
});

document.addEventListener("DOMContentLoaded", async () => {
  captureBabylistImportLink();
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
  $("importLinkBtn").addEventListener("click", confirmBabylistImportLink);
  $("importLinkCancel").addEventListener("click", closeBabylistImportLink);
  $("importLinkClose").addEventListener("click", closeBabylistImportLink);
  $("importLinkModal").addEventListener("click", (e) => { if (e.target === $("importLinkModal")) closeBabylistImportLink(); });
  $("importLinkPassword").addEventListener("keydown", (e) => { if (e.key === "Enter") confirmBabylistImportLink(); });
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
  $("nyxImportBtn").addEventListener("click", startNyxBabylistImport);
  $("babylistReadBtn").addEventListener("click", readBabylistScreenshots);
  $("babylistImportBtn").addEventListener("click", importBabylistShotRows);
  $("babylistAddRowBtn").addEventListener("click", () => {
    collectBabylistShotRows();
    babylistShotRows.push({ name: "", price: null, qtyNeeded: 1, url: "", image: "" });
    renderBabylistShotRows();
    const inputs = document.querySelectorAll('[data-field="name"]');
    if (inputs.length) inputs[inputs.length - 1].focus();
  });
  $("babylistShotRows").addEventListener("click", (e) => {
    const photoBtn = e.target.closest("[data-shot-photo-remove]");
    if (photoBtn) {
      collectBabylistShotRows();
      const row = babylistShotRows[Number(photoBtn.getAttribute("data-shot-photo-remove"))];
      if (row) row.imageData = "";
      renderBabylistShotRows();
      return;
    }
    const btn = e.target.closest("[data-shot-remove]");
    if (!btn) return;
    collectBabylistShotRows();
    babylistShotRows.splice(Number(btn.getAttribute("data-shot-remove")), 1);
    renderBabylistShotRows();
  });
  $("babylistShotRows").addEventListener("change", async (e) => {
    const input = e.target.closest("[data-shot-photo]");
    if (!input || !input.files || !input.files[0]) return;
    collectBabylistShotRows();
    const row = babylistShotRows[Number(input.getAttribute("data-shot-photo"))];
    if (!row) return;
    try {
      const bitmap = await createImageBitmap(input.files[0]);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      row.imageData = cropPhotoDataUrl(canvas, { x0: 0, y0: 0, x1: canvas.width, y1: canvas.height });
      if (!row.imageData) toast("That photo couldn't be read — try a JPG or PNG.");
    } catch (err) {
      toast("That photo couldn't be read — try a JPG or PNG.");
    }
    renderBabylistShotRows();
  });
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
      closeBabylistImportLink();
      $("loginModal").hidden = true;
      $("itemModal").hidden = true;
    }
  });

  // Restore an admin session from this tab, or open login for /#admin.
  if (adminPassword) {
    try {
      await enterAdmin(adminPassword);
      showBabylistImportLink();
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
  if (pendingImportLink) showBabylistImportLink();
  else if (location.hash === "#admin") $("adminBtn").click();
});
