// qa/shop/lib/fixtures.js
//
// Products made through the API the way the office makes them, and test
// photos drawn on the spot (no image files in git).

const sharp = require('sharp');

async function photo(width, height, colour, format = 'jpeg') {
  const img = sharp({ create: { width, height, channels: 3, background: colour } });
  return format === 'png' ? img.png().toBuffer() : img.jpeg().toBuffer();
}

/** Every combination of the options ([{ name, values }]), first option outermost: [[v1, v2], ...]. */
const combinations = (options) => options.reduce((all, o) => all.flatMap((c) => o.values.map((v) => [...c, v])), [[]]);

/**
 * A product: name, details, sizes, a photo, and on sale.
 * `variants` [{ label, priceCents, stockQty, hidden }] (the sizes body, as
 * before slice 6); one "One size" row means no sizes. Or `options`
 * [{ name, values }] with `variants` [{ optionValues, priceCents?, stockQty?,
 * hidden? }] (slice 6), every combination when `variants` is left out.
 * Answers the saved product with `v`: { label → variantId } (a combination's
 * label is its values joined with " / ").
 */
async function makeProduct(api, {
  name, priceCents, taxRateId = null, variants, options = null, extra = {}, onSale = true, withPhoto = true, as = 'admin', colour = '#1f8fb0',
}) {
  const p = await api.ok('POST', '/shop/products', { body: { name }, as });
  await api.ok('PATCH', `/shop/products/${p.productId}`, { body: { priceCents, taxRateId, description: `${name}, made by the QA kit.`, ...extra }, as });
  let body;
  if (options) body = { options, variants: variants || combinations(options).map((optionValues) => ({ optionValues })) };
  else body = { hasSizes: variants.length > 1 || variants[0].label !== 'One size', variants };
  let saved = await api.ok('PUT', `/shop/products/${p.productId}/variants`, { body, as });
  if (withPhoto) {
    const form = new FormData();
    form.append('image', new Blob([await photo(900, 900, colour)], { type: 'image/jpeg' }), 'photo.jpg');
    await api.ok('POST', `/shop/products/${p.productId}/images`, { form, as });
  }
  if (onSale) saved = await api.ok('POST', `/shop/products/${p.productId}/status`, { body: { status: 'active' }, as });
  saved.v = Object.fromEntries(saved.variants.map((x) => [x.label, x.variantId]));
  return saved;
}

/** Archives the kit's products from earlier runs ("QA abcd …", "Copy of QA abcd …"), so the shop stays tidy. */
async function archiveEarlierRuns(api, as = 'admin', keepRun = null) {
  const { products } = await api.ok('GET', '/shop/products', { as });
  let n = 0;
  for (const p of products) {
    const m = /^(?:Copy of )?QA(?:-B)? ([0-9a-f]{4}) /.exec(p.name);
    if (m && m[1] !== keepRun && p.status !== 'archived') {
      await api.call('POST', `/shop/products/${p.productId}/status`, { body: { status: 'archived' }, as });
      n += 1;
    }
  }
  return n;
}

module.exports = {
  photo, makeProduct, archiveEarlierRuns, combinations,
};
