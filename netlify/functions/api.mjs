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

function seedState() {
  const item = (id, name, store, category, priority, qtyNeeded, note = "") => ({
    id, name, store, category, categoryManual: true, priority, qtyNeeded,
    price: null, url: "", image: "", note, source: "manual",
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

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function loadState() {
  const store = getStore(STORE_NAME);
  const existing = await store.get(STATE_KEY, { type: "json" });
  if (existing && Array.isArray(existing.items)) return existing;
  const seed = seedState();
  await store.setJSON(STATE_KEY, seed);
  return seed;
}

async function saveState(state) {
  const store = getStore(STORE_NAME);
  await store.setJSON(STATE_KEY, state);
}

function purchasedQty(state, itemId) {
  return state.purchases
    .filter((p) => p.itemId === itemId)
    .reduce((sum, p) => sum + (Number(p.qty) || 0), 0);
}

// Public view: items carry a purchased count; buyer names never leave the server.
function publicState(state) {
  return {
    version: state.version,
    meta: state.meta,
    registries: state.registries.map((r) => ({
      id: r.id, name: r.name, url: r.url, guestUrl: r.guestUrl || "",
      ...(r.lastSyncedAt ? { lastSyncedAt: r.lastSyncedAt } : {}),
    })),
    items: state.items.map((it) => ({ ...it, purchasedQty: purchasedQty(state, it.id) })),
  };
}

function adminState(state) {
  return {
    ...publicState(state),
    registries: state.registries,
    purchases: state.purchases,
  };
}

function isAdmin(req) {
  const expected = process.env.ADMIN_PASSWORD;
  if (!expected) return { ok: false, unset: true };
  const given = req.headers.get("x-admin-password") || "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return { ok: false };
  return { ok: timingSafeEqual(a, b) };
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
        if (auth.unset) return json({ error: "Admin is not set up yet: set the ADMIN_PASSWORD environment variable in Netlify, then redeploy." }, 503);
        if (!auth.ok) return json({ error: "Wrong admin password." }, 401);
        return json({ admin: true, state: adminState(state) });
      }
      return json({ admin: false, state: publicState(state) });
    }

    if (route === "/admin/verify" && method === "POST") {
      const auth = isAdmin(req);
      if (auth.unset) return json({ error: "Admin is not set up yet: set the ADMIN_PASSWORD environment variable in Netlify, then redeploy." }, 503);
      if (!auth.ok) return json({ error: "Wrong admin password." }, 401);
      return json({ ok: true });
    }

    if (route === "/purchase" && method === "POST") {
      const body = await req.json().catch(() => null);
      const itemId = String((body && body.itemId) || "");
      const name = String((body && body.name) || "").trim().slice(0, 80);
      const qty = Math.floor(Number(body && body.qty) || 0);
      if (!name) return json({ error: "Please leave your name so we know who to thank." }, 400);
      if (qty < 1) return json({ error: "Quantity must be at least 1." }, 400);

      const state = await loadState();
      const item = state.items.find((it) => it.id === itemId);
      if (!item) return json({ error: "That item is no longer on the list." }, 404);
      const remaining = item.qtyNeeded - purchasedQty(state, itemId);
      if (remaining <= 0) return json({ error: "That item has already been fully purchased. Thank you!" }, 409);
      if (qty > remaining) return json({ error: `Only ${remaining} still needed for that item.` }, 400);

      state.purchases.push({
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
      if (auth.unset) return json({ error: "Admin is not set up yet: set the ADMIN_PASSWORD environment variable in Netlify, then redeploy." }, 503);
      if (!auth.ok) return json({ error: "Admin login required." }, 401);
      const body = await req.json().catch(() => null);
      const clean = sanitizeStateInput(body);
      if (!clean) return json({ error: "Invalid list data — check item names, that links start with https://, and that each guest list link is on that store's own site (e.g. amazon.com for Amazon)." }, 400);
      const state = await loadState();
      // Keep server-side purchases so a guest purchase made while the admin
      // was editing is never wiped out by an admin save.
      const next = { version: 1, ...clean, purchases: state.purchases };
      await saveState(next);
      return json({ ok: true, state: adminState(next) });
    }

    if (route === "/admin/sync" && method === "POST") {
      const auth = isAdmin(req);
      if (auth.unset) return json({ error: "Admin is not set up yet: set the ADMIN_PASSWORD environment variable in Netlify, then redeploy." }, 503);
      if (!auth.ok) return json({ error: "Admin login required." }, 401);
      const state = await loadState();
      const { state: next, results } = await syncRegistries(state);
      // Persist even on partial failure so last-synced/error info is kept;
      // failed stores' items are untouched by the merge logic.
      await saveState(next);
      return json({ ok: true, results, state: adminState(next) });
    }

    if (route.startsWith("/purchase/") && method === "DELETE") {
      const auth = isAdmin(req);
      if (auth.unset) return json({ error: "Admin is not set up yet: set the ADMIN_PASSWORD environment variable in Netlify, then redeploy." }, 503);
      if (!auth.ok) return json({ error: "Admin login required." }, 401);
      const purchaseId = decodeURIComponent(route.slice("/purchase/".length));
      const state = await loadState();
      const before = state.purchases.length;
      state.purchases = state.purchases.filter((p) => p.id !== purchaseId);
      if (state.purchases.length === before) return json({ error: "Purchase not found." }, 404);
      await saveState(state);
      return json({ ok: true, state: adminState(state) });
    }

    return json({ error: "Not found." }, 404);
  } catch (err) {
    console.error("registry api error", err);
    return json({ error: "Something went wrong on the server. Please try again." }, 500);
  }
};
