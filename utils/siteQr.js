// utils/siteQr.js
//
// A QR code that opens a page of the website: the shop's link, an order's pay
// link, a school's sign-up page. One drawing, so they all look and scan alike.

const QRCode = require('qrcode');

/** The website (FRONTEND_URL), with no slash at the end; schoolmule.ca when it isn't set. */
const siteUrl = () => (process.env.FRONTEND_URL || 'https://schoolmule.ca').replace(/\/+$/, '');

/** `path` starts with a slash. -> { svg, url }, url being the full address the code opens */
async function siteQr(path) {
  const url = `${siteUrl()}${path}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return { svg, url };
}

module.exports = { siteUrl, siteQr };
