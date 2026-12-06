/**
 * waCatalog.js — the live, public product range as the WhatsApp bot and its AI
 * assistant see it: names, pack sizes with price/MRP, stock, key ingredients,
 * storefront link and a WhatsApp-compatible image URL.
 *
 * Reads the shared product cache (controllers/productController.js), so prices
 * and stock match the website within a minute.
 */
'use strict';

const { getCachedProductsQuick: getCachedProducts } = require('../controllers/productController');
const { buildSlugMap } = require('../lib/slug');
const { titleCase, keyIngredients } = require('./faqBot');

const SITE = () => (process.env.DOMAIN || 'https://alimenture.in').replace(/\/+$/, '');
const API_ORIGIN = () => (process.env.API_PUBLIC_URL || process.env.DOMAIN || '').replace(/\/+$/, '');
const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const tsMillis = (t) => (t?.toMillis ? t.toMillis() : t?._seconds ? t._seconds * 1000 : (t ? new Date(t).getTime() || 0 : 0));

/**
 * WhatsApp only renders JPEG/PNG images from a public https URL. Photos stored
 * inline are served by GET /api/products/:id/image/main (see productController).
 */
function imageUrl(p) {
  const src = typeof p.image === 'string' ? p.image : '';
  const origin = API_ORIGIN();
  if (/^data:image\/(jpe?g|png);/i.test(src) && /^https:\/\//.test(origin)) {
    return `${origin}/api/products/${encodeURIComponent(p.id)}/image/main?v=${tsMillis(p.updatedAt) || 0}`;
  }
  if (/^https:\/\/\S+\.(jpe?g|png)(\?\S*)?$/i.test(src)) return src;
  return null;
}

/** Live public products, newest first (same order as the shop). */
async function products() {
  const all = (await getCachedProducts()).filter((p) => p.isDraft !== true && p.isPrivate !== true);
  const slugs = buildSlugMap(all);
  return all.map((p) => {
    const raw = Array.isArray(p.variants) && p.variants.length
      ? p.variants
      : [{ weight: p.weight || '', price: p.price, mrp: p.mrp, stock: p.stock }];
    const variants = raw
      .filter((v) => Number(v.price) > 0)
      .map((v) => ({
        weight: String(v.weight || '').trim(),
        price: Number(v.price),
        mrp: Number(v.mrp) > Number(v.price) ? Number(v.mrp) : null,
        stock: Math.max(0, Math.floor(Number(v.stock) || 0)),
        inStock: Number(v.stock) > 0,
      }));
    const prices = variants.map((v) => v.price);
    return {
      id: p.id,
      name: titleCase(p.title || p.name),
      category: String(p.category || '').trim() || 'Products',
      tagline: p.description ? titleCase(p.description) : '',
      details: String(p.secondaryDescription || '').trim(),
      ingredients: keyIngredients(p),
      promises: Array.isArray(p.cleanPromises) ? p.cleanPromises.filter((x) => typeof x === 'string') : [],
      variants,
      minPrice: prices.length ? Math.min(...prices) : 0,
      inStock: variants.some((v) => v.inStock),
      featured: !!p.isFeatured,
      url: `${SITE()}/products/${slugs.get(p.id) || p.id}`,
      imageUrl: imageUrl(p),
    };
  });
}

/** "₹90 · 120 g" / "from ₹90 · 120 g / 250 g" / "Sold out". */
function priceLine(p) {
  if (!p.inStock) return 'Sold out';
  const sizes = p.variants.map((v) => v.weight).filter(Boolean);
  return `${p.variants.length > 1 ? 'from ' : ''}${money(p.minPrice)}${sizes.length ? ` · ${sizes.join(' / ')}` : ''}`;
}

/** WhatsApp-formatted product card text. */
function productText(p) {
  const lines = [`*${p.name}*`];
  if (p.tagline) lines.push(`_${p.tagline}_`);
  lines.push('');
  for (const v of p.variants) {
    const save = v.mrp ? ` ~MRP ${money(v.mrp)}~ (save ${money(v.mrp - v.price)})` : '';
    lines.push(`• ${v.weight ? `${v.weight} — ` : ''}*${money(v.price)}*${save}${v.inStock ? '' : ' · sold out'}`);
  }
  if (p.ingredients) lines.push('', `Key ingredients: ${p.ingredients}`);
  if (p.promises.length) lines.push(`✓ ${p.promises.slice(0, 3).join(' · ')}`);
  lines.push('', p.inStock ? 'In stock — order right here on WhatsApp with the buttons below.' : 'Currently sold out — check back soon.');
  lines.push(`More details: ${p.url}`);
  return lines.join('\n');
}

module.exports = { products, priceLine, productText, money };
