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

// Guest list link: same https + store-domain rule as the sync link, so a
// pasted share link must still land on that store (clear error otherwise).
export function validateGuestUrl(store, value) {
  if (!String(value || "").trim()) return { ok: true, url: "" };
  const check = validateRegistryUrl(store, value);
  if (!check.ok) {
    return { ok: false, error: check.error.replace("Registry link", "Guest list link") };
  }
  return check;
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
    if (value.cents != null) { const c=Number(value.cents); return Number.isFinite(c)&&c>0?Math.round(c)/100:null; }
    return parsePrice(value.amount ?? value.value ?? value.price ?? value.currentPrice ?? value.current_price);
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
  // Amazon / retailer header, footer, help and account navigation. These
  // appear in embedded page JSON with a name + link and must never import.
  "contact customer service", "customer service", "help", "help section",
  "visit our help section", "new releases", "open all categories menu",
  "all categories", "shop by department", "returns and orders",
  "returns orders", "your orders", "orders", "view mail cards",
  "view gift cards", "gift cards", "works with alexa", "alexa",
  "account", "your account", "account lists", "your lists", "your registry",
  "prime", "try prime", "sell", "sell on amazon", "best sellers",
  "todays deals", "today s deals", "deals", "coupons", "weekly ad",
  "store locator", "find a store", "track order", "track your order",
  "pickup", "delivery", "shipping", "free shipping", "customer reviews",
  "questions answers", "privacy policy", "terms of use", "accessibility",
  "skip to main content", "skip to content", "menu", "close menu",
  "back to top", "see more", "show more", "show less", "read more",
  "departments", "categories", "browse", "explore", "discover",
  "amazon baby registry", "target baby registry", "walmart baby registry",
  "pottery barn kids baby registry", "other baby registries", "i purchased this",
  "amazon business", "amazon business card", "business card",
  "business prime", "amazon prime card", "prime card", "credit card",
  "store card", "rewards card",
]);

const JUNK_TITLE_PATTERNS = [
  /^(open|close|view|visit|shop|browse|explore|see|show|find|track|manage|create|sign|log)\b.*\b(menu|help|account|orders?|cards?|categories|department|store|registry|lists?|cart)\b/i,
  /\b(customer service|help section|returns (&|and) orders|works with alexa|all categories menu)\b/i,
  /^(help|menu|account|cart|checkout|orders?|deals?|coupons?|gift cards?)$/i,
  // Store promo / financial-product cards (e.g. "Amazon Business Card")
  // ride along in registry page JSON with product-like links.
  /\b(amazon business|business prime|business card|prime card|credit card|store card|rewards card)\b/i,
  /^(amazon|target|walmart|babylist)\s+(business|prime|credit|rewards)\b/i,
];

// True for navigation/help/account labels that are never products.
export function isJunkTitle(value) {
  const normalized = normalizeTitle(stripTags(value));
  if (!normalized) return true;
  if (GENERIC_TITLES.has(normalized)) return true;
  return JUNK_TITLE_PATTERNS.some((pattern) => pattern.test(normalized));
}

function cleanTitle(value) {
  const title = stripTags(value).replace(/\s+/g, " ").trim().slice(0, 300);
  if (title.length < 3) return "";
  if (!/[a-z]/i.test(title)) return "";
  if (isJunkTitle(title)) return "";
  if (/^(add to|sign in|create|manage|find a|search)\b/i.test(title)) return "";
  return title;
}

// Shorten retailer SEO titles to brand + product + key variant.
// "Pampers Swaddlers Diapers Size 1, 198 Count - Absorbent ... (Pack of 1)"
//   -> "Pampers Swaddlers Diapers Size 1"
export function simplifyTitle(value) {
  let title = stripTags(value).replace(/\s+/g, " ").trim();
  title = title.replace(/^(amazon\.com|target\.com|walmart\.com|babylist)\s*[:|-]\s*/i, "");
  // Bracketed / parenthetical pack counts and marketing asides.
  title = title.replace(/\[[^\]]*\]/g, " ").replace(/\([^)]*\)/g, " ");
  // Cut feature-spam segments after a separator, keeping a short
  // "Brand - Product" lead-in together.
  const segments = title.split(/\s+(?:[-–—|])\s+|\s+:\s+/).map((s) => s.trim()).filter(Boolean);
  if (segments.length > 1) {
    title = segments[0].length >= 12 || !segments[1]
      ? segments[0]
      : `${segments[0]} ${segments[1]}`;
  }
  // Drop trailing count/pack phrases and long comma feature lists.
  title = title
    .replace(/,?\s*\b\d+\s*(count|ct|pack|packs|pieces?|pcs)\b.*$/i, "")
    .replace(/,?\s*\bpack of \d+\b.*$/i, "")
    .replace(/,?\s*\bset of \d+\b.*$/i, "");
  if (title.length > 70 && title.includes(",")) {
    const beforeComma = title.slice(0, title.indexOf(",")).trim();
    if (beforeComma.length >= 20) title = beforeComma;
  }
  title = title.replace(/\s+/g, " ").replace(/[\s,;:|–—-]+$/g, "").trim();
  if (title.length > 70) {
    const cut = title.slice(0, 70);
    const lastSpace = cut.lastIndexOf(" ");
    title = (lastSpace >= 30 ? cut.slice(0, lastSpace) : cut)
      .replace(/[\s,;:|–—-]+$/g, "").trim();
  }
  // Never simplify a real title away to nothing.
  return title.length >= 3 ? title : stripTags(value).slice(0, 70).trim();
}

// Help/nav/category/search/account URLs are never product pages.
export function isJunkUrl(value, baseUrl) {
  const raw = String(value || "").trim();
  if (!raw) return false;
  if (/^(javascript|data):/i.test(raw)) return true;
  let parsed;
  try {
    // Relative product URLs ("/gp/...") need a dummy base to parse; without
    // it they looked like junk and real items were dropped.
    parsed = new URL(raw, baseUrl || "https://placeholder.invalid/");
  } catch {
    return true;
  }
  const path = parsed.pathname.toLowerCase();
  // Amazon Business / category-browse promo paths are never registry items,
  // even when they carry a product-looking id.
  if (/\/(business|gp\/business)(\/|$)/i.test(path)) return true;
  if (/^\/b\//i.test(path) && !/\/(dp|gp\/product)\/[a-z0-9]{10}/i.test(path)) return true;
  if (/\/(help|gp\/help|contact|customer-service|account|your-account|orders?|returns?|cart|checkout|sign-?in|login|search|s\?|browse|category|categories|departments?|deals?|coupons?|gift-?cards?|alexa|prime|sell|registry|wishlist|lists?)(\/|$)/i.test(path)) {
    // A registry URL itself is not an item; product paths win below.
    if (!/\/(dp|gp\/product)\/[a-z0-9]{10}/i.test(path)) return true;
  }
  if (/^(javascript|data):/i.test(raw)) return true;
  return false;
}

// Store-specific product URL shapes.
export function isProductUrl(store, value, baseUrl) {
  const raw = String(value || "").trim();
  if (!raw || isJunkUrl(raw, baseUrl)) return false;
  let path = raw;
  try {
    path = new URL(raw, baseUrl || undefined).pathname;
  } catch { /* keep raw */ }
  switch (store) {
    case "amazon":
      return /\/(dp|gp\/product)\/[A-Z0-9]{10}(?:\/|$)/i.test(path);
    case "target":
      return /\/p\/.*A-\d+/i.test(path);
    case "walmart":
      return /\/ip\/[^/]+/i.test(path);
    case "babylist":
      return /\/(gp|items?|products?)\/[^/]+/i.test(path);
    default:
      return /\/(dp|gp\/product)\/[A-Z0-9]{10}|\/p\/.*A-\d+|\/ip\/|\/(gp|items?|products?)\//i.test(path);
  }
}


// A captured href carries registry context if its path/query reference the
// registry (Amazon ref=br_*, registryId params, baby-reg/gift-registry
// paths, list ids...). Those hrefs are preserved exactly as buyUrl so a
// purchase can be credited to the registry; the canonical product URL is
// kept separately in url for dedupe/display.
export function hasRegistryContext(value, baseUrl) {
  const raw = String(value || "").trim();
  if (!raw) return false;
  let parsed;
  try {
    parsed = new URL(raw, baseUrl || undefined);
  } catch {
    return false;
  }
  if (/\/(baby-reg|gift-registry|registry|registries|wishlist|hz\/wishlist|list)\//i.test(parsed.pathname)) {
    return true;
  }
  for (const [key, val] of parsed.searchParams.entries()) {
    if (/registry|reg[_-]?id|list[_-]?id|wishlist|gift/i.test(key)) return true;
    if (/^ref_?$/i.test(key) && /(^|_)br(_|$)|registry/i.test(val)) return true;
  }
  return /[?&]ref_?=br_/i.test(raw);
}

export function preserveBuyUrl(value, baseUrl) {
  const raw = String(value || "").trim();
  if (!raw || !hasRegistryContext(raw, baseUrl)) return "";
  try {
    const parsed = new URL(raw, baseUrl || undefined);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return parsed.toString(); // exact href, registry params intact
  } catch {
    return "";
  }
}

function upgradeImageUrl(value) {
  let image = String(value || "").trim();
  if (!image) return "";
  // Amazon CDN size modifiers: ._AC_SL1500_. / ._SX679_. etc. -> a
  // consistent thumbnail-friendly size.
  if (/media-amazon\.com|ssl-images-amazon\.com/i.test(image)) {
    image = image.replace(/\._[A-Za-z0-9_,]+_\./, "._AC_SL500_.");
  }
  return image;
}

function makeImportedItem(store, baseUrl, fields) {
  const rawName = cleanTitle(fields.name);
  if (!rawName || isJunkTitle(rawName)) return null;
  if (fields.url && isJunkUrl(fields.url, baseUrl) && !isProductUrl(store, fields.url, baseUrl)) {
    return null;
  }
  const name = simplifyTitle(rawName);
  if (!name || isJunkTitle(name)) return null;
  if (store === "amazon") {
    // Final gate (JSON + HTML paths): real ASIN product URL plus a price
    // or an image. Promo/nav cards that slip a product-like link through
    // one extractor die here.
    const hasPrice = parsePrice(fields.price) !== null;
    const img = Array.isArray(fields.image) ? fields.image[0] : fields.image;
    const hasImage = Boolean(img && (typeof img === "object" ? (img.url || img.src) : img));
    if (!isProductUrl(store, fields.url, baseUrl) || !(hasPrice || hasImage)) return null;
  }
  const url = normalizeItemUrl(fields.url, baseUrl);
  const buyUrl = preserveBuyUrl(fields.buyUrl || fields.url, baseUrl);
  let image = "";
  const rawImage = Array.isArray(fields.image) ? fields.image[0] : fields.image;
  const imageValue = rawImage && typeof rawImage === "object"
    ? rawImage.url || rawImage.src || ""
    : rawImage;
  if (imageValue) {
    try {
      const parsed = new URL(String(imageValue), baseUrl || undefined);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        image = upgradeImageUrl(parsed.toString());
      }
    } catch { /* ignore bad image */ }
  }
  return {
    id: stableImportedId(store, url, name),
    name,
    store,
    category: categorize(name),
    categoryManual: false,
    nameManual: false,
    priority: "medium",
    qtyNeeded: parseQty(fields.qtyNeeded),
    price: parsePrice(fields.price),
    url,
    buyUrl,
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

function productFromObject(obj, store) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const name = firstString(obj, [
    "name", "title", "productName", "itemName", "productTitle", "displayName",
    "product_name", "item_name", "display_name", "label",
  ]);
  // Babylist marks bought items in the same payload; never re-import a
  // purchased item as still-needed.
  if (store === "babylist" && (obj.purchased === true || obj.is_purchased === true ||
      /^(purchased|completed|fulfilled)$/i.test(String(obj.status || obj.state || "")))) {
    return null;
  }
  if (!cleanTitle(name) || isJunkTitle(name)) return null;

  const offers = Array.isArray(obj.offers) ? obj.offers[0] : obj.offers;
  let price = parsePrice(
    obj.price ?? obj.currentPrice ?? obj.salePrice ?? obj.priceAmount ??
    obj.current_price ?? obj.sale_price ?? obj.lowest_price ?? obj.min_price ??
    obj.retail_price ?? obj.amount ??
    (offers && (offers.price ?? offers.lowPrice)) ??
    (obj.priceInfo && (obj.priceInfo.currentPrice ?? obj.priceInfo.price)) ??
    (obj.pricing && (obj.pricing.currentPrice ?? obj.pricing.price))
  );
  if (price === null && (obj.priceCents != null || obj.currentPriceCents != null ||
      obj.price_cents != null || obj.current_price_cents != null)) {
    const cents = Number(obj.priceCents ?? obj.currentPriceCents ??
      obj.price_cents ?? obj.current_price_cents);
    if (Number.isFinite(cents) && cents > 0) price = Math.round(cents) / 100;
  }

  const url = firstString(obj, [
    "url", "productUrl", "itemUrl", "link", "href", "permalink",
    "canonicalUrl", "pdpUrl", "product_url", "retailer_url", "buy_url",
    "external_url", "store_url", "link_url",
  ]);
  const buyUrl = firstString(obj, [
    "buyUrl", "addToCartUrl", "registryUrl", "registryItemUrl", "giftUrl",
  ]) || url;
  const image = obj.image ?? obj.imageUrl ?? obj.image_url ?? obj.thumbnail ??
    obj.thumbnailUrl ?? obj.images ?? obj.imageUrls ?? obj.primary_image_url ??
    obj.photo_url ?? obj.thumbnail_url ?? obj.picture_url ?? obj.image_src;
  const qtyNeeded = obj.quantityNeeded ?? obj.qtyNeeded ?? obj.desiredQuantity ??
    obj.quantityRequested ?? obj.requestedQuantity ?? obj.needed ??
    obj.quantity_needed ?? obj.quantity_desired ?? obj.desired_qty ??
    obj.needed_quantity ?? obj.still_needed ?? obj.needs ??
    obj.quantity ?? obj.qty;

  if (url && isJunkUrl(url) && !isProductUrl(store, url)) return null;

  // A product record needs a real product signal — a name + any link is
  // exactly what retailer nav/header JSON looks like, and that flooded
  // Kevin's Amazon sync with help/menu entries. Strictest on Amazon:
  // an ASIN (in the URL or a field) is required there.
  const asin = obj.asin ?? obj.ASIN;
  const hasId = asin != null || obj.tcin != null || obj.sku != null ||
    obj.productId != null || obj.itemId != null || obj.upc != null ||
    obj.product_id != null || obj.item_id != null || obj.variant_id != null;
  const registryItemId = obj.registry_item_id ?? obj.registryItemId ?? null;
  const productUrl = isProductUrl(store, url);
  const priceAndImage = price !== null && Boolean(image);
  let hasSignal;
  if (store === "amazon") {
    // ASIN alone is not enough: Amazon promo cards (Business/credit card)
    // appear in page JSON with product-like ids/URLs but no price/image.
    // A real registry item exposes a price and/or an image.
    hasSignal = (productUrl || asin != null) && (price !== null || Boolean(image));
  } else if (store === "target") {
    hasSignal = productUrl || obj.tcin != null || (hasId && priceAndImage);
  } else if (store === "walmart") {
    hasSignal = productUrl || (hasId && (price !== null || Boolean(image))) || priceAndImage;
  } else {
    // Babylist items often link out to other retailers, and a Babylist
    // Shop item added by hand may expose no price/image in the payload —
    // a registry-item id, or a name with any of price/image/link, is a
    // real signal there (nav labels are already junk-filtered).
    hasSignal = productUrl || priceAndImage ||
      (hasId && (price !== null || Boolean(image))) ||
      registryItemId != null ||
      (Boolean(url) && (price !== null || Boolean(image))) ||
      String(obj["@type"] || "").toLowerCase() === "product" && price !== null;
  }
  if (!hasSignal) return null;

  // Synthesize a canonical product URL from a bare id when needed.
  let finalUrl = url;
  if (!finalUrl && store === "amazon" && asin != null) {
    finalUrl = `https://www.amazon.com/dp/${String(asin).toUpperCase()}`;
  } else if (!finalUrl && store === "target" && obj.tcin != null) {
    finalUrl = `https://www.target.com/p/-/A-${obj.tcin}`;
  }
  return { name, price, url: finalUrl, buyUrl, image, qtyNeeded };
}

function walkJson(value, found, budget, store) {
  if (budget.nodes <= 0 || value == null) return;
  budget.nodes -= 1;
  if (Array.isArray(value)) {
    for (const entry of value) walkJson(entry, found, budget, store);
    return;
  }
  if (typeof value !== "object") return;
  const product = productFromObject(value, store);
  if (product) found.push(product);
  for (const entry of Object.values(value)) walkJson(entry, found, budget, store);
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

// Rails/React pages (Babylist) embed registry data in data-* attributes
// (data-react-props etc.) instead of script tags. Pull those JSON blobs
// too — entity-decoded, size-capped, parse failures ignored.
function extractDataAttrJson(html) {
  const blobs = [];
  const attrPattern = /\bdata-(?:react-)?(?:props|registry|items|page|initial-state|state)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let match;
  while ((match = attrPattern.exec(html)) !== null) {
    const raw = decodeEntities(match[1] || match[2] || "").trim();
    if (!raw || raw.length > 2_000_000 || !(raw.startsWith("{") || raw.startsWith("["))) continue;
    try { blobs.push(JSON.parse(raw)); } catch { /* not JSON */ }
    if (blobs.length >= 20) break;
  }
  return blobs;
}

/* ---------------- HTML link extraction ---------------- */

function isProductLink(store, href, baseUrl) {
  // HTML fallback requires a real product URL for that store — never a
  // nav/help/category link that merely sits near a price.
  return isProductUrl(store, href, baseUrl);
}

function attr(tag, name) {
  const match = tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i"));
  return match ? decodeEntities(match[1]) : "";
}

function imageFromImgTag(tag) {
  if (!tag) return "";
  const srcset = attr(tag, "srcset") || attr(tag, "data-srcset");
  if (srcset) {
    const candidates = srcset.split(",").map((part) => {
      const [url, descriptor] = part.trim().split(/\s+/);
      const width = descriptor && descriptor.endsWith("w") ? parseInt(descriptor, 10) : 0;
      return { url, width: Number.isFinite(width) ? width : 0 };
    }).filter((c) => c.url);
    candidates.sort((a, b) => b.width - a.width);
    if (candidates[0]) return candidates[0].url;
  }
  return attr(tag, "src") || attr(tag, "data-src") || attr(tag, "data-old-hires") || "";
}

function imageFromChunk(chunk, anchorOffset = 0) {
  // Amazon: data-a-dynamic-image='{"https://m.media-amazon.com/...":[500,500]}'
  const dynamic = chunk.match(/data-a-dynamic-image\s*=\s*(?:'([^']+)'|"([^"]+)")/i);
  if (dynamic) {
    const raw = decodeEntities(dynamic[1] || dynamic[2] || "");
    const urls = [...raw.matchAll(/https?:\/\/[^"'\s]+/g)].map((m) => m[0]);
    const amazonImg = urls.find((u) => /media-amazon\.com|ssl-images-amazon\.com/i.test(u));
    if (amazonImg) return amazonImg;
    if (urls[0]) return urls[0];
  }
  const cdn = chunk.match(/https?:\/\/m\.media-amazon\.com\/images\/[^\s"'<>]+/i) ||
    chunk.match(/https?:\/\/images-na\.ssl-images-amazon\.com\/images\/[^\s"'<>]+/i);
  if (cdn) return decodeEntities(cdn[0]);
  const imgTags = [...chunk.matchAll(/<img\b[^>]*>/gi)];
  let best = "";
  let bestDistance = Infinity;
  for (const m of imgTags) {
    const image = imageFromImgTag(m[0]);
    if (!image || /sprite|logo|icon|transparent|pixel|spacer/i.test(image)) continue;
    const distance = Math.abs(m.index - anchorOffset);
    if (distance < bestDistance) { bestDistance = distance; best = image; }
  }
  return best;
}

function extractHtmlLinks(html, store, baseUrl) {
  const found = [];
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorPattern.exec(html)) !== null) {
    const attrs = match[1] || "";
    const inner = match[2] || "";
    const href = attr(attrs, "href");
    if (!href || !isProductLink(store, href, baseUrl)) continue;

    const imgTag = (inner.match(/<img\b[^>]*>/i) || [""])[0];
    const title =
      cleanTitle(attr(attrs, "aria-label")) ||
      cleanTitle(attr(attrs, "title")) ||
      cleanTitle(imgTag ? attr(imgTag, "alt") : "") ||
      cleanTitle(inner);
    if (!title || isJunkTitle(title)) continue;

    // Look at the markup around the link for a price / image. Registry
    // cards put the image before the title link and price after it.
    const start = Math.max(0, match.index - 2500);
    const chunk = html.slice(start, match.index + match[0].length + 2500);
    const priceMatch = chunk.match(/\$\s?(\d{1,4}(?:,\d{3})*(?:\.\d{2})?)/);
    const image = imageFromImgTag(imgTag) || imageFromChunk(chunk, match.index - start);
    const qtyMatch = chunk.match(/(?:need(?:ed)?|qty|quantity|want)\D{0,12}(\d{1,2})\b/i);

    found.push({
      name: title,
      url: href,
      buyUrl: href,
      price: priceMatch ? priceMatch[1].replace(/,/g, "") : null,
      image,
      qtyNeeded: qtyMatch ? Number(qtyMatch[1]) : 1,
    });
    if (found.length >= MAX_ITEMS_PER_STORE * 2) break;
  }
  return found;
}

// Babylist guest-page cards: title heading, retailer/Babylist icon,
 // price, "I purchased this" button. The product anchor is often just
 // the image or an icon, so the generic link extractor (title must be in
 // the anchor) misses real items. Walk each "I purchased this" card
 // backwards for its title/price/image/link instead. The Purchased
 // section at the bottom is cut first so bought gifts never re-import.
export function extractBabylistCards(html, baseUrl) {
  let text = String(html || "");
  const purchasedAt = text.search(/>\s*(?:All\s+)?Purchased(?:\s+Gifts)?\s*</i);
  if (purchasedAt > 0) text = text.slice(0, purchasedAt);
  const found = [];
  const marker = /I purchased this/gi;
  let match;
  let prevEnd = 0;
  while ((match = marker.exec(text)) !== null) {
    const start = Math.max(prevEnd, match.index - 6000);
    const chunk = text.slice(start, match.index);
    prevEnd = match.index + match[0].length;

    // Title: last heading in the card, else last titled anchor / img alt.
    let title = "";
    const headings = [...chunk.matchAll(/<h[2-5]\b[^>]*>([\s\S]*?)<\/h[2-5]>/gi)];
    for (let i = headings.length - 1; i >= 0 && !title; i -= 1) {
      title = cleanTitle(headings[i][1]);
    }
    const anchors = [...chunk.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)];
    let href = "";
    for (let i = anchors.length - 1; i >= 0; i -= 1) {
      const candidate = attr(anchors[i][1], "href");
      if (!candidate || isJunkUrl(candidate, baseUrl)) continue;
      if (!title) {
        const imgTag = (anchors[i][2].match(/<img\b[^>]*>/i) || [""])[0];
        title = cleanTitle(attr(anchors[i][1], "aria-label")) ||
          cleanTitle(attr(anchors[i][1], "title")) ||
          cleanTitle(imgTag ? attr(imgTag, "alt") : "") ||
          cleanTitle(anchors[i][2]);
      }
      // Prefer a Babylist /gp/ product link, then any retailer link.
      if (/\/gp\/[^/]+/i.test(candidate)) { href = candidate; break; }
      if (!href && /^https?:\/\//i.test(candidate)) href = candidate;
    }
    if (!title || isJunkTitle(title)) continue;
    const priceMatch = chunk.match(/\$\s?(\d{1,4}(?:,\d{3})*(?:\.\d{2})?)/);
    const needsMatch = chunk.match(/(?:needs?|still needs?)\s*:?\s*(\d{1,2})\b/i);
    const image = imageFromChunk(chunk, chunk.length);
    found.push({
      name: title,
      url: href,
      buyUrl: href,
      price: priceMatch ? priceMatch[1].replace(/,/g, "") : null,
      image,
      qtyNeeded: needsMatch ? Number(needsMatch[1]) : 1,
    });
    if (found.length >= MAX_ITEMS_PER_STORE) break;
  }
  return found;
}

/* ---------------- parse one registry page ---------------- */

export function parseRegistryHtml(html, store, baseUrl) {
  const text = String(html || "").slice(0, MAX_HTML_BYTES);
  const raw = [];

  for (const blob of extractScriptJson(text)) {
    walkJson(blob, raw, { nodes: 20000 }, store);
  }
  for (const blob of extractDataAttrJson(text)) {
    walkJson(blob, raw, { nodes: 20000 }, store);
  }
  // HTML links supplement (or replace) whatever JSON gave us.
  raw.push(...extractHtmlLinks(text, store, baseUrl));
  if (store === "babylist") raw.push(...extractBabylistCards(text, baseUrl));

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
        if (!kept.buyUrl && item.buyUrl) kept.buyUrl = item.buyUrl;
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
    // Old imports carry long SEO titles; new imports are simplified.
    byTitle.set(normalizeTitle(simplifyTitle(it.name)), it);
  }
  const manualKeys = new Set();
  for (const it of kept) {
    if (it.store !== store) continue;
    const urlKey = normalizeItemUrl(it.url);
    if (urlKey) manualKeys.add(urlKey);
    manualKeys.add(normalizeTitle(it.name));
    manualKeys.add(normalizeTitle(simplifyTitle(it.name)));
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
        // An admin-edited title wins over the synced (simplified) title.
        name: match.nameManual ? match.name : item.name,
        nameManual: Boolean(match.nameManual),
        image: item.image || match.image || "",
        buyUrl: item.buyUrl || match.buyUrl || "",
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

/* ---------------- Babylist browser import (bookmarklet / paste) ----------------
 *
 * Babylist bot-blocks server fetches (403 from datacenter IPs, homepage
 * included — verified Dec 2026), so server sync often cannot read a
 * perfectly public registry. The workaround imports from the admin's own
 * browser, where Babylist loads fine: a bookmarklet extracts items from
 * the Babylist page DOM and POSTs them to the API, or the admin pastes
 * the copied page (HTML or plain text) into the admin panel. No proxy,
 * no evasion, no CAPTCHA bypass — the admin's browser reads their own
 * public registry and sends the item list to their own site.
 */

// Normalize raw bookmarklet/paste fields into imported items, deduped the
// same way parseRegistryHtml dedupes (canonical URL, else title).
export function normalizeBabylistImport(rawItems, baseUrl = "https://my.babylist.com/") {
  const items = [];
  const seen = new Map();
  for (const raw of Array.isArray(rawItems) ? rawItems.slice(0, MAX_ITEMS_PER_STORE) : []) {
    if (!raw || typeof raw !== "object") continue;
    const item = makeImportedItem("babylist", baseUrl, {
      name: raw.name || raw.title || "",
      url: raw.url || raw.href || raw.link || "",
      buyUrl: raw.buyUrl || raw.url || raw.href || raw.link || "",
      price: raw.price,
      image: raw.image || raw.img || "",
      qtyNeeded: raw.qtyNeeded ?? raw.qty ?? raw.needs ?? 1,
    });
    if (!item) continue;
    const key = normalizeItemUrl(item.url) || normalizeTitle(item.name);
    const kept = seen.get(key);
    if (kept) {
      if (kept.price === null && item.price !== null) kept.price = item.price;
      if (!kept.image && item.image) kept.image = item.image;
      if (!kept.url && item.url) kept.url = item.url;
      if (!kept.buyUrl && item.buyUrl) kept.buyUrl = item.buyUrl;
      if (item.qtyNeeded > kept.qtyNeeded) kept.qtyNeeded = item.qtyNeeded;
      continue;
    }
    seen.set(key, item);
    items.push(item);
  }
  return items;
}

const PASTE_JUNK_LINE = /^(i purchased this|purchased this|add to cart|add to registry|buy now|view( item| details)?|reserve( gift)?|group gift|cash fund|most wanted|still needed|quantity|qty|share|print|filter|sort( by)?|all gifts|gift list|registry|baby registry|babylist|amazon|target|walmart|etsy|buy buy baby|pottery barn( kids)?|crate (&|and) barrel|land of nod|anthropologie|west elm|buybuybaby)$/i;

// Plain-text paste: what Select All / Copy on a Babylist guest page gives
// on a phone. Cards copy roughly as title / store / $price / Needs: N /
// "I purchased this". Best-effort state machine over lines; the Purchased
// section is cut so bought gifts never re-import.
export function parseBabylistPasteText(text) {
  const rawLines = String(text || "").split(/\r?\n/);
  const found = [];
  let candidate = null;
  const flush = () => {
    if (candidate && candidate.name) found.push(candidate);
    candidate = null;
  };
  for (const rawLine of rawLines) {
    const line = decodeEntities(rawLine).replace(/\s+/g, " ").trim()
      .replace(/^[-•*]\s*/, "");
    if (!line) continue;
    if (/^(all\s+)?purchased(\s+gifts)?$/i.test(line)) break;
    if (/^i purchased this$/i.test(line)) { flush(); continue; }
    const needs = line.match(/^(?:still\s+)?needs?\s*:?\s*(\d{1,2})\b/i) ||
      line.match(/\bneeds?\s*:?\s*(\d{1,2})\b/i);
    const price = line.match(/\$\s?(\d{1,4}(?:,\d{3})*(?:\.\d{2})?)/);
    if (/^https?:\/\/\S+$/i.test(line)) {
      if (candidate && !candidate.url) candidate.url = line;
      continue;
    }
    if (needs && line.length < 60 && !price) {
      if (candidate) candidate.qtyNeeded = Number(needs[1]);
      continue;
    }
    if (price) {
      const before = line.slice(0, price.index).replace(/[\s:·|-]+$/, "").trim();
      if (!candidate && before && !PASTE_JUNK_LINE.test(before)) {
        candidate = { name: before, price: null, qtyNeeded: 1, url: "", image: "" };
      }
      if (candidate && candidate.price === null) {
        candidate.price = price[1].replace(/,/g, "");
        if (needs) candidate.qtyNeeded = Number(needs[1]);
      }
      continue;
    }
    if (PASTE_JUNK_LINE.test(line) || line.length < 3 || !/[a-z]/i.test(line)) continue;
    if (/^(needs?|purchased|quantity)\b/i.test(line)) continue;
    // A plausible title line. If the current candidate already has a
    // price, this starts the next card; otherwise it may be a brand line
    // followed by the product title, so join them.
    if (candidate && candidate.price !== null) flush();
    if (!candidate) {
      candidate = { name: line, price: null, qtyNeeded: 1, url: "", image: "" };
    } else if ((candidate.name + " " + line).length <= 140) {
      candidate.name = candidate.name + " " + line;
    }
    if (found.length >= MAX_ITEMS_PER_STORE) break;
  }
  flush();
  return found.slice(0, MAX_ITEMS_PER_STORE);
}

// Paste import entry point: copied page HTML (view-source / desktop copy)
// goes through the full Babylist parser; plain copied text goes through
// the line parser. Either way the result is normalized imported items.
export function parseBabylistPaste(text, baseUrl = "https://my.babylist.com/") {
  const input = String(text || "").slice(0, MAX_HTML_BYTES);
  if (!input.trim()) return [];
  const looksHtml = /<\/?(html|body|div|section|article|a|h[1-6]|script|img)\b/i.test(input);
  if (looksHtml) {
    const items = parseRegistryHtml(input, "babylist", baseUrl);
    if (items.length) return items;
    // HTML that parsed to nothing: fall back to its visible text.
    const asText = input
      .replace(/<script[\s\S]*?<\/script>/gi, "\n")
      .replace(/<style[\s\S]*?<\/style>/gi, "\n")
      .replace(/<\/(p|div|section|article|li|h[1-6]|a|button)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ");
    return normalizeBabylistImport(parseBabylistPasteText(decodeEntities(asText)), baseUrl);
  }
  return normalizeBabylistImport(parseBabylistPasteText(input), baseUrl);
}

// Merge browser-imported Babylist items into a list with exactly the sync
// rules: imported items replace prior Babylist imports, manual items and
// purchases are preserved, admin title/category edits stick. Callers must
// reject a 0-item import before calling this so existing items are kept.
export function importBabylistIntoList(list, imported, now = new Date()) {
  const merged = mergeImportedItems(list, "babylist", imported);
  list.items = merged.items;
  const registry = (list.registries || []).find((r) => r.id === "babylist");
  if (registry) {
    registry.lastSyncedAt = now.toISOString();
    registry.lastSyncCount = imported.length;
    delete registry.lastSyncError;
  }
  return { ...merged, count: imported.length };
}

/* ---------------- fetch one registry page ---------------- */

// Full browser-like header set. Target/Akamai (and Amazon/Walmart) are far
// more likely to serve a login/robot page to a bare fetch; realistic
// headers reduce false "login" responses for genuinely public lists.
// This is not a CAPTCHA bypass: if the store still challenges, we report
// blocked and stop.
function browserHeaders(store, cookies) {
  const headers = {
    "user-agent": USER_AGENT,
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
    "accept-encoding": "gzip, deflate, br",
    "cache-control": "no-cache",
    pragma: "no-cache",
    "upgrade-insecure-requests": "1",
    "sec-ch-ua": '"Chromium";v="131", "Google Chrome";v="131", "Not_A Brand";v="24"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "document",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": "none",
    "sec-fetch-user": "?1",
  };
  if (store === "target") headers.referer = "https://www.target.com/";
  if (store === "babylist") headers.referer = "https://www.babylist.com/";
  if (cookies && cookies.size) {
    headers.cookie = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  return headers;
}

function collectCookies(res, cookies) {
  let added = false;
  let raw = [];
  try {
    if (typeof res.headers.getSetCookie === "function") raw = res.headers.getSetCookie() || [];
  } catch { /* ignore */ }
  if (!raw.length) {
    const single = res.headers.get("set-cookie");
    if (single) raw = [single];
  }
  for (const line of raw) {
    const pair = String(line).split(";")[0];
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (name && cookies.get(name) !== value) { cookies.set(name, value); added = true; }
  }
  return added;
}

export async function fetchRegistryHtml(store, url, fetchImpl = fetch) {
  let current = url;
  const cookies = new Map();
  let cookieRetryUsed = false;
  for (let hop = 0; hop <= 5; hop += 1) {
    const check = validateRegistryUrl(store, current);
    if (!check.ok) return { ok: false, status: "invalid-url", error: check.error };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(check.url, {
        redirect: "manual",
        signal: controller.signal,
        headers: browserHeaders(store, cookies),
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
    const gotCookies = collectCookies(res, cookies);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) break;
      // Redirects are re-validated at the top of the loop (SSRF guard).
      current = new URL(location, check.url).toString();
      continue;
    }
    if (res.status === 403 || res.status === 429 || res.status === 503) {
      // Akamai/Target often set cookies on the challenge response and let
      // a cookie-bearing retry through. One retry only; no CAPTCHA solving.
      if (gotCookies && !cookieRetryUsed) {
        cookieRetryUsed = true;
        current = check.url;
        continue;
      }
      return {
        ok: false,
        status: "blocked",
        error: blockedError(store, `HTTP ${res.status}`),
      };
    }
    if (res.status === 404) {
      return {
        ok: false,
        status: "not-found",
        error: notFoundError(store),
      };
    }
    if (!res.ok) {
      return { ok: false, status: "http-error", error: `Store returned HTTP ${res.status}.` };
    }
    const html = (await res.text()).slice(0, MAX_HTML_BYTES);
    // A 200 can still be a robot/login interstitial. If it set cookies and
    // looks like a challenge, retry once with those cookies before giving up.
    if (gotCookies && !cookieRetryUsed && classifyEmptyPage(html) === "blocked") {
      cookieRetryUsed = true;
      current = check.url;
      continue;
    }
    return { ok: true, html, finalUrl: check.url };
  }
  return { ok: false, status: "redirect-loop", error: "Registry link redirected too many times." };
}

/* ---------------- candidate URLs + error classification ---------------- */

function storeLabel(store) {
  return { babylist: "Babylist", amazon: "Amazon", target: "Target", walmart: "Walmart" }[store] || "The store";
}

export function blockedError(store, detail = "") {
  const label = storeLabel(store);
  const suffix = detail ? ` (${detail})` : "";
  if (store === "target") {
    return `Target blocked the sync request${suffix} — Target loads registry items through its app API and rejected that request from this server. Your list may still be public (if the link loads in an incognito/private window with no login, it is); this is not a login problem. Try Sync again later, or add Target items manually.`;
  }
  if (store === "babylist") {
    return `Babylist refused the sync request${suffix} — Babylist bot-blocks server fetches, so Sync usually cannot read it even when your list is public and loads fine in incognito. Use "Import from Babylist" in the admin panel instead: the bookmarklet (desktop) or paste import (phone) reads your registry in your own browser and sends the items here. Also make sure no registry password is set (Settings > Visibility & privacy).`;
  }
  return `${label} blocked the automatic fetch${suffix}. Your list may still be public — this is the store blocking server fetches. Try the Share/guest-view link in both link boxes, or add items manually.`;
}

export function notFoundError(store) {
  const label = storeLabel(store);
  if (store === "target") {
    return "Target registry not found or private. Use the Share button link (target.com/gift-registry/giftgiver?registryId=…) in both Target boxes and test it in an incognito/private window — it should load with no login.";
  }
  if (store === "babylist") {
    return "Babylist registry not found. Paste the Share link (my.babylist.com/<name>) into both Babylist boxes — if you renamed the registry, old links stop working — and test it in an incognito/private window with no login.";
  }
  return `${label} registry not found or private — check the link is the public/shareable Share link.`;
}

// Classify a page that yielded ZERO items. Sign-in text alone means
// nothing (every retailer page has sign-in links); only strong block /
// private / not-found signals count, and callers only use this when the
// parse found no items at all.
export function classifyEmptyPage(html) {
  const text = String(html || "").slice(0, 300000);
  if (/captcha|px-captcha|are you a robot|robot check|verify you are human|unusual traffic|access denied|request blocked|bot detection|akamai|security check|please verify/i.test(text)) {
    return "blocked";
  }
  if (/something'?s missing|we can'?t find what you'?re looking for/i.test(text)) {
    return "blocked";
  }
  if (/registry (is )?private|this registry is private|registry not found|couldn'?t find (that|the|your) registry|registry (has been )?(removed|deleted)|page not found/i.test(text)) {
    return "not-found";
  }
  // NOTE: a Target gift-registry page is a JS shell — items load via
  // Target's app API, so the HTML legitimately contains sign-in links and
  // zero items for a perfectly public list. Never classify that as
  // login/private; the API path below is the real Target sync.
  return "no-items";
}

function targetRegistryId(value) {
  try {
    const parsed = new URL(String(value || ""));
    for (const key of ["registryId", "registryid", "registry_id", "regId", "id"]) {
      const v = parsed.searchParams.get(key);
      if (v && /^[A-Za-z0-9_-]{4,}$/.test(v)) return v;
    }
    const m = parsed.pathname.match(/gift-registry\/(?:giftgiver|gift|registry)\/([A-Za-z0-9_-]{4,})/i);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

function targetGiftSlug(value) {
  try {
    const parsed = new URL(String(value || ""));
    const m = parsed.pathname.match(/gift-registry\/gift\/([^/?#]+)/i);
    return m ? decodeURIComponent(m[1]) : "";
  } catch {
    return "";
  }
}

const BABYLIST_RESERVED = new Set([
  "gp", "list", "find", "hello-baby", "shop", "registry", "registries",
  "login", "sign-in", "signup", "settings", "account", "cart", "checkout",
  "search", "guides", "about", "help", "privacy", "terms",
]);

// Babylist share links come in two forms for the same registry:
// my.babylist.com/<slug> (canonical guest page) and
// babylist.com/list/<slug>. Extract the slug from either.
export function babylistSlug(value) {
  try {
    const parsed = new URL(String(value || ""));
    if (!/(^|\.)babylist\.com$/i.test(parsed.hostname)) return "";
    const parts = parsed.pathname.split("/").filter(Boolean);
    let slug = "";
    if (parts.length >= 2 && parts[0].toLowerCase() === "list") slug = parts[1];
    else if (parts.length === 1) slug = parts[0];
    slug = decodeURIComponent(slug || "");
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(slug)) return "";
    if (BABYLIST_RESERVED.has(slug.toLowerCase())) return "";
    return slug;
  } catch {
    return "";
  }
}

// Ordered, deduped, validated URLs to try for one registry. The sync link
// may be an owner/manage URL while the guest link is the real share link
// (or vice versa), so sync tries both, plus Target's normalized
// giftgiver guest-view URL derived from any registryId it can find.
export function candidateRegistryUrls(store, registry) {
  const raw = [];
  const syncUrl = String((registry && registry.url) || "").trim();
  const guestUrl = String((registry && registry.guestUrl) || "").trim();
  if (store === "target") {
    if (syncUrl) raw.push(syncUrl);
    for (const source of [syncUrl, guestUrl]) {
      const id = targetRegistryId(source);
      if (id) raw.push(`https://www.target.com/gift-registry/giftgiver?registryId=${encodeURIComponent(id)}`);
    }
    if (guestUrl) raw.push(guestUrl);
    for (const source of [syncUrl, guestUrl]) {
      const slug = targetGiftSlug(source);
      if (slug) raw.push(`https://www.target.com/gift-registry/gift/${encodeURIComponent(slug)}`);
    }
  } else if (store === "babylist") {
    // Canonical guest form first, then the /list/ form, then whatever
    // was pasted — one form being refused doesn't end the sync.
    const slug = babylistSlug(syncUrl) || babylistSlug(guestUrl);
    if (slug) {
      raw.push(`https://my.babylist.com/${encodeURIComponent(slug)}`);
      raw.push(`https://www.babylist.com/list/${encodeURIComponent(slug)}`);
    }
    if (syncUrl) raw.push(syncUrl);
    if (guestUrl) raw.push(guestUrl);
  } else {
    if (syncUrl) raw.push(syncUrl);
    if (guestUrl) raw.push(guestUrl);
  }
  const seen = new Set();
  const candidates = [];
  for (const value of raw) {
    const check = validateRegistryUrl(store, value);
    if (!check.ok || seen.has(check.url)) continue;
    seen.add(check.url);
    candidates.push(check.url);
  }
  return candidates;
}

/* ---------------- Target registry API ----------------
 *
 * Target's gift-registry page is a JavaScript shell: the HTML contains no
 * items at all (verified live against a public registry, Dec 2026). The
 * page resolves the custom slug via
 *   GET  api.target.com/registries/v2/custom_urls/<slug>
 * then loads items via
 *   POST api.target.com/registries/v2/<registry_id>/gift_givers
 * with the public web api key embedded in the page config. We do exactly
 * what the guest page does — public list, no login, no CAPTCHA bypass.
 * The key is extracted from the fetched page when possible so a rotation
 * doesn't break sync; the constant is only a fallback (it is the public
 * client key Target ships to every browser).
 */
const TARGET_FALLBACK_API_KEY = "a85fa3a4f72483a59c54a7ac8c223fa4d16588c7";
const TARGET_LOCATION_ID = 3991; // Target's own web default

export function extractTargetApiKey(html) {
  const match = String(html || "").match(/apiKey\\?"\s*:\s*\\?"([a-f0-9]{40})/i);
  return match ? match[1] : "";
}

function targetSlugAndId(registry) {
  let slug = "";
  let registryId = "";
  for (const source of [registry?.url, registry?.guestUrl]) {
    const value = String(source || "").trim();
    if (!value) continue;
    if (!slug) slug = targetGiftSlug(value);
    if (!registryId) {
      try {
        const parsed = new URL(value);
        const param = parsed.searchParams.get("registryId") ||
          parsed.searchParams.get("registry_id") || "";
        if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(param) || /^\d{10,}$/.test(param)) {
          registryId = param;
        }
      } catch { /* ignore */ }
    }
  }
  // Sanitize before interpolating into an API path (SSRF / injection guard).
  if (slug && !/^[A-Za-z0-9_-]{1,80}$/.test(slug)) slug = "";
  if (registryId && !/^[A-Za-z0-9-]{4,64}$/.test(registryId)) registryId = "";
  return { slug, registryId };
}

export function parseTargetGiftGivers(data, registryGuestUrl) {
  const groups = data && typeof data === "object" && data.registry_items &&
    typeof data.registry_items === "object"
    ? Object.values(data.registry_items).filter(Array.isArray)
    : [];
  const items = [];
  const seen = new Set();
  for (const group of groups) {
    for (const entry of group) {
      if (!entry || typeof entry !== "object") continue;
      const inner = entry.item && typeof entry.item === "object" ? entry.item : {};
      const enrichment = inner.enrichment && typeof inner.enrichment === "object"
        ? inner.enrichment : {};
      const title = entry.title || entry.item_title ||
        inner.product_description?.title || "";
      const tcin = entry.tcin || entry.TCIN || "";
      const url = enrichment.buy_url || entry.external_product_url ||
        (tcin ? `https://www.target.com/p/-/A-${tcin}` : "");
      const image = enrichment.images?.primary_image_url ||
        inner.image_info?.primary_image?.url ||
        entry.external_product_image_url || entry.image_url || "";
      const price = entry.price && typeof entry.price === "object"
        ? entry.price.current_retail ?? entry.price.formatted_current_price
        : entry.price ?? entry.external_product_price;
      const item = makeImportedItem("target", registryGuestUrl, {
        name: title,
        url,
        // Buy through the registry guest page so the purchase counts.
        buyUrl: registryGuestUrl,
        image,
        price,
        qtyNeeded: entry.requested_quantity ?? entry.quantity_requested ?? 1,
      });
      if (!item) continue;
      const key = normalizeItemUrl(item.url) || normalizeTitle(item.name);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
      if (items.length >= MAX_ITEMS_PER_STORE) return items;
    }
  }
  return items;
}

async function targetApiJson(path, params, { method = "GET", body = null, referer = "" } = {}, fetchImpl) {
  const url = new URL(path, "https://api.target.com/");
  // SSRF guard: constructed URLs only, exact Target API host.
  if (url.hostname !== "api.target.com" || url.protocol !== "https:") {
    return { ok: false, status: "invalid-url", error: "Invalid Target API URL." };
  }
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetchImpl(url.toString(), {
      method,
      signal: controller.signal,
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/json",
        "accept-language": "en-US,en;q=0.9",
        ...(body ? { "content-type": "application/json" } : {}),
        ...(referer ? { referer } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    clearTimeout(timer);
    const timedOut = err && err.name === "AbortError";
    return {
      ok: false,
      status: timedOut ? "timeout" : "fetch-error",
      error: timedOut
        ? "Target's registry API took too long to respond."
        : "Couldn't reach Target's registry API.",
    };
  }
  clearTimeout(timer);
  const text = (await res.text()).slice(0, MAX_HTML_BYTES);
  let data = null;
  try { data = JSON.parse(text); } catch { /* non-JSON */ }
  if (res.status === 403 || res.status === 429 || res.status === 503) {
    return { ok: false, status: "blocked", httpStatus: res.status, error: blockedError("target", `HTTP ${res.status}`) };
  }
  if (res.status === 404) {
    return { ok: false, status: "not-found", httpStatus: 404, error: notFoundError("target") };
  }
  if (!res.ok && res.status !== 206) {
    return {
      ok: false,
      status: "api-error",
      httpStatus: res.status,
      error: `Target loads registry items through its app API and that request failed (HTTP ${res.status}). Your public link may still be fine — try Sync again later, or add Target items manually.`,
    };
  }
  if (!data || typeof data !== "object") {
    return {
      ok: false,
      status: "api-error",
      error: "Target's registry API returned an unreadable response. Try Sync again later, or add Target items manually.",
    };
  }
  return { ok: true, data, httpStatus: res.status };
}

// Pull Target items the way the guest page does. Returns
// { ok, items, registryId, guestUrl } or { ok:false, status, error }.
async function fetchTargetRegistryItemsWithKey(registry, fetchImpl, apiKey) {
  const { slug, registryId: idFromUrl } = targetSlugAndId(registry);
  if (!slug && !idFromUrl) {
    return {
      ok: false,
      status: "no-items",
      error: "Couldn't find a registry name or ID in that Target link. Paste the Share link (target.com/gift-registry/gift/<name> or …/giftgiver?registryId=…) into the Target boxes, then Sync again.",
    };
  }
  const guestUrl = String(registry?.guestUrl || registry?.url || "").trim() ||
    (slug ? `https://www.target.com/gift-registry/gift/${slug}` : "");
  const referer = guestUrl || "https://www.target.com/gift-registry";

  const snId = () => Math.floor(Math.random() * 0x5f5e0ff) + 1;
  const baseParams = { channel: "WEB", sub_channel: "TGTWEB", key: apiKey };

  let registryId = idFromUrl;
  if (!registryId && slug) {
    const resolved = await targetApiJson(
      `/registries/v2/custom_urls/${encodeURIComponent(slug)}`,
      { ...baseParams, sn_id: snId() },
      { referer },
      fetchImpl
    );
    if (!resolved.ok) return resolved;
    registryId = String(resolved.data.registry_id || "");
    if (!/^[A-Za-z0-9-]{4,64}$/.test(registryId)) {
      return { ok: false, status: "not-found", error: notFoundError("target") };
    }
  }

  const items = [];
  const seen = new Set();
  let itemsCount = null;
  for (let page = 1; page <= 10; page += 1) {
    const body = {
      location_id: TARGET_LOCATION_ID,
      registry_id: registryId,
      channel: "WEB",
      sub_channel: "TGTWEB",
      pricing_context: "DIGITAL",
      contents_field_group: "REGISTRY_ITEMS",
      filters: { types: ["ALL"], sub_types: ["ALL"], category: null },
      group_by: { field: "CATEGORY" },
      sort: { field: "PRICE", order: "ASCENDING" },
      page,
      per_page: 24,
    };
    const result = await targetApiJson(
      `/registries/v2/${encodeURIComponent(registryId)}/gift_givers`,
      {
        ...baseParams,
        sn_id: snId(),
        location_id: TARGET_LOCATION_ID,
        pricing_context: "DIGITAL",
        contents_field_group: "REGISTRY_ITEMS",
        page,
        per_page: 24,
      },
      { method: "POST", body, referer },
      fetchImpl
    );
    if (!result.ok) {
      if (items.length) break; // keep what earlier pages gave us
      return result;
    }
    if (itemsCount === null && Number.isFinite(Number(result.data.items_count))) {
      itemsCount = Number(result.data.items_count);
    }
    const pageItems = parseTargetGiftGivers(result.data, guestUrl);
    let fresh = 0;
    for (const item of pageItems) {
      const key = normalizeItemUrl(item.url) || normalizeTitle(item.name);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
      fresh += 1;
    }
    if (fresh === 0) break;
    if (itemsCount !== null && items.length >= itemsCount) break;
    if (pageItems.length < 24) break;
    if (items.length >= MAX_ITEMS_PER_STORE) break;
  }

  if (items.length === 0) {
    return {
      ok: false,
      status: "no-items",
      registryId,
      error: itemsCount === 0
        ? "Target registry found, but it has no items yet. Add items on Target, then Sync again."
        : "Target's registry API returned no readable items. Try Sync again later, or add Target items manually.",
    };
  }
  return { ok: true, items: items.slice(0, MAX_ITEMS_PER_STORE), registryId, guestUrl };
}


export async function fetchTargetRegistryItems(registry, fetchImpl = fetch) {
  // Fewest requests first (Target bot-checks rapid-fire calls): known
  // public web key, no page fetch. If rejected, fetch the page once for
  // a fresh key (rotation) and retry; also one short-delay retry for a
  // transient bot check.
  const first = await fetchTargetRegistryItemsWithKey(
    registry, fetchImpl, TARGET_FALLBACK_API_KEY
  );
  if (first.ok || (first.status !== "blocked" && first.status !== "api-error")) {
    return first;
  }
  const candidates = candidateRegistryUrls("target", registry);
  if (candidates.length) {
    const page = await fetchRegistryHtml("target", candidates[0], fetchImpl);
    const freshKey = page.ok ? extractTargetApiKey(page.html) : "";
    if (freshKey && freshKey !== TARGET_FALLBACK_API_KEY) {
      const retry = await fetchTargetRegistryItemsWithKey(registry, fetchImpl, freshKey);
      if (retry.ok) return retry;
      return retry.status === "blocked" ? first : retry;
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 900));
  const retry = await fetchTargetRegistryItemsWithKey(
    registry, fetchImpl, TARGET_FALLBACK_API_KEY
  );
  return retry.ok ? retry : first;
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

  // Clean up junk imported by older parser versions (nav/help labels).
  // Purchased junk is kept so its buyer record is never lost.
  const purchasedIds = new Set((next.purchases || []).map((p) => p.itemId));
  next.items = next.items.filter(
    (it) => !(it.source === "imported" && isJunkTitle(it.name) && !purchasedIds.has(it.id))
  );

  for (const registry of next.registries) {
    const store = registry.id;
    if (!STORE_DOMAINS[store]) continue;
    const base = { store, name: registry.name };

    const candidates = candidateRegistryUrls(store, registry);
    if (candidates.length === 0) {
      const hasAny = String(registry.url || "").trim() || String(registry.guestUrl || "").trim();
      const error = hasAny
        ? validateRegistryUrl(store, registry.url || registry.guestUrl).error
        : "No registry link saved yet.";
      if (hasAny) registry.lastSyncError = error;
      results.push({ ...base, status: hasAny ? "invalid-url" : "no-url", count: 0, error });
      continue;
    }

    // Target items only exist behind its app API (the page is a JS
    // shell), so try that first; HTML parsing is the fallback.
    let imported = [];
    let failure = null;
    if (store === "target") {
      const api = await fetchTargetRegistryItems(registry, fetchImpl);
      if (api.ok && api.items.length > 0) {
        imported = api.items;
      } else if (!api.ok) {
        failure = { status: api.status, error: api.error };
      }
    }

    // Try each candidate (sync link, normalized guest view, guest link)
    // until one yields items. A page containing "sign in" text still
    // succeeds when items parse — classification only applies at zero.
    for (const candidate of imported.length ? [] : candidates) {
      const fetched = await fetchRegistryHtml(store, candidate, fetchImpl);
      if (!fetched.ok) {
        failure = failure || { status: fetched.status, error: fetched.error };
        // A later candidate may work; remember the most informative error.
        if (fetched.status === "blocked") failure = { status: "blocked", error: fetched.error };
        continue;
      }
      const parsed = parseRegistryHtml(fetched.html, store, fetched.finalUrl);
      if (parsed.length > 0) { imported = parsed; failure = null; break; }
      const kind = classifyEmptyPage(fetched.html);
      const attempt = kind === "blocked"
        ? { status: "blocked", error: blockedError(store) }
        : kind === "not-found"
          ? { status: "not-found", error: notFoundError(store) }
          : {
              status: "no-items",
              error: store === "target"
                ? "No items found on that Target page. Paste the Share link (target.com/gift-registry/giftgiver?registryId=…) into both Target boxes, test it in an incognito/private window, then Sync again — or add items manually."
                : store === "babylist"
                  ? "No items found on that Babylist page. Paste the Share link (my.babylist.com/<name>) into both Babylist boxes, make sure no registry password is set, test the link in an incognito/private window, then Sync again — or add items manually."
                  : "No items found on that page. Make sure the link is the public/shareable Share link, or add items manually.",
            };
      if (!failure || attempt.status === "blocked") failure = attempt;
    }

    if (imported.length === 0) {
      const { status, error } = failure || { status: "no-items", error: "No items found." };
      registry.lastSyncError = error;
      results.push({ ...base, status, count: 0, error });
      continue; // never wipe existing items on a failed/empty sync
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
