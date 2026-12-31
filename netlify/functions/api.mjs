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
//
// Admin auth: the ADMIN_PASSWORD environment variable, compared server-side.
// If it is not set, admin access is disabled. No password lives in this repo.

import { getStore } from "@netlify/blobs";
import { timingSafeEqual } from "node:crypto";
import { syncRegistries, validateGuestUrl } from "../lib/registry-sync.mjs";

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
    }));
    while (lists.length < 2) {
      lists.push({ id: "list2", name: "List 2", registries: emptyRegistries(), items: [], purchases: [] });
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
        registries: Array.isArray(state.registries) && state.registries.length ? state.registries : emptyRegistries(),
        items: Array.isArray(state.items) ? state.items : [],
        purchases: Array.isArray(state.purchases) ? state.purchases : [],
      },
      { id: "list2", name: "List 2", registries: emptyRegistries(), items: [], purchases: [] },
    ],
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function loadState() {
  const store = getStore(STORE_NAME);
  const existing = await store.get(STATE_KEY, { type: "json" });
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
  const store = getStore(STORE_NAME);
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

function cleanUrl(value) {
  const url = String(value || "").trim();
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function sanitizeStateInput(body) {
  if (!body || typeof body !== "object") return null;
  const meta = body.meta || {};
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
    meta: {
      title: String(meta.title || "Baby Registry").slice(0, 120),
      dueDate: String(meta.dueDate || "").slice(0, 10),
      showerDate: String(meta.showerDate || "").slice(0, 10),
      note: String(meta.note || "").slice(0, 500),
    },
    registries: cleanRegistries,
    items: cleanItems,
  };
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
      // Shared shower meta either admin may update; list contents are scoped.
      // Keep server-side purchases so a guest purchase made while the admin
      // was editing is never wiped out by an admin save.
      state.meta = clean.meta;
      if (clean.name) list.name = clean.name;
      list.registries = clean.registries;
      list.items = clean.items;
      await saveState(state);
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

    return json({ error: "Not found." }, 404);
  } catch (err) {
    console.error("registry api error", err);
    return json({ error: "Something went wrong on the server. Please try again." }, 500);
  }
};
