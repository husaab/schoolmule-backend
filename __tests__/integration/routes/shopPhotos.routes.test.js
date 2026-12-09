// Shop product photos against the real schema. Most of this suite uses the
// local-disk driver (SHOP_IMAGES_LOCAL_DIR, a temp folder), so the stored
// files can be decoded and checked and the public local-images route tried;
// the last part switches to the Supabase driver (mocked storage) to check
// the bucket, its paths and what happens when storage fails. Test photos are
// generated here with sharp.
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-photos-'));
const DIR = path.join(BASE, 'root');
fs.mkdirSync(DIR);
process.env.SHOP_IMAGES_LOCAL_DIR = DIR; // read when server.js loads (the local-images route) and on every call

const sharp = require('sharp');
const request = require('supertest');
const { getApp } = require('../setup/integrationApp');
const supabase = require('../../../config/supabaseClient');
const logger = require('../../../logger');
const { pngBomb } = require('../../helpers/imageFixtures');
const {
  SCHOOL, pool, admin, expectStatus, newProduct,
} = require('../../helpers/shopFixtures');

const NOT_A_PHOTO = 'Use a JPEG, PNG or WebP photo.';
let JPEG; let PNG; let WEBP; let GIF;

beforeAll(async () => {
  // A 2400 × 1800 phone photo stored sideways (EXIF orientation 6), with the camera's make and a GPS position.
  JPEG = await sharp({ create: { width: 2400, height: 1800, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 20 } } })
    .jpeg({ quality: 80 })
    .withExifMerge({ IFD0: { Make: 'ExamplePhone' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '43/1 39/1 0/1' } })
    .withMetadata({ orientation: 6 })
    .toBuffer();
  PNG = await sharp({ create: { width: 900, height: 600, channels: 4, background: { r: 0, g: 90, b: 160, alpha: 1 } } }).png().toBuffer();
  WEBP = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#f5a623' } }).webp().toBuffer();
  GIF = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#336699' } }).gif().toBuffer();
});

afterAll(() => {
  fs.rmSync(BASE, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR);
  supabase._reset();
});

const upload = (productId, buffer, { filename = 'photo.jpg', contentType = 'image/jpeg', alt } = {}) => {
  const req = admin('post', `/api/shop/products/${productId}/images`);
  if (alt !== undefined) req.field('alt', alt);
  return buffer ? req.attach('image', buffer, { filename, contentType }) : req;
};
const added = async (productId, buffer, options) => (await expectStatus(upload(productId, buffer, options), 201)).body.data;
const storedFiles = () => (fs.existsSync(DIR) ? fs.readdirSync(DIR, { recursive: true }).filter((f) => f.endsWith('.webp')).sort() : []);
const fileOf = (url) => path.join(DIR, decodeURIComponent(new URL(url).pathname.replace('/api/shop/local-images/', '')));
const sizeOf = async (buffer) => {
  const m = await sharp(buffer).metadata();
  return { format: m.format, width: m.width, height: m.height, exif: m.exif, orientation: m.orientation };
};

describe('photos on local disk', () => {
  it('stores a phone JPEG as two upright WebPs without metadata, 1600 and 480 px', async () => {
    const p = await newProduct('Hoodie');
    const product = await added(p.productId, JPEG);
    expect(product.images).toEqual([{
      imageId: expect.any(String), url: expect.any(String), thumbUrl: expect.any(String), alt: null, sortOrder: 0, optionIndex: null, optionValue: null,
    }]);
    const [image] = product.images;
    const base = `http://localhost:4000/api/shop/local-images/${SCHOOL}/${p.productId}/${image.imageId}`;
    expect(image.url).toBe(`${base}.webp`);
    expect(image.thumbUrl).toBe(`${base}-thumb.webp`);
    expect(storedFiles()).toEqual([`${SCHOOL}/${p.productId}/${image.imageId}-thumb.webp`, `${SCHOOL}/${p.productId}/${image.imageId}.webp`]);

    const large = fs.readFileSync(fileOf(image.url));
    const thumb = fs.readFileSync(fileOf(image.thumbUrl));
    // Sideways 2400 × 1800 is upright 1800 × 2400, fitted to 1600 on the long side.
    expect(await sizeOf(large)).toEqual({ format: 'webp', width: 1200, height: 1600, exif: undefined, orientation: undefined });
    expect(await sizeOf(thumb)).toEqual({ format: 'webp', width: 360, height: 480, exif: undefined, orientation: undefined });
    expect(large.includes(Buffer.from('ExamplePhone'))).toBe(false);
    const { rows: [row] } = await pool().query('SELECT path, thumb_path FROM shop_product_images');
    expect(row).toEqual({ path: `${SCHOOL}/${p.productId}/${image.imageId}.webp`, thumb_path: `${SCHOOL}/${p.productId}/${image.imageId}-thumb.webp` });
  });

  it('never enlarges a PNG or WebP, and keeps the alt text', async () => {
    const p = await newProduct('Hoodie');
    let product = await added(p.productId, PNG, { filename: 'front.png', contentType: 'image/png', alt: ' <b>Navy hoodie</b>, front ' });
    expect(product.images[0].alt).toBe('Navy hoodie, front');
    expect(await sizeOf(fs.readFileSync(fileOf(product.images[0].url)))).toMatchObject({ format: 'webp', width: 900, height: 600 });
    expect(await sizeOf(fs.readFileSync(fileOf(product.images[0].thumbUrl)))).toMatchObject({ format: 'webp', width: 480, height: 320 });

    // The browser's claimed type doesn't matter: a WebP sent as a JPEG is read as what it is.
    product = await added(p.productId, WEBP, { filename: 'back.jpg', contentType: 'image/jpeg' });
    expect(product.images.map((i) => i.sortOrder)).toEqual([0, 1]);
    expect(await sizeOf(fs.readFileSync(fileOf(product.images[1].url)))).toMatchObject({ format: 'webp', width: 300, height: 200 });
    expect(await sizeOf(fs.readFileSync(fileOf(product.images[1].thumbUrl)))).toMatchObject({ format: 'webp', width: 300, height: 200 });
  });

  it('serves the files without a token, only from its folder and only WebPs', async () => {
    const p = await newProduct('Hoodie');
    const [image] = (await added(p.productId, WEBP)).images;
    const urlPath = new URL(image.url).pathname;
    const res = await request(getApp()).get(urlPath).responseType('blob');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/webp');
    expect(Buffer.compare(res.body, fs.readFileSync(fileOf(image.url)))).toBe(0);

    fs.writeFileSync(path.join(BASE, 'secret.webp'), 'outside the folder');
    fs.writeFileSync(path.join(DIR, 'notes.txt'), 'not a photo');
    for (const url of [
      '/api/shop/local-images/..%2Fsecret.webp',
      `/api/shop/local-images/${SCHOOL}/..%2F..%2Fsecret.webp`,
      '/api/shop/local-images/notes.txt',
      `/api/shop/local-images/${SCHOOL}/${p.productId}/missing.webp`,
    ]) {
      const r = await request(getApp()).get(url);
      expect([url, [403, 404].includes(r.status)]).toEqual([url, true]);
      expect(String(r.text || '')).not.toContain('outside the folder');
    }
  });

  it('takes up to 6 photos', async () => {
    const p = await newProduct('Hoodie');
    for (let i = 0; i < 6; i += 1) await added(p.productId, WEBP);
    const res = await upload(p.productId, WEBP);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ status: 'failed', message: 'A product can have up to 6 photos.' });
    expect(storedFiles()).toHaveLength(12);
    expect((await pool().query('SELECT 1 FROM shop_product_images')).rowCount).toBe(6);
  });

  it('refuses a file that is not a JPEG, PNG or WebP, whatever it claims', async () => {
    const p = await newProduct('Hoodie');
    for (const [buffer, filename, contentType] of [
      [Buffer.from('hello, I am not a photo'), 'photo.jpg', 'image/jpeg'],
      [GIF, 'animated.gif', 'image/gif'],
      [GIF, 'renamed.png', 'image/png'],
      [JPEG.subarray(0, 600), 'cut-off.jpg', 'image/jpeg'],
    ]) {
      const res = await upload(p.productId, buffer, { filename, contentType });
      expect([filename, res.status, res.body.message]).toEqual([filename, 400, NOT_A_PHOTO]);
    }
    const bomb = await upload(p.productId, pngBomb(), { filename: 'huge.png', contentType: 'image/png' });
    expect(bomb.status).toBe(400);
    expect(bomb.body.message).toMatch(/too large to use/);
    const none = await upload(p.productId, null, { alt: 'Front' });
    expect([none.status, none.body.message]).toEqual([400, 'Choose a photo to add.']);
    const wrongField = await admin('post', `/api/shop/products/${p.productId}/images`).attach('file', WEBP, { filename: 'a.webp', contentType: 'image/webp' });
    expect([wrongField.status, wrongField.body.message]).toEqual([400, NOT_A_PHOTO]);
    expect(storedFiles()).toEqual([]);
    expect((await pool().query('SELECT 1 FROM shop_product_images')).rowCount).toBe(0);
  });

  it('refuses a photo over 8 MB with 413', async () => {
    const p = await newProduct('Hoodie');
    const res = await upload(p.productId, Buffer.alloc(8 * 1024 * 1024 + 1, 1), { filename: 'big.jpg' });
    expect(res.status).toBe(413);
    expect(res.body.message).toBe('That photo is over 8 MB.');
    expect(storedFiles()).toEqual([]);
  });

  it('describes, reorders and removes photos; removing one deletes both its files', async () => {
    const p = await newProduct('Hoodie');
    await added(p.productId, PNG, { contentType: 'image/png', filename: 'a.png' });
    const [first, second] = (await added(p.productId, WEBP)).images;

    let res = await admin('post', `/api/shop/products/${p.productId}/images`).field('alt', 'x'.repeat(161)).attach('image', WEBP, { filename: 'c.webp', contentType: 'image/webp' });
    expect([res.status, res.body.message]).toEqual([400, 'Keep the photo description to 160 characters.']);

    const altUrl = `/api/shop/products/${p.productId}/images/${first.imageId}`;
    let product = (await expectStatus(admin('patch', altUrl).send({ alt: 'Front view' }), 200)).body.data;
    expect(product.images[0].alt).toBe('Front view');
    product = (await expectStatus(admin('patch', altUrl).send({}), 200)).body.data;
    expect(product.images[0].alt).toBe('Front view');
    res = await admin('patch', altUrl).send({ alt: 'x'.repeat(161) });
    expect([res.status, res.body.message]).toEqual([400, 'Keep the photo description to 160 characters.']);
    product = (await expectStatus(admin('patch', altUrl).send({ alt: '' }), 200)).body.data;
    expect(product.images[0].alt).toBeNull();
    expect((await admin('patch', `/api/shop/products/${p.productId}/images/00000000-0000-4000-8000-000000000000`).send({ alt: 'x' })).status).toBe(404);

    // The first is the cover, on the stock page too.
    product = (await expectStatus(admin('put', `/api/shop/products/${p.productId}/images/order`).send({ imageIds: [second.imageId, first.imageId] }), 200)).body.data;
    expect(product.images.map((i) => [i.imageId, i.sortOrder])).toEqual([[second.imageId, 0], [first.imageId, 1]]);
    expect((await expectStatus(admin('get', '/api/shop/stock'), 200)).body.data[0].thumbUrl).toBe(second.thumbUrl);
    for (const imageIds of [[first.imageId, first.imageId, second.imageId], ['00000000-0000-4000-8000-000000000000'], [], 'x']) {
      res = await admin('put', `/api/shop/products/${p.productId}/images/order`).send({ imageIds });
      expect([JSON.stringify(imageIds), res.status]).toEqual([JSON.stringify(imageIds), 400]);
    }
    expect((await expectStatus(admin('get', `/api/shop/products/${p.productId}`), 200)).body.data.images.map((i) => i.imageId)).toEqual([second.imageId, first.imageId]);

    expect(storedFiles()).toHaveLength(4);
    product = (await expectStatus(admin('delete', `/api/shop/products/${p.productId}/images/${first.imageId}`), 200)).body.data;
    expect(product.images.map((i) => i.imageId)).toEqual([second.imageId]);
    expect(fs.existsSync(fileOf(first.url))).toBe(false);
    expect(fs.existsSync(fileOf(first.thumbUrl))).toBe(false);
    expect(fs.existsSync(fileOf(second.url))).toBe(true);
    expect(storedFiles()).toHaveLength(2);
    expect((await admin('delete', `/api/shop/products/${p.productId}/images/${first.imageId}`)).status).toBe(404);
  });

  it("doesn't copy photos to a duplicate; deleting a product deletes its files", async () => {
    const p = await newProduct('Hoodie');
    await added(p.productId, WEBP);
    await added(p.productId, PNG, { contentType: 'image/png', filename: 'a.png' });
    const copy = (await expectStatus(admin('post', `/api/shop/products/${p.productId}/duplicate`), 201)).body.data;
    expect(copy.images).toEqual([]);
    expect(storedFiles()).toHaveLength(4);

    await expectStatus(admin('delete', `/api/shop/products/${p.productId}`), 200);
    expect(storedFiles()).toEqual([]);
    expect((await pool().query('SELECT 1 FROM shop_product_images')).rowCount).toBe(0);
  });

  it('404s for a product that is not there, before reading the file', async () => {
    const res = await upload('00000000-0000-4000-8000-000000000000', WEBP);
    expect(res.status).toBe(404);
    expect((await upload('not-an-id', WEBP)).status).toBe(404);
    expect(storedFiles()).toEqual([]);
  });
});

describe('photos in the Supabase bucket', () => {
  const uploads = () => supabase._mockStorage.upload.mock.calls.map(([p, buffer, options]) => ({ path: p, buffer, options }));
  let errorSpy;

  beforeEach(() => {
    delete process.env.SHOP_IMAGES_LOCAL_DIR;
    errorSpy = jest.spyOn(logger, 'error');
  });
  afterEach(() => {
    process.env.SHOP_IMAGES_LOCAL_DIR = DIR;
    errorSpy.mockRestore();
  });

  it('stores both copies in shop-products at <school>/<product>/<image>.webp', async () => {
    const p = await newProduct('Hoodie');
    const [image] = (await added(p.productId, JPEG)).images;
    const at = `${SCHOOL}/${p.productId}/${image.imageId}`;
    expect(supabase.storage.from).toHaveBeenCalledWith('shop-products');
    expect(uploads().map((u) => [u.path, u.options])).toEqual([
      [`${at}.webp`, { contentType: 'image/webp', cacheControl: '31536000', upsert: false }],
      [`${at}-thumb.webp`, { contentType: 'image/webp', cacheControl: '31536000', upsert: false }],
    ]);
    expect(await sizeOf(uploads()[0].buffer)).toMatchObject({ format: 'webp', width: 1200, height: 1600 });
    expect(await sizeOf(uploads()[1].buffer)).toMatchObject({ format: 'webp', width: 360, height: 480 });
    expect(image.url).toBe(`https://mock.supabase.co/storage/v1/object/public/shop-products/${at}.webp`);
    expect(image.thumbUrl).toBe(`https://mock.supabase.co/storage/v1/object/public/shop-products/${at}-thumb.webp`);

    await expectStatus(admin('delete', `/api/shop/products/${p.productId}/images/${image.imageId}`), 200);
    expect(supabase._mockStorage.remove).toHaveBeenCalledWith([`${at}.webp`, `${at}-thumb.webp`]);
    expect(storedFiles()).toEqual([]);
  });

  it('answers 502 when storage refuses an upload, keeping nothing', async () => {
    const p = await newProduct('Hoodie');
    supabase._mockStorage.upload.mockResolvedValueOnce({ data: null, error: { message: 'Bucket not found' } });
    const res = await upload(p.productId, WEBP);
    expect(res.status).toBe(502);
    expect(res.body.message).toBe("The photo couldn't be saved. Please try again.");
    expect((await pool().query('SELECT 1 FROM shop_product_images')).rowCount).toBe(0);
    expect(supabase._mockStorage.remove).toHaveBeenCalledTimes(1);
  });

  it('logs a failed removal and still answers the office', async () => {
    const p = await newProduct('Hoodie');
    const [one] = (await added(p.productId, WEBP)).images;
    await added(p.productId, WEBP);
    supabase._mockStorage.remove.mockResolvedValue({ data: null, error: { message: 'Storage is down' } });

    let res = await expectStatus(admin('delete', `/api/shop/products/${p.productId}/images/${one.imageId}`), 200);
    expect(res.body.data.images).toHaveLength(1);
    res = await expectStatus(admin('delete', `/api/shop/products/${p.productId}`), 200);
    expect(res.body.data).toEqual({ deleted: true });
    expect((await pool().query('SELECT 1 FROM shop_product_images')).rowCount).toBe(0);
    const logged = errorSpy.mock.calls.filter(([, msg]) => msg === 'Shop: a photo file could not be removed from storage');
    expect(logged).toHaveLength(2);
    expect(logged[0][0]).toMatchObject({ paths: [expect.stringContaining(one.imageId), expect.stringContaining(`${one.imageId}-thumb`)], school: SCHOOL });
  });
});
