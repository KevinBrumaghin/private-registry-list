"use strict";

/* Latest Babylist items Nyx found, per list.
 *
 * Babylist bot-blocks this site's server, but Nyx's browser can read a
 * public Babylist registry. When Kevin asks Nyx to refresh Babylist,
 * Nyx reads the registry in-browser, rewrites THIS file with the items
 * found (name, price, qty, category, image, url — image/url must be
 * https links), pushes it, and Netlify redeploys. Kevin then opens
 * Admin -> Babylist section and taps "🍯 Import Babylist items Nyx
 * found" — one tap, no link to copy or paste. The button imports only
 * into the signed-in admin's own list.
 *
 * list1 = Kevin & Alexis, list2 = the second list. A list with an
 * empty items array shows no Nyx button (screenshot import still
 * works). updatedAt is when Nyx last read that registry.
 */
window.NYX_BABYLIST_IMPORT = {
  list1: {
    updatedAt: "2026-12-31",
    source: "https://my.babylist.com/alexis-brumaghin",
    items: [
      {
        name: "Babylist Bottle Box - Glass",
        price: 36.99,
        qty: 1,
        category: "Feeding",
        // NOTE: the images.babylist.com registry image URL for this
        // item 404s (verified 2026-12-31); this is the working
        // Babylist Shop product image for the same item.
        image: "https://images.ctfassets.net/50gzycvace50/3077ebc4778fce3a2aade9bf89aa12859a6b5b207fc61965cf083a7d31ddc7ae/73032b49458cfd623d0fe101f26bcc1d/3077ebc4778fce3a2aade9bf89aa12859a6b5b207fc61965cf083a7d31ddc7ae.png?fl=progressive&fm=jpg&bg=rgb:fafafa&w=600&h=600",
        url: "https://www.babylist.com/gp/babylist-bottle-box-glass/12317.html?registryId=8b6b8e4e-eab2-11ef-bac9-0242ac120007",
      },
    ],
  },
  list2: {
    updatedAt: null,
    source: "",
    items: [],
  },
};
