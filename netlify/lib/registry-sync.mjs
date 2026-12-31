// Registry auto-sync: fetch each store's public registry page server-side,
// extract its items, and merge them into the saved list.
//
// Best-effort by design: retailers may block datacenter fetches (Amazon,
// Target, and Walmart often do), require sign-in, or change their page
// markup. A failed store never wipes its existing items and never blocks
// the other stores. Babylist public registries are the most reliable.
// No login, no CAPTCHA solving, no scraping behind authentication — only
// the public/shareable registry URL the admin pasted in.

import { createHash } from "node:crypto";

export const STORE_DOMAINS = {
  babylist: ["babylist.com"],
  amazon: ["amazon.com"],
  target: ["target.com"],
  walmart: ["walmart.com"],
};

export const CATEGORIES = [
  "Diapers & Wipes",
  "Feeding",
  "Clothing",
  "Nursery",
  "Gear/Strollers & Car Seats",
  "Bath & Health",
  "Toys & Books",
  "Other",
];

const MAX_ITEMS_PER_STORE = 200;
const MAX_HTML_BYTES = 3_000_000;
const FETCH_TIMEOUT_MS = 12_000;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/* ---------------- URL validation (SSRF guard) ---------------- */

function hostAllowed(store, hostname) {
  const domains = STORE_DOMAINS[store] || [];
  const host = String(hostname || "").toLowerCase();
  return domains.some((d) => host === d || host.endsWith("." + d));
}

// Only https URLs on the store's own domains may be fetched. This is the
// SSRF guard: no private IPs, no localhost, no other hosts, and redirects
// are re-validated hop by hop in fetchRegistryHtml.
export function validateRegistryUrl(store, value) {
  const raw = String(value || "").trim();
  if (!raw) return { ok: false, error: "No registry link saved yet." };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "Registry link is not a valid URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Registry link must start with https:// to sync." };
  }
  if (!hostAllowed(store, parsed.hostname)) {
    const domains = (STORE_DOMAINS[store] || []).join(", ");
    return { ok: false, error: `Registry link host must be ${domains} (got ${parsed.hostname}).` };
  }
  return { ok: true, url: parsed.toString() };
}

/* ---------------- categorization ---------------- */

const CATEGORY_RULES = [
  // Gear first: "diaper bag" and "car seat" must not fall into Diapers.
  ["Gear/Strollers & Car Seats", /\b(stroller|car ?seat|infant carrier|baby carrier|carrier|diaper bag|travel system|booster seat|baby wrap|sling|jogger|wagon)\b/i],
  ["Bath & Health", /\b(diaper cream|rash cream|ointment)\b/i],
  ["Diapers & Wipes", /\b(diapers?|wipes?|diaper pail|pail refill|training pants|pull[- ]?ups)\b/i],
  ["Feeding", /\b(bottles?|formula|breast ?pump|nursing|bibs?|pacifiers?|sippy|high ?chair|burp cloths?|bottle warmer|steriliz|feeding|snack|spoons?|bowls?|plates?|cups?)\b/i],
  ["Clothing", /\b(onesies?|bodysuits?|sleepers?|footed|outfits?|socks?|mittens?|hats?|caps?|pants|shorts|dress|shirts?|pajamas?|rompers?|shoes|booties|swimsuit|jacket|coat)\b/i],
  ["Bath & Health", /\b(bath|towels?|shampoo|washcloths?|thermometer|diaper cream|rash|ointment|lotion|nail|nasal|medicine|vitamins?|humidifier|first aid|grooming)\b/i],
  ["Toys & Books", /\b(toys?|books?|play ?mat|activity gym|rattles?|plush|stuffed|teethers?|teething|blocks|puzzle|mobile|bouncer|swing|playard|playpen|tummy time)\b/i],
  ["Nursery", /\b(crib|mattress|sheets?|swaddles?|blankets?|sound machine|monitor|changing pad|nursery|glider|rocker|bassinet|sleep sack|night ?light|dresser|hamper|storage|organizer)\b/i],
];

export function categorize(name) {
  const text = String(name || "");
  for (const [category, pattern] of CATEGORY_RULES) {
    if (pattern.test(text)) return category;
  }
  return "Other";
}

// Map older/manual category names onto the type taxonomy for grouping.
const CATEGORY_ALIASES = {
  diapering: "Diapers & Wipes",
  "diapers and wipes": "Diapers & Wipes",
  feeding: "Feeding",
  clothing: "Clothing",
  nursery: "Nursery",
  gear: "Gear/Strollers & Car Seats",
  "strollers & car seats": "Gear/Strollers & Car Seats",
  bath: "Bath & Health",
  health: "Bath & Health",
  "bath and health": "Bath & Health",
  play: "Toys & Books",
  toys: "Toys & Books",
  books: "Toys & Books",
  sleep: "Nursery",
  essentials: "Other",
  general: "Other",
};

export function canonicalCategory(category) {
  const raw = String(category || "").trim();
  if (!raw) return "Other";
  if (CATEGORIES.includes(raw)) return raw;
  return CATEGORY_ALIASES[raw.toLowerCase()] || raw;
}

/* ---------------- text / URL helpers ---------------- */

export function decodeEntities(text) {
  return String(text || "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function stripTags(html) {
  return decodeEntities(String(html || "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeTitle(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Canonical form for matching the same product across syncs: origin + path,
// with Amazon ASIN and Target TCIN paths reduced to the product id, and all
// tracking query params dropped.
export function normalizeItemUrl(value, baseUrl) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  let parsed;
  try {
    parsed = new URL(raw, baseUrl || undefined);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
  const path = parsed.pathname.replace(/\/+$/, "");
  const asin = path.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  if (asin && /amazon\./i.test(parsed.hostname)) {
    return `https://www.amazon.com/dp/${asin[1].toUpperCase()}`;
  }
  const tcin = path.match(/\/A-(\d+)/);
  if (tcin && /target\.com$/i.test(parsed.hostname)) {
    return `https://www.target.com/p/-/A-${tcin[1]}`;
  }
  return `${parsed.origin}${path}`;
}

function stableImportedId(store, url, name) {
  const key = normalizeItemUrl(url) || normalizeTitle(name);
  const hash = createHash("sha256").update(`${store}|${key}`).digest("hex").slice(0, 12);
  return `imp-${store}-${hash}`;
}

function parsePrice(value) {
  if (value == null || value === "") return null;
  if (typeof value === "object") {
    return parsePrice(value.amount ?? value.value ?? value.price ?? value.currentPrice);
  }
  const num = Number(String(value).replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(num) || num <= 0 || num > 100000) return null;
  // Some feeds report cents as a bare integer under *Cents keys; handled by caller.
  return Math.round(num * 100) / 100;
}

function parseQty(value) {
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num) || num < 1) return 1;
  return Math.min(99, num);
}

const GENERIC_TITLES = new Set([
  "sign in", "registry", "baby registry", "gift registry", "add to cart",
  "add to registry", "buy now", "see details", "view details", "shop now",
  "home", "cart", "checkout", "wishlist", "gift card", "target", "amazon",
  "walmart", "babylist", "continue", "learn more", "see all", "view all",
]);

function cleanTitle(value) {
  const title = stripTags(value).replace(/\s+/g, " ").trim().slice(0, 160);
  if (title.length < 3) return "";
  if (!/[a-z]/i.test(title)) return "";
  if (GENERIC_TITLES.has(title.toLowerCase())) return "";
  if (/^(add to|sign in|create|manage|find a|search)\b/i.test(title)) return "";
  return title;
}

function makeImportedItem(store, baseUrl, fields) {
  const name = cleanTitle(fields.name);
  if (!name) return null;
  const url = normalizeItemUrl(fields.url, baseUrl);
  let image = "";
  const rawImage = Array.isArray(fields.image) ? fields.image[0] : fields.image;
  const imageValue = rawImage && typeof rawImage === "object"
    ? rawImage.url || rawImage.src || ""
    : rawImage;
  if (imageValue) {
    try {
      const parsed = new URL(String(imageValue), baseUrl || undefined);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") image = parsed.toString();
    } catch { /* ignore bad image */ }
  }
  return {
    id: stableImportedId(store, url, name),
    name,
    store,
    category: categorize(name),
    categoryManual: false,
    priority: "medium",
    qtyNeeded: parseQty(fields.qtyNeeded),
    price: parsePrice(fields.price),
    url,
    image,
    note: "",
    source: "imported",
  };
}

/* ---------------- embedded-JSON extraction ---------------- */

function firstString(obj, keys) {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

function productFromObject(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const name = firstString(obj, [
    "name", "title", "productName", "itemName", "productTitle", "displayName",
    "description", // some feeds put the product name here; cleanTitle filters junk
  ]);
  if (!cleanTitle(name)) return null;

  const offers = Array.isArray(obj.offers) ? obj.offers[0] : obj.offers;
  let price = parsePrice(
    obj.price ?? obj.currentPrice ?? obj.salePrice ?? obj.priceAmount ??
    (offers && (offers.price ?? offers.lowPrice)) ??
    (obj.priceInfo && (obj.priceInfo.currentPrice ?? obj.priceInfo.price)) ??
    (obj.pricing && (obj.pricing.currentPrice ?? obj.pricing.price))
  );
  if (price === null && (obj.priceCents != null || obj.currentPriceCents != null)) {
    const cents = Number(obj.priceCents ?? obj.currentPriceCents);
    if (Number.isFinite(cents) && cents > 0) price = Math.round(cents) / 100;
  }

  const url = firstString(obj, [
    "url", "productUrl", "itemUrl", "link", "href", "permalink", "buyUrl",
    "canonicalUrl", "pdpUrl",
  ]);
  const image = obj.image ?? obj.imageUrl ?? obj.image_url ?? obj.thumbnail ??
    obj.thumbnailUrl ?? obj.images ?? obj.imageUrls;
  const qtyNeeded = obj.quantityNeeded ?? obj.qtyNeeded ?? obj.desiredQuantity ??
    obj.quantityRequested ?? obj.requestedQuantity ?? obj.needed ??
    obj.quantity ?? obj.qty;

  // A product-like record needs at least one product signal beyond a name,
  // so navigation/menu JSON doesn't flood the list.
  const hasSignal = price !== null || Boolean(url) || Boolean(image) ||
    obj.sku != null || obj.tcin != null || obj.asin != null ||
    obj.productId != null || obj.itemId != null || obj.upc != null ||
    String(obj["@type"] || "").toLowerCase() === "product";
  if (!hasSignal) return null;

  return { name, price, url, image, qtyNeeded };
}

function walkJson(value, found, budget) {
  if (budget.nodes <= 0 || value == null) return;
  budget.nodes -= 1;
  if (Array.isArray(value)) {
    for (const entry of value) walkJson(entry, found, budget);
    return;
  }
  if (typeof value !== "object") return;
  const product = productFromObject(value);
  if (product) found.push(product);
  for (const entry of Object.values(value)) walkJson(entry, found, budget);
}

function extractScriptJson(html) {
  const blobs = [];
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptPattern.exec(html)) !== null) {
    const attrs = match[1] || "";
    const body = (match[2] || "").trim();
    if (!body || body.length > 2_000_000) continue;
    const isJsonType = /type\s*=\s*["']application\/(ld\+)?json["']/i.test(attrs);
    const isNextData = /id\s*=\s*["']__NEXT_DATA__["']/i.test(attrs);
    if (isJsonType || isNextData || body.startsWith("{") || body.startsWith("[")) {
      try {
        blobs.push(JSON.parse(body));
        continue;
      } catch { /* fall through to assignment extraction */ }
    }
    // window.__SOMETHING__ = { ... }; style assignments
    const assign = body.match(/=\s*(\{[\s\S]*\}|\[[\s\S]*\])\s*;?\s*$/);
    if (assign && assign[1].length < 2_000_000) {
      try { blobs.push(JSON.parse(assign[1])); } catch { /* not JSON */ }
    }
  }
  return blobs;
}

/* ---------------- HTML link extraction ---------------- */

const PRODUCT_LINK_PATTERNS = [
  /\/dp\/[A-Z0-9]{10}/i,          // Amazon
  /\/gp\/product\/[A-Z0-9]{10}/i, // Amazon
  /\/p\/[^"'\s]*A-\d+/i,          // Target
  /\/ip\/[^"'\s]+/i,              // Walmart
  /\/gp\/[^"'\s]+/i,              // Babylist gift/product pages
  /\/items?\/[^"'\s]+/i,          // Babylist / generic
  /\/products?\/[^"'\s]+/i,       // generic
];

function isProductLink(href) {
  if (/registry|wishlist|sign-?in|cart|checkout|account|search/i.test(href)) return false;
  return PRODUCT_LINK_PATTERNS.some((pattern) => pattern.test(href));
}

function attr(tag, name) {
  const match = tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i"));
  return match ? decodeEntities(match[1]) : "";
}

function extractHtmlLinks(html, store, baseUrl) {
  const found = [];
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorPattern.exec(html)) !== null) {
    const attrs = match[1] || "";
    const inner = match[2] || "";
    const href = attr(attrs, "href");
    if (!href || !isProductLink(href)) continue;

    const imgTag = (inner.match(/<img\b[^>]*>/i) || [""])[0];
    const title =
      cleanTitle(attr(attrs, "aria-label")) ||
      cleanTitle(attr(attrs, "title")) ||
      cleanTitle(imgTag ? attr(imgTag, "alt") : "") ||
      cleanTitle(inner);
    if (!title) continue;

    // Look at the markup around the link for a price / image.
    const start = Math.max(0, match.index - 500);
    const chunk = html.slice(start, match.index + match[0].length + 900);
    const priceMatch = chunk.match(/\$\s?(\d{1,4}(?:,\d{3})*(?:\.\d{2})?)/);
    const chunkImg = (chunk.match(/<img\b[^>]*>/i) || [""])[0];
    const image = (imgTag && (attr(imgTag, "src") || attr(imgTag, "data-src"))) ||
      (chunkImg && (attr(chunkImg, "src") || attr(chunkImg, "data-src"))) || "";
    const qtyMatch = chunk.match(/(?:need(?:ed)?|qty|quantity|want)\D{0,12}(\d{1,2})\b/i);

    found.push({
      name: title,
      url: href,
      price: priceMatch ? priceMatch[1].replace(/,/g, "") : null,
      image,
      qtyNeeded: qtyMatch ? Number(qtyMatch[1]) : 1,
    });
    if (found.length >= MAX_ITEMS_PER_STORE * 2) break;
  }
  return found;
}

/* ---------------- parse one registry page ---------------- */

export function parseRegistryHtml(html, store, baseUrl) {
  const text = String(html || "").slice(0, MAX_HTML_BYTES);
  const raw = [];

  for (const blob of extractScriptJson(text)) {
    walkJson(blob, raw, { nodes: 20000 });
  }
  // HTML links supplement (or replace) whatever JSON gave us.
  raw.push(...extractHtmlLinks(text, store, baseUrl));

  const items = [];
  const seen = new Set();
  for (const fields of raw) {
    const item = makeImportedItem(store, baseUrl, fields);
    if (!item) continue;
    const key = normalizeItemUrl(item.url) || normalizeTitle(item.name);
    if (seen.has(key)) {
      // Fill gaps on the kept copy (price/image/qty) from the duplicate.
      const kept = items.find(
        (it) => (normalizeItemUrl(it.url) || normalizeTitle(it.name)) === key
      );
      if (kept) {
        if (kept.price === null && item.price !== null) kept.price = item.price;
        if (!kept.image && item.image) kept.image = item.image;
        if (!kept.url && item.url) kept.url = item.url;
        if (item.qtyNeeded > kept.qtyNeeded) kept.qtyNeeded = item.qtyNeeded;
      }
      continue;
    }
    seen.add(key);
    items.push(item);
    if (items.length >= MAX_ITEMS_PER_STORE) break;
  }
  return items;
}

/* ---------------- merge imported items into state ---------------- */

// Re-sync replaces the store's imported items. Manual items are preserved,
// purchases are preserved (matched items keep their id; a purchased item
// that vanished from the registry is kept so its buyer record survives),
// and a manually-set category wins over the auto category.
export function mergeImportedItems(state, store, imported) {
  const purchases = state.purchases || [];
  const purchasedIds = new Set(purchases.map((p) => p.itemId));
  const existingImported = state.items.filter(
    (it) => it.store === store && it.source === "imported"
  );
  const kept = state.items.filter(
    (it) => !(it.store === store && it.source === "imported")
  );

  const byUrl = new Map();
  const byTitle = new Map();
  for (const it of existingImported) {
    const urlKey = normalizeItemUrl(it.url);
    if (urlKey) byUrl.set(urlKey, it);
    byTitle.set(normalizeTitle(it.name), it);
  }
  const manualKeys = new Set();
  for (const it of kept) {
    if (it.store !== store) continue;
    const urlKey = normalizeItemUrl(it.url);
    if (urlKey) manualKeys.add(urlKey);
    manualKeys.add(normalizeTitle(it.name));
  }

  const matchedIds = new Set();
  const nextImported = [];
  let added = 0;
  let updated = 0;
  let skippedManualDuplicates = 0;

  for (const item of imported) {
    const urlKey = normalizeItemUrl(item.url);
    const titleKey = normalizeTitle(item.name);
    const match = (urlKey && byUrl.get(urlKey)) || byTitle.get(titleKey) || null;
    if (!match && ((urlKey && manualKeys.has(urlKey)) || manualKeys.has(titleKey))) {
      skippedManualDuplicates += 1;
      continue;
    }
    if (match) {
      matchedIds.add(match.id);
      updated += 1;
      nextImported.push({
        ...item,
        id: match.id, // stable id -> purchases carry over untouched
        category: match.categoryManual ? match.category : item.category,
        categoryManual: Boolean(match.categoryManual),
        priority: match.priority || item.priority,
        note: match.note || item.note || "",
      });
    } else {
      added += 1;
      nextImported.push(item);
    }
  }

  // Purchased items that disappeared from the registry stay, so the buyer
  // record and counts are never lost to a re-sync.
  let keptPurchased = 0;
  for (const it of existingImported) {
    if (!matchedIds.has(it.id) && purchasedIds.has(it.id)) {
      nextImported.push(it);
      keptPurchased += 1;
    }
  }

  const removed = existingImported.length - matchedIds.size - keptPurchased;
  return {
    items: [...kept, ...nextImported],
    added,
    updated,
    removed,
    keptPurchased,
    skippedManualDuplicates,
    importedCount: nextImported.length,
  };
}

/* ---------------- fetch one registry page ---------------- */

export async function fetchRegistryHtml(store, url, fetchImpl = fetch) {
  let current = url;
  for (let hop = 0; hop <= 3; hop += 1) {
    const check = validateRegistryUrl(store, current);
    if (!check.ok) return { ok: false, status: "invalid-url", error: check.error };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(check.url, {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html,application/xhtml+xml",
          "accept-language": "en-US,en;q=0.9",
        },
      });
    } catch (err) {
      clearTimeout(timer);
      const timedOut = err && err.name === "AbortError";
      return {
        ok: false,
        status: timedOut ? "timeout" : "fetch-error",
        error: timedOut
          ? "The store took too long to respond."
          : "Couldn't reach the store's registry page.",
      };
    }
    clearTimeout(timer);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) break;
      current = new URL(location, check.url).toString();
      continue; // re-validated at the top of the loop (SSRF guard)
    }
    if (res.status === 403 || res.status === 429 || res.status === 503) {
      return {
        ok: false,
        status: "blocked",
        error: `The store blocked the automatic fetch (HTTP ${res.status}). This is common for Amazon/Target/Walmart from server IPs — add items manually or try again later.`,
      };
    }
    if (res.status === 404) {
      return {
        ok: false,
        status: "not-found",
        error: "Registry page not found (HTTP 404) — check the link is the public/shareable registry URL.",
      };
    }
    if (!res.ok) {
      return { ok: false, status: "http-error", error: `Store returned HTTP ${res.status}.` };
    }
    const html = (await res.text()).slice(0, MAX_HTML_BYTES);
    return { ok: true, html, finalUrl: check.url };
  }
  return { ok: false, status: "redirect-loop", error: "Registry link redirected too many times." };
}

function looksLikeLoginOrCaptcha(html) {
  return /captcha|robot check|are you a robot|verify you are human|sign in to (view|see)|log in to (view|see)/i
    .test(String(html || "").slice(0, 200000));
}

/* ---------------- sync all registries ---------------- */

// Mutates a copy of state; returns { state, results } where results has one
// entry per registry: { store, name, status, count, error? }.
// status: "ok" | "no-url" | "blocked" | "not-found" | "no-items" | ...
export async function syncRegistries(state, fetchImpl = fetch, now = new Date()) {
  const next = {
    ...state,
    registries: state.registries.map((r) => ({ ...r })),
    items: state.items.map((it) => ({ ...it })),
    purchases: state.purchases || [],
  };
  const results = [];

  for (const registry of next.registries) {
    const store = registry.id;
    if (!STORE_DOMAINS[store]) continue;
    const base = { store, name: registry.name };

    if (!String(registry.url || "").trim()) {
      results.push({ ...base, status: "no-url", count: 0, error: "No registry link saved yet." });
      continue;
    }
    const check = validateRegistryUrl(store, registry.url);
    if (!check.ok) {
      registry.lastSyncError = check.error;
      results.push({ ...base, status: "invalid-url", count: 0, error: check.error });
      continue;
    }

    const fetched = await fetchRegistryHtml(store, check.url, fetchImpl);
    if (!fetched.ok) {
      registry.lastSyncError = fetched.error;
      results.push({ ...base, status: fetched.status, count: 0, error: fetched.error });
      continue; // existing items for this store are untouched
    }

    const imported = parseRegistryHtml(fetched.html, store, fetched.finalUrl);
    if (imported.length === 0) {
      const error = looksLikeLoginOrCaptcha(fetched.html)
        ? "The store asked for sign-in / a robot check, so no items could be read. Make sure the registry is public/shareable, or add items manually."
        : "No items found on that page. Make sure the link is the public/shareable registry (not a private/account page), or add items manually.";
      registry.lastSyncError = error;
      results.push({ ...base, status: "no-items", count: 0, error });
      continue; // never wipe existing items on an empty parse
    }

    const merged = mergeImportedItems(next, store, imported);
    next.items = merged.items;
    registry.lastSyncedAt = now.toISOString();
    registry.lastSyncCount = merged.importedCount;
    delete registry.lastSyncError;
    results.push({
      ...base,
      status: "ok",
      count: merged.importedCount,
      added: merged.added,
      updated: merged.updated,
      removed: merged.removed,
      keptPurchased: merged.keptPurchased,
    });
  }

  return { state: next, results };
}
