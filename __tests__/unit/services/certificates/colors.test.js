const sharp = require('sharp');
const { suggestColors, pickColors, contrastOnWhite } = require('../../../../services/certificates/colors');

const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** A PNG of colour blocks on a transparent ground: [[hex, pixels wide]]. */
async function logo(blocks) {
  const width = blocks.reduce((sum, [, w]) => sum + w, 0);
  let left = 0;
  const composite = [];
  for (const [hex, w] of blocks) {
    composite.push({ input: { create: { width: w, height: 20, channels: 4, background: hex } }, left, top: 6 });
    left += w;
  }
  return sharp({ create: { width, height: 32, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(composite)
    .png()
    .toBuffer();
}

describe('certificate colours from a logo', () => {
  it('picks the dark colour for the text and the second colour for the accent', async () => {
    const colors = await suggestColors(await logo([['#062f6e', 40], ['#d6b25b', 12]]));
    expect(colors).toEqual({ color: '#062f6e', accent: '#d6b25b' });
  });

  it('darkens a light logo colour until text in it reads on white', async () => {
    const { color } = await suggestColors(await logo([['#38bdf8', 48]]));
    expect(contrastOnWhite(rgbOf(color))).toBeGreaterThanOrEqual(4.5);
  });

  it('gives no accent to a one-colour logo', async () => {
    expect(await suggestColors(await logo([['#14532d', 48]]))).toEqual({ color: '#14532d', accent: null });
  });

  it('answers null without a usable logo', async () => {
    expect(await suggestColors(null)).toBeNull();
    expect(await suggestColors(Buffer.from('not an image'))).toBeNull();
    expect(pickColors([])).toBeNull();
  });
});
