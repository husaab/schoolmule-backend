// qa/shop/lib/stripePay.js
//
// Pays in the Stripe sandbox with the test card 4242 4242 4242 4242, the way
// a family would: on Stripe's own page (what the app opens), or in the form
// inside the website's order page. No real money: sandbox keys only.

const puppeteer = require('puppeteer');

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const CARD = { number: '4242424242424242', expiry: '1234', cvc: '123', name: 'QA Family', postal: 'M5V3L9' };

const FIELDS = {
  number: ['input[autocomplete="cc-number"]', '#cardNumber', '#payment-numberInput', 'input[name="cardnumber"]'],
  expiry: ['input[autocomplete="cc-exp"]', '#cardExpiry', '#payment-expiryInput', 'input[name="exp-date"]'],
  cvc: ['input[autocomplete="cc-csc"]', '#cardCvc', '#payment-cvcInput', 'input[name="cvc"]'],
  name: ['input[autocomplete="cc-name"]', '#billingName', '#payment-nameInput'],
  postal: ['input[autocomplete="postal-code"]', '#billingPostalCode', '#payment-postalCodeInput'],
};
const SUBMIT = ['[data-testid="hosted-payment-submit-button"]', 'button.SubmitButton', 'button[type="submit"]'];

/** Starts Chrome. Puppeteer comes with the backend's npm install. */
async function launch({ headless = true } = {}) {
  try {
    return await puppeteer.launch({ headless, args: ['--no-sandbox', '--window-size=1280,1000'] });
  } catch (error) {
    const e = new Error(`Chrome couldn't start (${error.message.split('\n')[0]}). In the backend folder run: npx puppeteer browsers install chrome`);
    e.noChrome = true;
    throw e;
  }
}

/** The frame (the page itself, or one of Stripe's frames) that holds the card number field. */
async function cardFrame(page, timeoutMs = 45000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    for (const frame of page.frames()) {
      for (const sel of FIELDS.number) {
        const el = await frame.$(sel).catch(() => null);
        if (el && await el.boundingBox().catch(() => null)) return frame;
      }
    }
    // Stripe's page may show the card as one choice among several: open it.
    for (const frame of page.frames()) {
      const card = await frame.$('[data-testid="card-accordion-item-button"], button[value="card"], #payment-method-accordion-item-title-card').catch(() => null);
      if (card) await card.click().catch(() => {});
    }
    await pause(500);
  }
  throw new Error('Stripe\'s card form never appeared');
}

async function fillIn(frames, selectors, value) {
  for (const frame of frames) {
    for (const sel of selectors) {
      const el = await frame.$(sel).catch(() => null);
      if (el && await el.boundingBox().catch(() => null)) {
        await el.click({ clickCount: 3 }).catch(() => {});
        await el.type(value, { delay: 15 });
        return true;
      }
    }
  }
  return false;
}

/**
 * Fills in the test card wherever Stripe's form is on the page, and presses
 * Pay. Stripe's form can be drawn again while it loads (its frame replaced):
 * then it starts over, up to three times.
 */
async function fillAndPay(page) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fillAndPayOnce(page);
    } catch (error) {
      if (attempt >= 3 || !/detached|Execution context was destroyed|Target closed/i.test(error.message)) throw error;
      await pause(2000);
    }
  }
}

async function fillAndPayOnce(page) {
  const frame = await cardFrame(page);
  await pause(800);
  const frames = [frame, ...page.frames().filter((f) => f !== frame)];
  await fillIn(frames, FIELDS.number, CARD.number);
  await fillIn(frames, FIELDS.expiry, CARD.expiry);
  await fillIn(frames, FIELDS.cvc, CARD.cvc);
  await fillIn(frames, FIELDS.name, CARD.name);
  await fillIn(frames, FIELDS.postal, CARD.postal);
  await pause(600);
  for (const f of frames) {
    for (const sel of SUBMIT) {
      const button = await f.$(sel).catch(() => null);
      if (button && await button.boundingBox().catch(() => null)) {
        await button.click();
        return;
      }
    }
  }
  throw new Error('No Pay button in Stripe\'s form');
}

/**
 * Pays an order on Stripe's own (hosted) page. Stripe then sends the family
 * back to the order page (`<website>/pay/<token>?session_id=cs_…`); the
 * website needn't be running for this: the address is caught on the way.
 * @returns the Checkout session id from that return address
 */
async function payOnStripePage(url, { frontendUrl, headless = true, screenshot = null } = {}) {
  const browser = await launch({ headless });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1100, height: 1000 });
    let returned = null;
    page.on('request', (req) => {
      if (!returned && req.url().startsWith(frontendUrl) && /session_id=cs_/.test(req.url())) returned = req.url();
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await fillAndPay(page);
    const until = Date.now() + 90000;
    while (!returned && Date.now() < until) await pause(500);
    if (screenshot) await page.screenshot({ path: screenshot }).catch(() => {});
    if (!returned) throw new Error('Stripe never sent the family back to the order page');
    return new URL(returned).searchParams.get('session_id');
  } finally {
    await browser.close();
  }
}

module.exports = { launch, fillAndPay, cardFrame, payOnStripePage, CARD };
