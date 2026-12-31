# Kevin & Alexis's Baby Registry

A **joint baby shower** site with **two independent gift lists** (two big tabs
at the top), each linking out to its own **Babylist, Amazon, Target, and
Walmart** registries, each with its **own password admin**. Winnie-the-Pooh
inspired Hundred Acre Wood honey styling (original artwork drawn in CSS/SVG —
no Disney images).

- **Guests** (anyone with the public link) see the list, filter/search it, click
  **Buy at …** on an item, and get a simple popup: open the link (the guest
  list for that store), find the item and buy it on that site, then come
  back, mark it as purchased, and leave their name. Guests have **no editing controls**, and
  buyer names are never sent to guest browsers — they only see how many of each
  item are still needed.
- **Admins** — List 1 and List 2 each have their own admin password. An admin
  can only edit/sync their own list and only sees buyer names for their own
  list (enforced on the server). Each admin renames their list in their admin
  panel; that name is the big tab label guests see. Pressing **Save changes**
  publishes the update immediately.

## Deploy on Netlify (one time)

1. In Netlify, choose **Add new site → Import an existing project → GitHub** and
   pick this private repo (`private-registry-list`). Authorize Netlify to access
   the repo if it asks.
2. Build settings: **build command: none (leave blank)**, **publish directory: `.`**
   (a single dot). `netlify.toml` already sets this, plus the API function, so
   you can accept the defaults.
3. Before (or right after) the first deploy, set the admin password:
   **Site configuration → Environment variables → Add a variable**
   - Key: `ADMIN_PASSWORD` — password for the **List 1** admin.
   - Key: `ADMIN_PASSWORD_2` — password for the **List 2** admin. Use a
     **different** password from List 1 (if both are the same value, List 1
     matches first). If `ADMIN_PASSWORD_2` is not set, List 2's public tab
     still works but its admin login is disabled with an explanatory message.
   - Values are checked server-side and are **not** stored in this repo.
   - If you add it after deploying, trigger **Deploys → Trigger deploy → Deploy
     site** once so the function picks it up. Until this variable is set, admin
     login is disabled with an explanatory error — the public list still works.
4. Deploy. Netlify gives you a public URL like
   `https://your-site-name.netlify.app` — that's the link to share with guests.
   You can rename the site (Site configuration → Change site name) or attach a
   custom domain later.

Data (items, registry links, purchases) is stored in **Netlify Blobs**
(store `registry`, key `state.json`), created automatically on first load with
20 starter items (5 per store). No database setup needed, and redeploying the
site never wipes the list.

## Using it

### Two lists, two admins, tab links
- Guests tap the **two large tabs** at the top to switch lists. Share a direct
  link to one family's tab with `?list=1` or `?list=2` on the site URL
  (e.g. `https://your-site.netlify.app/?list=2`).
- Each admin logs in with their own password (Admin button), lands on their
  own list, and sets **Your list name (big tab label)** at the top of the
  admin panel, then **Save changes**. Registry links, items, sync, and buyer
  names, page text, custom images, page title, and shower/due dates are
  all per-list — one admin cannot change anything on the other person's
  page (enforced on the server, not just hidden in the UI). The admin panel
  heading shows "Editing: <your list name> (your page only)".
- Existing data from before the two-list update automatically became
  **List 1** — nothing was lost. List 2 starts empty for the second family
  to fill in (paste registry links, Save, Sync).

### Add your registry links
1. Open the site and click **Admin** (top right), or go to `/#admin`.
2. Log in with your `ADMIN_PASSWORD`.
3. Each store has **two link boxes**:
   - **Sync link** — the public/shareable registry page items are pulled
     from when you press **Sync items from registries**.
   - **Guest list link** — where buy buttons and registry cards send
     guests. Paste the **Share link** from that store's registry: the
     direct guest-view list guests land on to add to cart, *not* the
     registry home/manage page you see when logged in. Leave it blank and
     buy buttons fall back to the sync link. It must be an https link on
     that store's own site (e.g. `amazon.com` for Amazon).
4. Click **Save changes**. The registry cards on the public page now link
   out to the guest list, and each item's **Buy through our … registry**
   button sends guests to that same guest list so their purchase counts
   toward the registry.

### Sync items automatically from the registries
1. Paste each store's **public/shareable** registry URL in **Registry links**
   (the link you'd send guests — not a private account page), then **Save changes**.
2. Click **Sync items from registries**. The site fetches each registry page
   server-side, pulls out its items (name, price, quantity, image, and item
   link when the page exposes them), auto-categorizes them by type
   (Diapers & Wipes, Feeding, Clothing, Nursery, Gear/Strollers & Car Seats,
   Bath & Health, Toys & Books, Other), and merges them into the list.
   Items are grouped by **Type of item** (category) by default; guests can
   switch the **Group by** toggle to Site or no grouping.
3. Re-sync any time you add things to a store registry. Re-syncing replaces
   that store's synced items but always preserves manual items, purchases,
   buyer names, and any category you set by hand. The admin panel shows each
   store's last synced time and the per-store result. Synced titles are
   shortened automatically (retailer SEO stuffing removed), item images
   are pulled in when the page exposes them, and store navigation/help
   links are filtered out — they never import as items.

**Honest limits — sync is best-effort per store:**
- Registries must be **public/shareable**; a private or sign-in-only registry
  can't be read (the site never logs in as you and never solves CAPTCHAs).
- **Babylist is not synced.** Babylist bot-blocks server fetches (403
  from datacenter IPs, homepage included) even for public lists that load
  fine in incognito, so Sync skips Babylist entirely. Babylist items come
  in via the one-tap Nyx button or screenshot import (next section). Paste the Share
  link (`my.babylist.com/<name>`) in the single Babylist guest-link box
  so buy buttons send guests to your Babylist list. **Amazon, Target, and
  Walmart often block fetches from server/datacenter IPs** (like Netlify's)
  or demand a robot check, so their sync may fail with a "blocked" message
  even with a correct link. That's the store, not your setup.
- **Target specifically:** Target's registry page is a JavaScript shell —
  the items aren't in the page HTML at all, they load through Target's
  registry API (`api.target.com/registries/v2/.../gift_givers`), which is
  exactly what Sync calls, the same way the guest page does. Either Share
  link form works in both Target boxes:
  `target.com/gift-registry/gift/<name>` or
  `target.com/gift-registry/giftgiver?registryId=…`. A public list that
  loads in an incognito/private window with no login will sync; if Sync
  ever says "blocked," Target rejected the server request (bot check) —
  that is not a login/privacy problem with your list. Try Sync again
  later, or add Target items manually.
- A failed store never wipes its existing items and never blocks the other
  stores. **Manual add/edit remains the fallback** for anything sync misses,
  and prices/quantities only appear when the registry page exposes them.

### Add Babylist items (Nyx button or screenshots)
Babylist blocks this site's server from reading registries, so Babylist
items get in one of two ways — both include the item photo:

**One tap (Nyx read it for you):** ask Nyx to refresh Babylist. Nyx's
browser can read your public Babylist registry, so Nyx updates
`nyx-babylist-import.js` in this repo with the items found (keyed by
list — `list1` / `list2`, each with `updatedAt` and `items` of
`{name, price, qty, category, image, url}`, https links only), pushes,
and Netlify redeploys. Then in admin, **Add Babylist items** →
**🍯 Import N Babylist items Nyx found** → confirm → done. No link to
copy, paste, or append. The button only ever shows/imports your own
list's items, says when you're already up to date, and is disabled with
a note when Nyx hasn't read that list yet.

**From screenshots (works on your phone):**

1. Open your Babylist registry and **screenshot the items** (scroll and
   take one screenshot per screenful; zooming in helps it read clearly).
2. In admin, **Add Babylist items** → upload the screenshot(s) →
   **Read screenshots**. The reader (Tesseract.js OCR) downloads once,
   then runs on your device — screenshots are never uploaded anywhere.
   Each item's **product photo is cropped from the screenshot**
   automatically and shown in its row.
3. Check the rows it found, fix any name/price it misread, remove or
   replace a photo if needed (item link and image link are optional —
   blank link sends guests to your Babylist list), then **Import these
   Babylist items**. Cropped photos are stored on the site (small JPEGs
   in Netlify Blobs, served at `/api/item-image/<list>/<item-id>`) so
   guests see the thumbnail on the item card. Repeat whenever your
   Babylist list changes; overlapping screenshots are deduped.

Your admin password decides which list receives the items — each admin
imports only into their own list. Importing replaces previously
imported Babylist items but preserves manual items, purchases, and your
title/category edits. An import that finds 0 items changes nothing.

**Nyx import links (invisible unless used):** Nyx's browser can read a
public Babylist registry even though the server can't, so Nyx can hand
an admin a link that carries the items:

```
<site-url>/#babylist-import=<base64url-encoded JSON>
```

The JSON payload (UTF-8, base64url without padding issues — standard
`+`/`/` replaced by `-`/`_`) is versioned:

```json
{ "v": 1, "store": "babylist",
  "items": [ { "name": "Babylist Bottle Box - Glass", "price": 36.99,
               "qty": 1, "category": "Feeding",
               "image": "https://…", "url": "https://…" } ] }
```

`name` is required (≤160 chars); `price` (number or null), `qty`
(1–99, default 1), `category`, `image`, and `url` (https only) are
optional. Caps: 200 items, 60,000 characters of encoded payload.
Opening a link strips the payload from the address bar, lists the
items for confirmation, and imports only after the admin enters their
password (which picks their list) and presses **Import items** —
cancel or a malformed link changes nothing. Guests without an admin
password cannot import. To generate one, Nyx reads the Babylist page,
builds the JSON above, base64url-encodes it, and sends
`/#babylist-import=<encoded>` to append to the site URL.

### Edit your page text
In **Page text (your list)**, each admin can edit every guest-facing line for
their own list: the big tab's small text under the list name (default
"Tap to view"; blank hides it — the tab's big label is **Your list name**
at the top of the admin panel), the subtitle under the name (e.g. the
couple's names/date line), welcome/intro message, shower date/details
line, buy-popup instructions, thank-you after marking purchased,
empty-list message, and footer text. Page title and due/shower dates at
the top of the admin panel are also per-list. Plain text only; press
**Save changes** to publish. A blank subtitle, tab small text,
shower-details line, or footer hides that line (blank shower details
falls back to your list's shower + due dates). In the buy
instructions, `{item}` fills in the gift name; in the thank-you, `{name}`
fills in the buyer's name.

### Add custom images (your character art)
In **Custom images (your list)**, upload your own PNG artwork for your
list: the header hero beside the title, the browser tab icon (the little
picture in the browser tab), a divider above the gift list, and the
footer. Each admin decorates only their own list. The big name tabs show
name + small text only.

- **Transparent PNG works best** so the character floats over the woodland
  background. JPG and WebP are also accepted; max **2 MB** per image.
- Recommended sizes: hero ~600×600px, browser tab icon ~400×400px, divider
  ~1200×300px, footer ~400×400px. Images are contained automatically, so
  they never overflow on phones.
- **Browser tab icon:** the Hundred Acre Wood sign
  (`assets/hundred-acre-wood-sign.svg`, supplied by Kevin, white background
  removed) is the default favicon for both lists. Each admin can upload
  their own icon for their list — the browser tab icon switches to match
  whichever list a visitor is viewing; removing the upload brings the
  sign back.
- Uploads and removals go live **immediately** (no Save needed) and are
  stored in Netlify Blobs, not in this repo. Other spots with no upload keep
  the built-in woodland SVG art.

### Edit the gift list
- **+ Add item** / **Edit** / **Delete** on each card (admin only). Each item has
  a name, store, category, priority, quantity needed, optional price, an
  optional direct link to the item on that store's registry, and an optional
  note (size/color/etc.).
- Direct item links are best: guests land on the exact product. Without one,
  the buy popup links to the store registry instead. Synced items are badged
  **Synced** in admin view; editing a synced item's name or category makes
  it stick across re-syncs, other synced fields refresh from the store.
- Nothing goes public until you press **Save changes**. The header shows
  "Unsaved changes" until you do, then "Saved ✓" with the time. If a save
  fails, the header says so and your edits stay in the form to retry.
  (Custom images are the exception: uploads go live immediately, and
  uploading never wipes unsaved text edits.)
- Buyer names appear on each item card in admin view only, with a **Remove**
  button per purchase.
- **Log out** when you're done, especially on a shared computer. The password
  is kept only in that browser tab's session storage.

### What guests see
The public page only: registry cards, the gift list with search/store/category/
status filters, quantities still needed, and the buy popup. The popup requires
their name before they can mark an item purchased, and quantities are validated
on the server so an item can't be over-purchased.

## Local preview (optional)

Serve the folder with any static server, e.g. `npx serve .` or
`python3 -m http.server`, and open `http://localhost:…`. With no API available
on localhost, the app runs in a local preview mode stored in your browser
(admin passwords: `admin` = List 1, `admin2` = List 2). Page-text edits and
custom-image uploads work there too — uploads are kept as data URLs in
localStorage (same 2 MB limit), so keep them small or the browser may run
out of preview storage. This fallback **only** activates on
localhost/file URLs — never on the real site.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Page structure: public list, buy popup, admin login/editor |
| `styles.css` | Styling (no external fonts/assets) |
| `app.js` | Front-end logic: rendering, filters, buy popup, admin UI |
| `netlify/functions/api.mjs` | API: public state, mark purchased, admin save + registry sync; Netlify Blobs storage |
| `netlify/lib/registry-sync.mjs` | Registry fetch/parse/merge logic (SSRF-guarded, per-store best-effort) |
| `netlify.toml` | Publish dir, functions dir, `/api/*` routing, security headers |
| `package.json` | `@netlify/blobs` dependency for the function |
