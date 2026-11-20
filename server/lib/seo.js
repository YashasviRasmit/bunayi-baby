// Search engines and link previews (WhatsApp, Instagram, Google): each page gets its own title,
// description and canonical address in the HTML the server sends, a sitemap lists every public page,
// and product pages carry schema.org Product data. Page titles match what the shop shows in the tab.
//
// Category pages must match CATEGORIES in public/js/lib.js and APP_ROUTES in server/server.js.

const SITE = 'Bunayi Baby';
const HOME_TITLE = 'Bunayi Baby · Handmade Crochet Treasures';
const HOME_DESCRIPTION = 'Bunayi Baby makes handmade crochet keychains, flowers and tiny companions. A little love, stitched into every loop.';

/** Public pages that are not products: path -> [tab title, description]. */
const PAGES = {
  '/shop': ['Shop All', 'Every handmade crochet piece in one place: keychains, flowers and tiny companions.'],
  '/keychains': ['Keychains', 'Tiny crochet friends for your keys, bags and zips - strawberries, sunflowers, turtles and more.'],
  '/floral-collection': ['Floral Collection', 'Sunflowers, daisies, roses and mini bouquets, stitched petal by petal.'],
  '/cute-characters': ['Cute Characters', 'Turtles, butterflies, ladybugs and other tiny friends with big personalities.'],
  '/custom-orders': ['Custom Orders', 'Your colours, your idea, crocheted by hand. See past custom pieces and how to order one.'],
  '/our-story': ['Our Story', 'Not just yarn: how every Bunayi Baby piece is made by hand, one stitch at a time.'],
  '/contact': ['Contact Us', 'Questions about an order or a custom request? Get in touch with Bunayi Baby.'],
  '/shipping': ['Shipping Information', 'How Bunayi Baby orders are made, packed and delivered across India.'],
  '/returns': ['Returns and Refunds', 'What to do if your Bunayi Baby order arrives damaged or is not what you ordered.'],
  '/faqs': ['FAQs', 'Answers to common questions about handmade crochet pieces, care and orders.'],
  '/privacy': ['Privacy Policy', 'What Bunayi Baby collects, why, and the choices you have.'],
  '/terms': ['Terms and Conditions', 'The terms for ordering from Bunayi Baby.'],
};
// Pages that are personal or have no content of their own: kept out of the sitemap.
const PRIVATE = new Set(['/checkout', '/account', '/wishlist']);
const PRIVATE_TITLES = { '/checkout': 'Checkout', '/account': 'Your account', '/wishlist': 'Wishlist' };

/** Safe inside an HTML attribute or element. */
export const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/** JSON that can sit inside a <script> element without ever closing it. */
const scriptJson = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c');

/**
 * Head tags for one page. `pathname` '' = an unknown page (404). `origin` '' = local preview: absolute
 * links (canonical, og:url, og:image, structured data) need the live https address, so they are left out.
 * Returns { title, description, type, head } with every value already escaped.
 */
export function pageMeta({ pathname, catalog, origin = '' }) {
  let title = HOME_TITLE;
  let description = HOME_DESCRIPTION;
  let type = 'website';
  let image = '';
  let jsonLd = null;
  let indexable = true;

  const product = /^\/product\/([a-z0-9-]{1,60})$/.exec(pathname || '');
  if (product) {
    const p = catalog.products.find((x) => x.id === product[1]);
    if (p) {
      title = `${p.name} · ${p.subtitle} · ${SITE}`;
      description = clip(p.description, 160);
      type = 'product';
      image = p.images[0] || '';
      if (origin) {
        jsonLd = {
          '@context': 'https://schema.org',
          '@type': 'Product',
          name: p.name,
          description: p.description,
          image: p.images.slice(0, 4).map((src) => origin + src),
          brand: { '@type': 'Brand', name: SITE },
          sku: p.id,
          // Prices are only advertised once the owner has marked them final.
          ...(catalog.store.pricesFinal ? {
            offers: {
              '@type': 'Offer',
              url: `${origin}/product/${p.id}`,
              priceCurrency: 'INR',
              price: String(p.price),
              availability: p.inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
            },
          } : {}),
        };
      }
    } else { title = `Page not found · ${SITE}`; indexable = false; }
  } else if (PAGES[pathname]) {
    [title, description] = PAGES[pathname];
    title = `${title} · ${SITE}`;
  } else if (PRIVATE.has(pathname)) {
    title = `${PRIVATE_TITLES[pathname]} · ${SITE}`;
    indexable = false;
  } else if (/^\/order\//.test(pathname || '')) {
    title = `Your order · ${SITE}`; // a private order link: never indexed, never in the sitemap
    indexable = false;
  } else if (pathname === '/') {
    const hero = catalog.products.find((x) => x.id === catalog.heroIds?.[0]) || catalog.products.find((x) => x.images.length);
    image = hero?.images[0] || '';
    if (origin) {
      jsonLd = { '@context': 'https://schema.org', '@type': 'Organization', name: SITE, url: `${origin}/`, logo: `${origin}/images/brand/favicon.svg`, sameAs: [catalog.store.social?.instagram].filter(Boolean) };
    }
  } else {
    title = `Page not found · ${SITE}`;
    indexable = false;
  }

  const tags = [];
  if (origin && indexable) {
    const url = `${origin}${pathname}`;
    tags.push(`<link rel="canonical" href="${escHtml(url)}">`, `<meta property="og:url" content="${escHtml(url)}">`);
  }
  if (origin && image) tags.push(`<meta property="og:image" content="${escHtml(origin + image)}">`);
  tags.push(`<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`, `<meta property="og:site_name" content="${SITE}">`);
  if (jsonLd) tags.push(`<script type="application/ld+json">${scriptJson(jsonLd)}</script>`);
  return { title: escHtml(title), description: escHtml(description), type, head: tags.join('') };
}

/** sitemap.xml: home, the public pages and every product. */
export function sitemapXml({ catalog, origin }) {
  const paths = ['/', ...Object.keys(PAGES), ...catalog.products.map((p) => `/product/${p.id}`)];
  const urls = paths.map((p) => `  <url><loc>${escHtml(origin + p)}</loc></url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** robots.txt from public/robots.txt, plus the sitemap's address when the live address is known. */
export function robotsTxt(base, origin) {
  const text = base.replace(/\s*Sitemap:.*$/gim, '').trimEnd();
  return origin ? `${text}\n\nSitemap: ${origin}/sitemap.xml\n` : `${text}\n`;
}
