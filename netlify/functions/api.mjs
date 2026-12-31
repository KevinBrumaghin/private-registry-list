// Registry API — Netlify Function (v2) backed by Netlify Blobs.
//
// Routes (via netlify.toml redirect /api/* -> this function):
//   GET    /api/state            public state (purchase counts only, NO buyer names)
//   GET    /api/state            + x-admin-password header -> full state incl. buyer names
//   POST   /api/purchase         { itemId, name, qty } — guest marks an item purchased
//   POST   /api/admin/verify     checks the admin password header
//   PUT    /api/state            admin only — save registries / items / page text
//   DELETE /api/purchase/:id     admin only — remove one purchase record
//   POST   /api/admin/sync       admin only — pull items from saved registry links
//   POST   /api/admin/import-babylist  admin only — Babylist items from
//          screenshot import in the admin panel (OCR runs in the admin's
//          browser; confirmed rows POST here) or a Nyx import link
//          (#babylist-import=...; admin confirms + password first).
//          Babylist bot-blocks server fetches. The admin password
//          determines which list receives the items.
//   GET    /api/image/:list/:slot  public custom decoration image
//   POST   /api/admin/image/:list/:slot   admin (own list) upload PNG/JPG/WebP <=2MB
//   DELETE /api/admin/image/:list/:slot   admin (own list) remove image
//   GET    /api/item-image/:list/:itemId  public item photo cropped from
//          a Babylist screenshot import (stored in Blobs under
//          item-images/<list>/<itemId>; item.image points here)
//
// Admin auth: the ADMIN_PASSWORD environment variable, compared server-side.
// If it is not set, admin access is disabled. No password lives in this repo.

import { getStore } from "@netlify/blobs";
import { timingSafeEqual, createHash } from "node:crypto";
import {
  syncRegistries, validateGuestUrl,
  normalizeBabylistImport, importBabylistIntoList,
} from "../lib/registry-sync.mjs";

const STORE_NAME = "registry";
const STATE_KEY = "state.json";
const STORES = ["babylist", "amazon", "target", "walmart", "other"];

function emptyRegistries() {
  return [
    { id: "babylist", name: "Babylist", url: "", guestUrl: "" },
    { id: "amazon", name: "Amazon", url: "", guestUrl: "" },
    { id: "target", name: "Target", url: "", guestUrl: "" },
    { id: "walmart", name: "Walmart", url: "", guestUrl: "" },
  ];
}

export const IMAGE_SLOTS = ["hero", "tab", "divider", "footer"];
export const TEXT_LIMITS = {
  tabSubtext: 80, pageTitle: 120, dueDate: 10, showerDate: 10,
  subtitle: 160, welcome: 800, showerDetails: 300,
  buyInstructions: 400, thankYou: 240, emptyMessage: 240, footer: 500,
};
export function defaultText(listId) {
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
export function sanitizeText(input, listId, legacyMeta) {
  const defaults = defaultText(listId);
  // One-time migration: page title/dates used to live in shared meta that
  // either admin could change for BOTH pages. They are per-list text now;
  // seed each list from the old shared values only when the list has no
  // value of its own yet (an explicit "" from its admin is preserved).
  if (legacyMeta && typeof legacyMeta === "object") {
    if (typeof legacyMeta.title === "string" && legacyMeta.title) defaults.pageTitle = legacyMeta.title.slice(0, 120);
    if (typeof legacyMeta.dueDate === "string") defaults.dueDate = legacyMeta.dueDate.slice(0, 10);
    if (typeof legacyMeta.showerDate === "string") defaults.showerDate = legacyMeta.showerDate.slice(0, 10);
  }
  const src = input && typeof input === "object" ? input : {};
  const out = {};
  for (const [key, limit] of Object.entries(TEXT_LIMITS)) {
    out[key] = typeof src[key] === "string" ? src[key].slice(0, limit) : defaults[key];
  }
  for (const key of ["dueDate", "showerDate"]) {
    if (out[key] && !/^\d{4}-\d{2}-\d{2}$/.test(out[key])) out[key] = "";
  }
  return out;
}
function sanitizeImagesMeta(input) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  for (const slot of IMAGE_SLOTS) {
    const meta = input[slot];
    if (meta && typeof meta === "object" && meta.updatedAt) {
      out[slot] = {
        contentType: String(meta.contentType || "image/png").slice(0, 40),
        updatedAt: String(meta.updatedAt).slice(0, 40),
        version: Number(meta.version) || 0,
      };
    }
  }
  return out;
}

function seedState() {
  const item = (id, name, store, category, priority, qtyNeeded, note = "") => ({
    id, name, store, category, categoryManual: true, priority, qtyNeeded,
    price: null, url: "", image: "", note, source: "manual",
  });
  return {
    version: 2,
    meta: {
      title: "Kevin & Alexis's Baby Registry",
      dueDate: "2027-06-10",
      showerDate: "2027-04-10",
      note: "A joint baby shower — pick a list below, choose a gift, buy it at that store, then mark it purchased here and leave your name so we can thank you!",
    },
    lists: [
      {
        id: "list1",
        name: "Kevin & Alexis",
        text: defaultText("list1"),
        images: {},
        registries: emptyRegistries(),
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
      },
      {
        id: "list2",
        name: "List 2",
        text: defaultText("list2"),
        images: {},
        registries: emptyRegistries(),
        items: [],
        purchases: [],
      },
    ],
  };
}

// Migrate any older saved state to v2 (two lists) with zero data loss:
// the existing list becomes List 1 exactly as it was; List 2 starts empty.
export function migrateState(state) {
  if (!state || typeof state !== "object") return seedState();
  if (Array.isArray(state.lists)) {
    const lists = state.lists.slice(0, 2).map((list, i) => ({
      id: i === 0 ? "list1" : "list2",
      name: String(list.name || (i === 0 ? "Kevin & Alexis" : "List 2")).slice(0, 80),
      registries: Array.isArray(list.registries) && list.registries.length ? list.registries : emptyRegistries(),
      items: Array.isArray(list.items) ? list.items : [],
      purchases: Array.isArray(list.purchases) ? list.purchases : [],
      text: sanitizeText(list.text, i === 0 ? "list1" : "list2", state.meta),
      images: sanitizeImagesMeta(list.images),
    }));
    while (lists.length < 2) {
      lists.push({ id: "list2", name: "List 2", registries: emptyRegistries(), items: [], purchases: [], text: defaultText("list2"), images: {} });
    }
    return { version: 2, meta: state.meta || seedState().meta, lists };
  }
  // v1 shape: { meta, registries, items, purchases }
  return {
    version: 2,
    meta: state.meta || seedState().meta,
    lists: [
      {
        id: "list1",
        name: "Kevin & Alexis",
        text: defaultText("list1"),
        images: {},
        registries: Array.isArray(state.registries) && state.registries.length ? state.registries : emptyRegistries(),
        items: Array.isArray(state.items) ? state.items : [],
        purchases: Array.isArray(state.purchases) ? state.purchases : [],
        text: sanitizeText(state.text, "list1", state.meta),
        images: sanitizeImagesMeta(state.images),
      },
      { id: "list2", name: "List 2", registries: emptyRegistries(), items: [], purchases: [], text: defaultText("list2"), images: {} },
    ],
  };
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders },
  });
}

let storeOverride = null;
export function _setStoreForTests(store) { storeOverride = store; }
// Strong consistency is REQUIRED here: every route does read-modify-write
// on state.json (admin save, image upload, purchase, sync). Netlify Blobs
// is eventually consistent by default — updates can take up to ~60s to
// propagate — so a default read right after a write returns the PREVIOUS
// state, and the next save then writes that stale copy back, silently
// reverting the change before it (uploaded image metadata vanished on
// Save; page text reverted on the following save). Strong reads make
// each read see the latest write.
function blobStore() {
  return storeOverride || getStore({ name: STORE_NAME, consistency: "strong" });
}

async function loadState() {
  const store = blobStore();
  const existing = await store.get(STATE_KEY, { type: "json", consistency: "strong" });
  if (existing && (Array.isArray(existing.items) || Array.isArray(existing.lists))) {
    const migrated = migrateState(existing);
    if (existing.version !== 2 || !Array.isArray(existing.lists)) {
      await store.setJSON(STATE_KEY, migrated);
    }
    return migrated;
  }
  const seed = seedState();
  await store.setJSON(STATE_KEY, seed);
  return seed;
}

async function saveState(state) {
  const store = blobStore();
  await store.setJSON(STATE_KEY, state);
}

function purchasedQty(list, itemId) {
  return (list.purchases || [])
    .filter((p) => p.itemId === itemId)
    .reduce((sum, p) => sum + (Number(p.qty) || 0), 0);
}

// Public view: both lists, purchase counts only; buyer names never leave
// the server for guests.
function publicList(list) {
  return {
    id: list.id,
    name: list.name,
    text: sanitizeText(list.text, list.id),
    images: sanitizeImagesMeta(list.images),
    registries: list.registries.map((r) => ({
      id: r.id, name: r.name, url: r.url, guestUrl: r.guestUrl || "",
      ...(r.lastSyncedAt ? { lastSyncedAt: r.lastSyncedAt } : {}),
    })),
    items: list.items.map((it) => ({ ...it, purchasedQty: purchasedQty(list, it.id) })),
  };
}
function publicState(state) {
  return { version: 2, meta: state.meta, lists: state.lists.map(publicList) };
}
// Admin view: full detail (buyer names, sync errors) ONLY for the admin's
// own list; the other list stays in public form.
function adminState(state, adminListId) {
  return {
    version: 2,
    meta: state.meta,
    adminListId,
    lists: state.lists.map((list) =>
      list.id === adminListId
        ? { ...publicList(list), registries: list.registries, purchases: list.purchases }
        : publicList(list)
    ),
  };
}

// ADMIN_PASSWORD administers List 1, ADMIN_PASSWORD_2 administers List 2.
// If both env vars hold the same value, List 1 matches first — use two
// different passwords so each admin lands on their own list.
function passwordMatches(given, expected) {
  if (!expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
function isAdmin(req) {
  const pw1 = process.env.ADMIN_PASSWORD;
  const pw2 = process.env.ADMIN_PASSWORD_2;
  if (!pw1 && !pw2) return { ok: false, unset: true };
  const given = req.headers.get("x-admin-password") || "";
  if (passwordMatches(given, pw1)) return { ok: true, listId: "list1" };
  if (passwordMatches(given, pw2)) return { ok: true, listId: "list2" };
  return { ok: false, list2Unset: !pw2 };
}
const ADMIN_UNSET_ERROR =
  "Admin is not set up yet: set ADMIN_PASSWORD (List 1) and ADMIN_PASSWORD_2 (List 2) in Netlify, then redeploy.";
function adminAuthError(auth) {
  if (auth.unset) return { error: ADMIN_UNSET_ERROR, status: 503 };
  return {
    error: auth.list2Unset
      ? "Wrong admin password. (List 2 admin is not set up yet: set ADMIN_PASSWORD_2 in Netlify, then redeploy.)"
      : "Wrong admin password.",
    status: 401,
  };
}

const ITEM_IMAGE_PATH = /^\/api\/item-image\/(list1|list2)\/[A-Za-z0-9_-]+(\?v=[A-Za-z0-9_-]+)?$/;
function cleanUrl(value) {
  const url = String(value || "").trim();
  if (!url) return "";
  // Stored screenshot-crop photos live on this site.
  if (ITEM_IMAGE_PATH.test(url)) return url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function sanitizeStateInput(body) {
  if (!body || typeof body !== "object") return null;
  const registries = Array.isArray(body.registries) ? body.registries : null;
  const items = Array.isArray(body.items) ? body.items : null;
  if (!registries || !items || items.length > 500) return null;

  const cleanRegistries = [];
  for (const r of registries) {
    const url = cleanUrl(r && r.url);
    if (url === null) return null;
    const id = String(r.id || "").slice(0, 40);
    const guestCheck = validateGuestUrl(id, r && r.guestUrl);
    if (!guestCheck.ok) return null;
    const clean = {
      id,
      name: String(r.name || "").slice(0, 60),
      url,
      guestUrl: guestCheck.url,
    };
    if (r.lastSyncedAt) clean.lastSyncedAt = String(r.lastSyncedAt).slice(0, 40);
    if (r.lastSyncError) clean.lastSyncError = String(r.lastSyncError).slice(0, 400);
    if (Number.isFinite(Number(r.lastSyncCount))) clean.lastSyncCount = Number(r.lastSyncCount);
    cleanRegistries.push(clean);
  }

  const cleanItems = [];
  const seenIds = new Set();
  for (const it of items) {
    const id = String((it && it.id) || "").slice(0, 80);
    const name = String((it && it.name) || "").trim().slice(0, 160);
    const url = cleanUrl(it && it.url);
    if (!id || !name || url === null || seenIds.has(id)) return null;
    seenIds.add(id);
    const image = cleanUrl(it && it.image);
    if (image === null) return null;
    const buyUrl = cleanUrl(it && it.buyUrl);
    if (buyUrl === null) return null;
    const price = it.price === null || it.price === "" || it.price === undefined
      ? null
      : Number(it.price);
    if (price !== null && (!Number.isFinite(price) || price < 0)) return null;
    cleanItems.push({
      id,
      name,
      store: STORES.includes(it.store) ? it.store : "other",
      category: String(it.category || "General").slice(0, 60),
      categoryManual: Boolean(it.categoryManual),
      nameManual: Boolean(it.nameManual),
      priority: ["high", "medium", "low"].includes(it.priority) ? it.priority : "medium",
      qtyNeeded: Math.min(99, Math.max(1, Math.floor(Number(it.qtyNeeded) || 1))),
      price,
      url,
      buyUrl,
      image,
      note: String(it.note || "").slice(0, 240),
      source: it.source === "imported" ? "imported" : "manual",
    });
  }

  return {
    name: String(body.name || "").trim().slice(0, 80),
    text: sanitizeText(body.text, body.listId === "list2" ? "list2" : "list1"),
    registries: cleanRegistries,
    items: cleanItems,
  };
}

export function sniffImageType(bytes) {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 &&
      String.fromCharCode(...b.slice(0, 4)) === "RIFF" &&
      String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
  return "";
}

// Cropped screenshot photo sent with a Babylist import row: a small
// JPEG/PNG/WebP data URL from the admin's browser. Returns
// { bytes, contentType, version } or null when absent/invalid/oversize
// (a bad crop never blocks the import — the item just keeps its
// existing image, if any).
const MAX_ITEM_IMAGE_BYTES = 200 * 1024;
function decodeItemImageData(value) {
  if (typeof value !== "string" || value.length > 400000) return null;
  const match = value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  let bytes;
  try { bytes = Buffer.from(match[2], "base64"); } catch { return null; }
  if (!bytes.length || bytes.length > MAX_ITEM_IMAGE_BYTES) return null;
  const contentType = sniffImageType(bytes);
  if (!contentType) return null;
  return {
    bytes,
    contentType,
    version: createHash("sha256").update(bytes).digest("hex").slice(0, 12),
  };
}
function itemImageKey(listId, itemId) {
  return `item-images/${listId}/${itemId}`;
}
// Best-effort: delete stored crops for items that no longer exist.
async function cleanupItemImages(listId, beforeItems, afterItems) {
  const afterIds = new Set((afterItems || []).map((it) => it.id));
  for (const it of beforeItems || []) {
    if (!afterIds.has(it.id) && ITEM_IMAGE_PATH.test(it.image || "")) {
      try { await blobStore().delete(itemImageKey(listId, it.id)); } catch { /* best-effort */ }
    }
  }
}

export default async (req) => {
  const url = new URL(req.url);
  // Accept both /api/<route> (redirect) and /.netlify/functions/api/<route>.
  const route = url.pathname.replace(/^.*\/api\/?/, "/").replace(/\/$/, "") || "/";
  const method = req.method.toUpperCase();

  try {
    if (route === "/state" && method === "GET") {
      const state = await loadState();
      if (req.headers.get("x-admin-password")) {
        const auth = isAdmin(req);
        if (!auth.ok) { const e = adminAuthError(auth); return json({ error: e.error }, e.status); }
        return json({ admin: true, adminListId: auth.listId, state: adminState(state, auth.listId) });
      }
      return json({ admin: false, state: publicState(state) });
    }

    if (route === "/admin/verify" && method === "POST") {
      const auth = isAdmin(req);
      if (!auth.ok) { const e = adminAuthError(auth); return json({ error: e.error }, e.status); }
      return json({ ok: true, adminListId: auth.listId });
    }

    if (route === "/purchase" && method === "POST") {
      const body = await req.json().catch(() => null);
      const listId = body && body.listId === "list2" ? "list2" : "list1";
      const itemId = String((body && body.itemId) || "");
      const name = String((body && body.name) || "").trim().slice(0, 80);
      const qty = Math.floor(Number(body && body.qty) || 0);
      if (!name) return json({ error: "Please leave your name so we know who to thank." }, 400);
      if (qty < 1) return json({ error: "Quantity must be at least 1." }, 400);

      const state = await loadState();
      const list = state.lists.find((l) => l.id === listId);
      const item = list.items.find((it) => it.id === itemId);
      if (!item) return json({ error: "That item is no longer on the list." }, 404);
      const remaining = item.qtyNeeded - purchasedQty(list, itemId);
      if (remaining <= 0) return json({ error: "That item has already been fully purchased. Thank you!" }, 409);
      if (qty > remaining) return json({ error: `Only ${remaining} still needed for that item.` }, 400);

      list.purchases.push({
        id: `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        itemId,
        name,
        qty,
        createdAt: new Date().toISOString(),
      });
      await saveState(state);
      return json({ ok: true, state: publicState(state) });
    }

    if (route === "/state" && method === "PUT") {
      const auth = isAdmin(req);
      if (!auth.ok) { const e = adminAuthError(auth); return json({ error: e.error }, e.status); }
      const body = await req.json().catch(() => null);
      // Server-enforced isolation: an admin may only save their own list.
      if (!body || body.listId !== auth.listId) {
        return json({ error: "You can only edit your own list." }, 403);
      }
      const clean = sanitizeStateInput(body);
      if (!clean) return json({ error: "Invalid list data — check item names, that links start with https://, and that each guest list link is on that store's own site (e.g. amazon.com for Amazon)." }, 400);
      const state = await loadState();
      const list = state.lists.find((l) => l.id === auth.listId);
      // Isolation: NOTHING shared is writable here. Page title/dates are
      // per-list text now; legacy state.meta is frozen and any meta in the
      // request body is ignored, so one admin cannot change the other
      // person's page. Keep server-side purchases so a guest purchase made
      // while the admin was editing is never wiped out by an admin save.
      if (clean.name) list.name = clean.name;
      list.text = clean.text;
      // list.images is server-managed via the image routes; a state save
      // must never wipe or spoof uploaded-image metadata.
      list.registries = clean.registries;
      const beforeItems = list.items;
      list.items = clean.items;
      await saveState(state);
      await cleanupItemImages(auth.listId, beforeItems, list.items);
      return json({ ok: true, adminListId: auth.listId, state: adminState(state, auth.listId) });
    }

    if (route === "/admin/sync" && method === "POST") {
      const auth = isAdmin(req);
      if (!auth.ok) { const e = adminAuthError(auth); return json({ error: e.error }, e.status); }
      const state = await loadState();
      const list = state.lists.find((l) => l.id === auth.listId);
      const { state: synced, results } = await syncRegistries(list);
      list.registries = synced.registries;
      list.items = synced.items;
      // Persist even on partial failure so last-synced/error info is kept;
      // failed stores' items are untouched by the merge logic.
      await saveState(state);
      return json({ ok: true, adminListId: auth.listId, results, state: adminState(state, auth.listId) });
    }

    if (route === "/admin/import-babylist" && method === "POST") {
      const auth = isAdmin(req);
      if (!auth.ok) { const e = adminAuthError(auth); return json({ error: e.error }, e.status); }
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== "object" || !Array.isArray(body.items)) {
        return json({ error: "Nothing to import — read screenshots first, check the rows, then import." }, 400);
      }
      const state = await loadState();
      const list = state.lists.find((l) => l.id === auth.listId);
      const registry = (list.registries || []).find((r) => r.id === "babylist");
      const baseUrl = (registry && (registry.guestUrl || registry.url)) || "https://my.babylist.com/";
      const imported = normalizeBabylistImport(body.items, baseUrl);
      // A 0-item import must never wipe existing Babylist items.
      if (!imported.length) {
        return json({
          error: "No Babylist items were found in those rows, so nothing was changed. " +
            "Check the item names are filled in, then import again.",
        }, 400);
      }
      const beforeItems = list.items;
      const result = importBabylistIntoList(list, imported);
      // Store cropped screenshot photos (if any) and point each item's
      // image at the stored copy so guests see the thumbnail. Items
      // without a new crop keep whatever image the merge preserved.
      for (const item of list.items) {
        const crop = decodeItemImageData(item.imageData);
        delete item.imageData;
        if (!crop) continue;
        await blobStore().set(itemImageKey(auth.listId, item.id),
          crop.bytes.buffer.slice(crop.bytes.byteOffset, crop.bytes.byteOffset + crop.bytes.byteLength));
        item.image = `/api/item-image/${auth.listId}/${item.id}?v=${crop.version}`;
      }
      await saveState(state);
      await cleanupItemImages(auth.listId, beforeItems, list.items);
      return json({
        ok: true,
        adminListId: auth.listId,
        listName: list.name,
        count: result.count,
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        keptPurchased: result.keptPurchased,
        state: adminState(state, auth.listId),
      });
    }

    if (route.startsWith("/purchase/") && method === "DELETE") {
      const auth = isAdmin(req);
      if (!auth.ok) { const e = adminAuthError(auth); return json({ error: e.error }, e.status); }
      const purchaseId = decodeURIComponent(route.slice("/purchase/".length));
      const state = await loadState();
      const list = state.lists.find((l) => l.id === auth.listId);
      const before = list.purchases.length;
      list.purchases = list.purchases.filter((p) => p.id !== purchaseId);
      if (list.purchases.length === before) return json({ error: "Purchase not found on your list." }, 404);
      await saveState(state);
      return json({ ok: true, adminListId: auth.listId, state: adminState(state, auth.listId) });
    }

    const imageMatch = route.match(/^\/image\/(list1|list2)\/(hero|tab|divider|footer)$/);
    if (imageMatch && method === "GET") {
      const [, listId, slot] = imageMatch;
      const state = await loadState();
      const list = state.lists.find((l) => l.id === listId);
      const meta = list && list.images && list.images[slot];
      if (!meta) return json({ error: "No image uploaded for that spot." }, 404);
      const bytes = await blobStore().get(`images/${listId}/${slot}`, { type: "arrayBuffer", consistency: "strong" });
      if (!bytes) return json({ error: "Image not found." }, 404);
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-type": meta.contentType || "image/png",
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        },
      });
    }

    const itemImageMatch = route.match(/^\/item-image\/(list1|list2)\/([A-Za-z0-9_-]+)$/);
    if (itemImageMatch && method === "GET") {
      const [, listId, itemId] = itemImageMatch;
      const bytes = await blobStore().get(itemImageKey(listId, itemId),
        { type: "arrayBuffer", consistency: "strong" });
      if (!bytes) return json({ error: "Image not found." }, 404);
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-type": sniffImageType(new Uint8Array(bytes)) || "image/jpeg",
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        },
      });
    }

    const adminImageMatch = route.match(/^\/admin\/image\/(list1|list2)\/(hero|tab|divider|footer)$/);
    if (adminImageMatch && (method === "POST" || method === "DELETE")) {
      const auth = isAdmin(req);
      if (!auth.ok) { const e = adminAuthError(auth); return json({ error: e.error }, e.status); }
      const [, listId, slot] = adminImageMatch;
      if (listId !== auth.listId) {
        return json({ error: "You can only change images on your own list." }, 403);
      }
      const state = await loadState();
      const list = state.lists.find((l) => l.id === listId);
      list.images = sanitizeImagesMeta(list.images);
      if (method === "DELETE") {
        await blobStore().delete(`images/${listId}/${slot}`);
        delete list.images[slot];
        await saveState(state);
        return json({ ok: true, adminListId: auth.listId, state: adminState(state, auth.listId) });
      }
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.length === 0) return json({ error: "No image file received." }, 400);
      if (bytes.length > 2 * 1024 * 1024) {
        return json({ error: "Image is too large — please use a PNG, JPG, or WebP under 2 MB." }, 400);
      }
      const contentType = sniffImageType(bytes);
      if (!contentType) {
        return json({ error: "That file isn't a PNG, JPG, or WebP image. Transparent PNG works best." }, 400);
      }
      await blobStore().set(`images/${listId}/${slot}`, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      list.images[slot] = {
        contentType,
        updatedAt: new Date().toISOString(),
        version: Date.now(),
      };
      await saveState(state);
      return json({ ok: true, adminListId: auth.listId, state: adminState(state, auth.listId) });
    }

    return json({ error: "Not found." }, 404);
  } catch (err) {
    console.error("registry api error", err);
    return json({ error: "Something went wrong on the server. Please try again." }, 500);
  }
};
