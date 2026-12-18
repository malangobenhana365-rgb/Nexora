"use strict";
/**
 * NEXORA Q — couche de stockage PostgreSQL (état applicatif JSONB, ligne unique id = 1).
 *
 * Principes (v1.23.0) :
 *  - Un contexte par requête HTTP (AsyncLocalStorage) : plus aucun état global partagé entre requêtes.
 *  - Lectures (GET) : instantané MVCC sans verrou ni transaction longue.
 *  - Écritures : transaction + SELECT ... FOR UPDATE, avec délais maximum et libération garantie,
 *    même si le client coupe la connexion en cours de réponse.
 *  - Notifications temps réel : une seule connexion LISTEN par processus, distribuée en mémoire
 *    à tous les flux SSE, avec reconnexion automatique (reprise exponentielle) et diffusion locale
 *    immédiate. NOTIFY ne sert qu'à prévenir les AUTRES instances.
 *  - Migrations SQL versionnées (dossier migrations/), appliquées sous verrou consultatif.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { AsyncLocalStorage } = require("node:async_hooks");

const CHANNEL = "nexora_state_changed";
const MIGRATION_LOCK_KEY = 7261530001;
const INSTANCE_ID = crypto.randomBytes(6).toString("hex");
const WRITE_TIMEOUT_MS = Number(process.env.NEXORA_WRITE_TIMEOUT_MS) || 30000;
const QUERY_TIMEOUT_MS = Number(process.env.NEXORA_QUERY_TIMEOUT_MS) || 15000;
const MAX_NOTIFY_PAYLOAD = 7000;

const DEFAULT_STORE = () => ({ queues: [], establishments: [], sessions: [] });
const requestContext = new AsyncLocalStorage();
const hub = new EventEmitter();
hub.setMaxListeners(0);

let pgModule = null;
let pool = null;
let memoryStore = null;
let initialized = false;
let initPromise = null;
let writeQueue = Promise.resolve();
let notifySequence = 0;
let closing = false;
const listener = { running: false, client: null, connected: false, timer: null, keepAlive: null, attempts: 0, everConnected: false };

class StorageUnavailableError extends Error {
  constructor(message = "Le stockage est momentanément indisponible. Réessayez dans quelques secondes.", cause) {
    super(message);
    this.name = "StorageUnavailableError";
    this.status = 503;
    this.retryAfter = 5;
    if (cause) this.cause = cause;
  }
}

function isConnectionError(error) {
  if (!error) return false;
  if (error instanceof StorageUnavailableError) return true;
  const code = String(error.code || "");
  if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "57P01", "57P02", "57P03", "53300", "55P03", "40001", "40P01", "25P03"].includes(code)) return true;
  if (/^08/.test(code)) return true;
  return /Connection terminated|timeout|terminating connection|not queryable|ECONN|lock timeout|Client has encountered/i.test(String(error.message || ""));
}

function wrapDatabaseError(error) {
  if (error instanceof StorageUnavailableError) return error;
  if (isConnectionError(error)) return new StorageUnavailableError(undefined, error);
  return error;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new StorageUnavailableError(`Délai dépassé (${label}).`)), ms); timer.unref?.(); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function loadPg() {
  if (pgModule) return pgModule;
  try { pgModule = require("pg"); } catch { throw new Error("Le module pg est absent. Exécutez npm install avant le démarrage."); }
  return pgModule;
}
function setPgModuleForTests(module) { pgModule = module; }

function databaseConfig(variable = "DATABASE_URL") {
  const connectionString = String(process.env[variable] || (variable === "DATABASE_URL" ? "" : process.env.DATABASE_URL) || "").trim();
  if (!connectionString) throw new Error("DATABASE_URL est obligatoire. Configurez la connexion PostgreSQL dans les variables d'environnement.");
  let parsed;
  try { parsed = new URL(connectionString); } catch { throw new Error("DATABASE_URL n'est pas une URL valide."); }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) throw new Error("DATABASE_URL doit utiliser le protocole PostgreSQL (postgres:// ou postgresql://).");
  const sslMode = String(process.env.PGSSLMODE || parsed.searchParams.get("sslmode") || "").toLowerCase();
  const ssl = sslMode === "disable" ? false : (sslMode === "require" || sslMode === "verify-ca" || sslMode === "verify-full" ? { rejectUnauthorized: sslMode !== "require" || process.env.PGSSL_REJECT_UNAUTHORIZED === "true" } : undefined);
  return {
    connectionString,
    ...(ssl !== undefined ? { ssl } : {}),
    max: Number(process.env.PGPOOL_MAX) || 10,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
    keepAlive: true,
    application_name: "nexora-q",
  };
}

function normalizeStore(value) {
  const store = value && typeof value === "object" && !Array.isArray(value) ? value : DEFAULT_STORE();
  store.queues ||= [];
  store.establishments ||= [];
  store.sessions ||= [];
  return store;
}

function parseState(text) {
  try { return normalizeStore(JSON.parse(text)); } catch (error) { throw new Error("L'état stocké dans PostgreSQL est illisible (JSON invalide)."); }
}

// ───────────────────────── Migrations SQL ─────────────────────────

function migrationDirectory() { return process.env.NEXORA_MIGRATIONS_DIR || path.join(__dirname, "migrations"); }

function listMigrations() {
  const directory = migrationDirectory();
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/i.test(name)).sort().map((name) => {
    const sql = fs.readFileSync(path.join(directory, name), "utf8");
    return { version: name.replace(/\.sql$/i, ""), sql, checksum: crypto.createHash("sha256").update(sql).digest("hex") };
  });
}

async function runMigrations(activePool) {
  const client = await activePool.connect();
  let locked = false;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    locked = true;
    await client.query("CREATE TABLE IF NOT EXISTS public.nexora_schema_migrations (version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    const applied = await client.query("SELECT version, checksum FROM public.nexora_schema_migrations");
    const known = new Map(applied.rows.map((row) => [row.version, row.checksum]));
    const migrations = listMigrations();
    if (!migrations.length) throw new Error(`Aucune migration SQL trouvée dans ${migrationDirectory()}.`);
    const done = [];
    for (const migration of migrations) {
      if (known.has(migration.version)) {
        if (known.get(migration.version) && known.get(migration.version) !== migration.checksum) {
          throw new Error(`La migration ${migration.version} a été modifiée après son application. Créez une nouvelle migration au lieu de modifier une ancienne.`);
        }
        continue;
      }
      try {
        await client.query("BEGIN");
        await client.query(migration.sql);
        await client.query("INSERT INTO public.nexora_schema_migrations (version, checksum) VALUES ($1, $2)", [migration.version, migration.checksum]);
        await client.query("COMMIT");
        done.push(migration.version);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`Échec de la migration ${migration.version} : ${error.message}`);
      }
    }
    if (done.length) console.log(`Migrations SQL appliquées : ${done.join(", ")}`);
    return done;
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => {});
    client.release();
  }
}

// ───────────────────────── Initialisation ─────────────────────────

function isMemoryMode() { return process.env.NODE_ENV === "test" && process.env.NEXORA_TEST_MEMORY_STORE === "true"; }

async function ensureDatabaseReady() {
  if (initialized) return;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    closing = false;
    if (isMemoryMode()) {
      memoryStore ||= DEFAULT_STORE();
      initialized = true;
      return;
    }
    const config = databaseConfig();
    const { Pool } = loadPg();
    const candidate = new Pool(config);
    candidate.on("error", (error) => console.error("Erreur inattendue du pool PostgreSQL :", error.message));
    try {
      await runMigrations(candidate);
      const result = await candidate.query("SELECT state::text AS state_text FROM public.nexora_app_state WHERE id = 1");
      if (!result.rowCount) throw new Error("La ligne d'état NEXORA Q est absente après migration.");
      parseState(result.rows[0].state_text);
    } catch (error) {
      await candidate.end().catch(() => {});
      throw error;
    }
    pool = candidate;
    initialized = true;
  })().finally(() => { initPromise = null; });
  return initPromise;
}

// ───────────────────────── Contexte de requête ─────────────────────────

function runWithRequestContext(callback) {
  return requestContext.run({ mode: null, store: null, rawText: null, client: null, dirty: false, acquired: false, finished: false, expired: false, release: null, timer: null }, callback);
}
function currentContext() {
  const context = requestContext.getStore();
  if (!context) throw new Error("Aucun contexte de requête : appelez runWithRequestContext().");
  return context;
}

function finishContext(context) {
  context.finished = true;
  clearTimeout(context.timer);
  context.timer = null;
  const release = context.release;
  context.release = null;
  if (release) release();
}

async function rollbackAndRelease(context, destroy = false) {
  const client = context.client;
  context.client = null;
  if (client) {
    try { await withTimeout(client.query("ROLLBACK"), 3000, "ROLLBACK"); } catch { destroy = true; }
    try { client.release(destroy ? new Error("connexion écartée") : undefined); } catch { /* déjà libérée */ }
  }
  finishContext(context);
}

async function beginStoreTransaction({ readOnly = false } = {}) {
  const context = currentContext();
  if (!initialized) throw new StorageUnavailableError("Le stockage PostgreSQL n'est pas initialisé.");
  if (context.mode) throw new Error("Une transaction est déjà ouverte pour cette requête.");
  context.mode = readOnly ? "read" : "write";

  if (readOnly) {
    if (!pool) { context.store = memoryStore; return; }
    try {
      const result = await withTimeout(pool.query("SELECT state::text AS state_text FROM public.nexora_app_state WHERE id = 1"), QUERY_TIMEOUT_MS, "lecture");
      if (!result.rowCount) throw new Error("La ligne d'état NEXORA Q est absente. Exécutez les migrations SQL.");
      context.store = parseState(result.rows[0].state_text);
    } catch (error) { context.finished = true; throw wrapDatabaseError(error); }
    return;
  }

  // Écriture : sérialisation locale (borne l'usage du pool) puis verrou de ligne PostgreSQL (inter-instances).
  const previous = writeQueue;
  let release;
  writeQueue = new Promise((resolve) => { release = resolve; });
  context.release = release;
  await previous;
  if (context.finished) { release(); context.release = null; throw new StorageUnavailableError("Requête abandonnée par le client."); }
  context.acquired = true;
  context.timer = setTimeout(() => {
    context.expired = true;
    console.error("Transaction d'écriture abandonnée : délai maximal dépassé.");
    rollbackAndRelease(context, true);
  }, WRITE_TIMEOUT_MS);
  context.timer.unref?.();

  if (!pool) { context.store = structuredClone(memoryStore); return; }
  let client;
  try {
    client = await withTimeout(pool.connect(), 12000, "connexion");
    context.client = client;
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '60s'");
    const result = await client.query("SELECT state::text AS state_text FROM public.nexora_app_state WHERE id = 1 FOR UPDATE");
    if (!result.rowCount) throw new Error("La ligne d'état NEXORA Q est absente. Exécutez les migrations SQL.");
    context.rawText = result.rows[0].state_text;
    context.store = parseState(context.rawText);
    if (context.finished) throw new StorageUnavailableError("Requête abandonnée par le client.");
  } catch (error) {
    if (client && !context.client) { try { client.release(new Error("connexion écartée")); } catch { /* ignoré */ } }
    if (!context.finished) await rollbackAndRelease(context, isConnectionError(error));
    throw wrapDatabaseError(error);
  }
}

function readStore() {
  const context = currentContext();
  if (!context.store) throw new Error("La requête n'a pas ouvert de transaction de stockage.");
  return context.store;
}

function writeStore(store) {
  const context = currentContext();
  if (context.mode !== "write") throw new Error("Écriture interdite dans une requête en lecture seule.");
  context.store = normalizeStore(store);
  context.dirty = true;
}

function describeChange(before, after) {
  const previous = new Map((before.queues || []).map((queue) => [queue.id, JSON.stringify(queue)]));
  const queues = [];
  for (const queue of after.queues || []) {
    if (previous.get(queue.id) !== JSON.stringify(queue)) queues.push(queue.id);
    previous.delete(queue.id);
  }
  for (const id of previous.keys()) queues.push(id);
  const establishments = JSON.stringify(before.establishments || []) !== JSON.stringify(after.establishments || []);
  return { queues, establishments };
}

function publishLocal(change) { hub.emit("change", change); }

async function flushStore() {
  const context = requestContext.getStore();
  if (!context) return;
  if (context.expired) throw new StorageUnavailableError("Délai maximal de la transaction dépassé : modifications annulées.");
  if (context.finished) return;
  if (context.mode !== "write" || !context.acquired) { finishContext(context); return; }
  let change = null;
  try {
    if (context.expired) throw new StorageUnavailableError("Délai maximal de la transaction dépassé.");
    if (context.dirty) {
      const text = JSON.stringify(context.store);
      const before = pool ? JSON.parse(context.rawText) : memoryStore;
      change = describeChange(normalizeStore(before), context.store);
      if (pool) {
        const client = context.client;
        await withTimeout(client.query("UPDATE public.nexora_app_state SET state = $1::jsonb, updated_at = NOW() WHERE id = 1", [text]), QUERY_TIMEOUT_MS, "écriture");
        const payload = { src: INSTANCE_ID, n: ++notifySequence, q: change.queues, e: change.establishments };
        let serialized = JSON.stringify(payload);
        if (serialized.length > MAX_NOTIFY_PAYLOAD) serialized = JSON.stringify({ src: INSTANCE_ID, n: payload.n, all: true });
        await client.query("SELECT pg_notify($1, $2)", [CHANNEL, serialized]);
        await withTimeout(client.query("COMMIT"), QUERY_TIMEOUT_MS, "validation");
        context.client = null;
        try { client.release(); } catch { /* ignoré */ }
      } else {
        memoryStore = context.store;
      }
    } else if (pool) {
      const client = context.client;
      await client.query("ROLLBACK");
      context.client = null;
      client.release();
    }
  } catch (error) {
    await rollbackAndRelease(context, true);
    throw wrapDatabaseError(error);
  }
  finishContext(context);
  if (change && (change.queues.length || change.establishments)) publishLocal(change);
}

/** À appeler quand la connexion HTTP se ferme : annule la transaction si elle n'a pas été validée. */
async function abortStoreTransaction() {
  const context = requestContext.getStore();
  if (!context || context.finished) return;
  if (context.mode === "write" && context.acquired) { await rollbackAndRelease(context, false); return; }
  context.finished = true;
}

// ───────────────────────── Temps réel (LISTEN/NOTIFY) ─────────────────────────

function parseNotification(message) {
  try {
    const payload = JSON.parse(message?.payload || "{}");
    return { src: payload.src, queues: Array.isArray(payload.q) ? payload.q : [], establishments: Boolean(payload.e), all: Boolean(payload.all) || !message?.payload };
  } catch { return { queues: [], establishments: false, all: true }; }
}

function scheduleListenerReconnect() {
  if (closing || listener.timer) return;
  const delay = Math.min(15000, 500 * 2 ** Math.min(listener.attempts, 5));
  listener.attempts += 1;
  listener.timer = setTimeout(() => { listener.timer = null; connectListener(); }, delay);
  listener.timer.unref?.();
}

async function connectListener() {
  if (closing || !pool || listener.client) return;
  let client;
  try {
    const { Client } = loadPg();
    client = new Client(databaseConfig("DATABASE_URL_LISTEN"));
    listener.client = client;
    const lost = () => {
      if (listener.client !== client) return;
      listener.client = null;
      listener.connected = false;
      clearInterval(listener.keepAlive);
      try { client.end?.().catch?.(() => {}); } catch { /* ignoré */ }
      scheduleListenerReconnect();
    };
    client.on("error", (error) => { console.error("Écoute PostgreSQL interrompue :", error.message); lost(); });
    client.on("end", lost);
    client.on("notification", (message) => {
      const change = parseNotification(message);
      if (change.src === INSTANCE_ID) return; // déjà diffusé localement au moment de la validation
      publishLocal(change);
    });
    await withTimeout(client.connect(), 12000, "connexion LISTEN");
    await client.query(`LISTEN ${CHANNEL}`);
    if (listener.client !== client) return;
    const reconnected = listener.everConnected;
    listener.connected = true;
    listener.everConnected = true;
    listener.attempts = 0;
    clearInterval(listener.keepAlive);
    listener.keepAlive = setInterval(() => {
      withTimeout(client.query("SELECT 1"), 8000, "veille LISTEN").catch(() => lost());
    }, 30000);
    listener.keepAlive.unref?.();
    // Des notifications ont pu être manquées pendant la coupure : tout le monde se resynchronise.
    if (reconnected) publishLocal({ queues: [], establishments: true, all: true });
  } catch (error) {
    if (listener.client === client) {
      listener.client = null;
      listener.connected = false;
      try { client?.end?.().catch?.(() => {}); } catch { /* ignoré */ }
    }
    console.error("Impossible d'ouvrir l'écoute PostgreSQL :", error.message);
    scheduleListenerReconnect();
  }
}

function startListener() {
  if (!pool || listener.running || closing) return;
  listener.running = true;
  connectListener();
}

/** Abonnement unique et léger : pas de connexion PostgreSQL consommée par flux SSE. */
async function subscribeToStoreChanges(onChange) {
  const handler = (change) => { try { onChange(change); } catch (error) { console.error("Erreur d'un abonné temps réel :", error.message); } };
  hub.on("change", handler);
  startListener();
  return async () => { hub.off("change", handler); };
}

function changeAffects(change, queueId, { withEstablishments = false } = {}) {
  if (!change) return true;
  if (change.all) return true;
  if (withEstablishments && change.establishments) return true;
  return (change.queues || []).includes(queueId);
}

// ───────────────────────── Santé, arrêt ─────────────────────────

async function checkDatabase() {
  if (!initialized) return { ok: false, mode: "uninitialized" };
  if (!pool) return { ok: true, mode: "memory", crossInstance: false, listening: false, subscribers: hub.listenerCount("change") };
  try {
    await withTimeout(pool.query("SELECT 1"), 3000, "santé");
    return { ok: true, mode: "postgresql", crossInstance: listener.connected, listening: listener.connected, subscribers: hub.listenerCount("change") };
  } catch (error) {
    return { ok: false, mode: "postgresql", crossInstance: false, listening: listener.connected, subscribers: hub.listenerCount("change"), error: error.code || "indisponible" };
  }
}

async function closeDatabase() {
  closing = true;
  clearTimeout(listener.timer);
  clearInterval(listener.keepAlive);
  listener.timer = null;
  const client = listener.client;
  listener.client = null; listener.connected = false; listener.running = false; listener.attempts = 0; listener.everConnected = false;
  if (client) { try { await client.end(); } catch { /* ignoré */ } }
  if (pool) { try { await pool.end(); } catch { /* ignoré */ } }
  pool = null;
  initialized = false;
  initPromise = null;
  memoryStore = null;
  writeQueue = Promise.resolve();
  hub.removeAllListeners("change");
}

module.exports = {
  ensureDatabaseReady, beginStoreTransaction, readStore, writeStore, flushStore, abortStoreTransaction, runWithRequestContext,
  subscribeToStoreChanges, changeAffects, checkDatabase, closeDatabase, databaseConfig, runMigrations, listMigrations,
  StorageUnavailableError, setPgModuleForTests, INSTANCE_ID,
};
