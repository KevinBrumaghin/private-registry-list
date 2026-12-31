# Kevin & Alexis's Baby Registry

One public gift list that links out to all four registries — **Babylist, Amazon,
Target, and Walmart** — with a private password admin for Kevin & Alexis.

- **Guests** (anyone with the public link) see the list, filter/search it, click
  **Buy at …** on an item, get a popup reminding them to come back, mark the item
  purchased, and leave their name, then continue to that item on the store's
  registry. Guests have **no editing controls**, and buyer names are never sent
  to guest browsers — they only see how many of each item are still needed.
- **Admin** (Kevin/Alexis) logs in with a password to edit items, registry links,
  and page text, see who bought what, and remove a purchase if someone marks the
  wrong thing. Pressing **Save changes** publishes the update to the public list
  immediately — the public link always shows the saved version.

## Deploy on Netlify (one time)

1. In Netlify, choose **Add new site → Import an existing project → GitHub** and
   pick this private repo (`private-registry-list`). Authorize Netlify to access
   the repo if it asks.
2. Build settings: **build command: none (leave blank)**, **publish directory: `.`**
   (a single dot). `netlify.toml` already sets this, plus the API function, so
   you can accept the defaults.
3. Before (or right after) the first deploy, set the admin password:
   **Site configuration → Environment variables → Add a variable**
   - Key: `ADMIN_PASSWORD`
   - Value: a password only you and Alexis know. It is checked server-side and
     is **not** stored in this repo.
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

### Add your registry links
1. Open the site and click **Admin** (top right), or go to `/#admin`.
2. Log in with your `ADMIN_PASSWORD`.
3. Paste each store's registry URL into the **Registry links** fields
   (Babylist / Amazon / Target / Walmart).
4. Click **Save changes**. The registry cards on the public page now link out,
   and any item without its own direct link falls back to its store's registry.

### Edit the gift list
- **+ Add item** / **Edit** / **Delete** on each card (admin only). Each item has
  a name, store, category, priority, quantity needed, optional price, an
  optional direct link to the item on that store's registry, and an optional
  note (size/color/etc.).
- Direct item links are best: guests land on the exact product. Without one,
  the buy popup links to the store registry instead.
- Nothing goes public until you press **Save changes**. The header shows
  "Unsaved changes" until you do.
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
(admin password: `admin`). This fallback **only** activates on
localhost/file URLs — never on the real site.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Page structure: public list, buy popup, admin login/editor |
| `styles.css` | Styling (no external fonts/assets) |
| `app.js` | Front-end logic: rendering, filters, buy popup, admin UI |
| `netlify/functions/api.mjs` | API: public state, mark purchased, admin save; Netlify Blobs storage |
| `netlify.toml` | Publish dir, functions dir, `/api/*` routing, security headers |
| `package.json` | `@netlify/blobs` dependency for the function |
