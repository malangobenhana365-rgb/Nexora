let pool = null;
let storeCache = null;
let writeQueue = Promise.resolve();
let lastWriteError = null;
let initialized = false;

const DEFAULT_STORE = () => ({ queues: [], establishments: [], sessions: [] });

function databaseConfig() {
  const connectionString = String(process.env.DATABASE_URL || "").trim();
  if (!connectionString) throw new Error("DATABASE_URL est obligatoire. Configurez la connexion PostgreSQL dans les variables d'environnement.");
  let parsed;
  try { parsed = new URL(connectionString); } catch { throw new Error("DATABASE_URL n'est pas une URL valide."); }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error("DATABASE_URL doit utiliser le protocole PostgreSQL (postgres:// ou postgresql://).");
  }
  const sslMode = String(process.env.PGSSLMODE || parsed.searchParams.get("sslmode") || "").toLowerCase();
  const ssl = sslMode === "disable" ? false : (sslMode === "require" || sslMode === "verify-ca" || sslMode === "verify-full" ? { rejectUnauthorized: sslMode !== "require" || process.env.PGSSL_REJECT_UNAUTHORIZED === "true" } : undefined);
  return { connectionString, ...(ssl !== undefined ? { ssl } : {}), max: 5, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000 };
}

async function ensureDatabaseReady() {
  if (initialized) return;
  // Adaptateur mémoire strictement réservé aux tests automatisés ; jamais disponible en production.
  if (process.env.NODE_ENV === "test" && process.env.NEXORA_TEST_MEMORY_STORE === "true") {
    storeCache ||= DEFAULT_STORE();
    initialized = true;
    return;
  }
  const config = databaseConfig();
  const { Pool } = require("pg");
  pool = new Pool(config);
  pool.on("error", (error) => console.error("Erreur inattendue du pool PostgreSQL :", error.message));
  await pool.query(`CREATE TABLE IF NOT EXISTS nexora_app_state (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    state JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  const result = await pool.query("SELECT state FROM nexora_app_state WHERE id = $1", [1]);
  if (result.rowCount === 0) {
    const initial = DEFAULT_STORE();
    await pool.query(
      "INSERT INTO nexora_app_state (id, state) VALUES ($1, $2::jsonb) ON CONFLICT (id) DO NOTHING",
      [1, JSON.stringify(initial)]
    );
    const created = await pool.query("SELECT state FROM nexora_app_state WHERE id = $1", [1]);
    storeCache = created.rows[0].state;
  } else {
    storeCache = result.rows[0].state;
  }
  if (!storeCache || typeof storeCache !== "object" || Array.isArray(storeCache)) storeCache = DEFAULT_STORE();
  storeCache.queues ||= [];
  storeCache.establishments ||= [];
  storeCache.sessions ||= [];
  initialized = true;
}

function readStore() {
  if (!initialized || !storeCache) throw new Error("Le stockage PostgreSQL n'est pas initialisé.");
  return storeCache;
}

function writeStore(store) {
  if (!initialized) throw new Error("Le stockage PostgreSQL n'est pas initialisé.");
  storeCache = store;
  if (!pool) return; // mode mémoire des tests uniquement
  const snapshot = JSON.stringify(store);
  writeQueue = writeQueue.then(async () => {
    await pool.query(
      "INSERT INTO nexora_app_state (id, state, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, updated_at = NOW()",
      [1, snapshot]
    );
    lastWriteError = null;
  }).catch((error) => { lastWriteError = error; });
}

async function flushStore() {
  await writeQueue;
  if (lastWriteError) throw lastWriteError;
}

async function closeDatabase() {
  await flushStore().catch(() => {});
  if (pool) await pool.end();
  pool = null;
  initialized = false;
  storeCache = null;
}

module.exports = { ensureDatabaseReady, readStore, writeStore, flushStore, closeDatabase, databaseConfig };
