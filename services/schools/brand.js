// services/schools/brand.js
//
// Public URLs of a school's uploaded logo (Observe → Schools). Both files live
// in the public `school-assets` bucket under <CODE>/brand/, so the signup page,
// the app header and inboxes can load them without a token:
//   logo_path        512 px WebP for the web and the app
//   logo_email_path  160 px PNG on white for emails (inboxes don't show WebP)
// The URL carries ?v=<last change> so a replaced logo is fetched again.
// A school with no upload keeps its built-in file (web public/schools/...,
// email public/email/schools/...) or, without one, its initial.

const BUCKET = 'school-assets';

const storageBase = () => (process.env.SUPABASE_URL || '').replace(/\/+$/, '');

const version = (stamp) => {
  const t = stamp ? new Date(stamp).getTime() : NaN;
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

/** Absolute public URL of a file in the school-assets bucket, or null. */
function publicAssetUrl(path, stamp = null) {
  if (!path || !storageBase()) return null;
  const v = version(stamp);
  const encoded = String(path).split('/').map(encodeURIComponent).join('/');
  return `${storageBase()}/storage/v1/object/public/${BUCKET}/${encoded}${v ? `?v=${v}` : ''}`;
}

/** { logoUrl, emailLogoUrl } of a schools row (either null without an upload). */
function logoUrlsFor(row) {
  if (!row) return { logoUrl: null, emailLogoUrl: null };
  return {
    logoUrl: publicAssetUrl(row.logo_path, row.last_updated_at),
    emailLogoUrl: publicAssetUrl(row.logo_email_path, row.last_updated_at),
  };
}

/** Storage paths of a school's uploaded logo files. */
const brandPaths = (code) => ({
  logo: `${code}/brand/logo.webp`,
  email: `${code}/brand/logo-email.png`,
});

module.exports = { BUCKET, publicAssetUrl, logoUrlsFor, brandPaths };
