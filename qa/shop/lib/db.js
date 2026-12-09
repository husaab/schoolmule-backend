// qa/shop/lib/db.js
//
// A direct connection to the kit's own database, for setting up, for
// checking what the API did (stock rows, emails queued) and for moving an
// order's clock. Refuses any other host or database.

const { Pool } = require('pg');
const {
  DB_MARKER, LOCAL_HOSTS, SafetyError, isKitDatabase,
} = require('./config');

function pool(cfg, database = cfg.dbName) {
  if (!LOCAL_HOSTS.has(cfg.pg.host)) throw new SafetyError(`Refusing a database on "${cfg.pg.host}": the kit only uses this computer.`);
  if (database !== 'postgres' && (!isKitDatabase(database) || ![cfg.dbName, cfg.testDbName].includes(database))) {
    throw new SafetyError(`Refusing the database "${database}": not one of the kit's.`);
  }
  return new Pool({ ...cfg.pg, database, ssl: false, max: 4, connectionTimeoutMillis: 5000 });
}

/** The marker setup-db wrote on a kit database, or null (no database, or not the kit's). */
async function readMarker(cfg, database = cfg.dbName) {
  const admin = pool(cfg, 'postgres');
  try {
    const { rows } = await admin.query(
      "SELECT shobj_description(oid, 'pg_database') AS note FROM pg_database WHERE datname = $1",
      [database],
    );
    if (rows.length === 0) return { exists: false, marker: null };
    try {
      const parsed = JSON.parse(rows[0].note || 'null');
      return { exists: true, marker: parsed && parsed.kit === DB_MARKER ? parsed : null };
    } catch {
      return { exists: true, marker: null };
    }
  } finally {
    await admin.end();
  }
}

/** Plain-English help when Postgres can't be reached. */
function explainConnectError(cfg, error) {
  const where = `${cfg.pg.host}:${cfg.pg.port}`;
  if (error.code === 'ECONNREFUSED') return `Nothing answers at ${where}. Start Postgres first (README, "One-time setup", step 3).`;
  if (error.code === '28P01') return `Postgres at ${where} refused the user "${cfg.pg.user}" and its password. Check QA_PG_USER and QA_PG_PASSWORD in qa/shop/qa.env.`;
  if (error.code === '3D000') return `The database doesn't exist at ${where}. Run: node qa/shop/setup-db.js`;
  return `Postgres at ${where}: ${error.message}`;
}

module.exports = { pool, readMarker, explainConnectError };
