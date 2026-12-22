const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { URL } = require("node:url");
let QRCode = null;
try { QRCode = require("qrcode"); } catch { /* install with npm install before using QR generation */ }
const { ensureDatabaseReady, beginStoreTransaction, readStore, writeStore, flushStore, abortStoreTransaction, runWithRequestContext, subscribeToStoreChanges, changeAffects, checkDatabase, closeDatabase } = require("./db");

const APP_VERSION = require("./package.json").version;
const publicDirectory = __dirname;
const sessions = new Map();
const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 12;

const ADMIN_MAX_FAILURES = 5;

function adminSecurity(store) {
  store.adminSecurity ||= {
    normalFailures: 0,
    normalBlocked: false,
    backupFailures: 0,
    backupBlocked: false,
  };
  return store.adminSecurity;
}

function constantTimeSecretMatch(supplied, configured) {
  const a = Buffer.from(String(supplied || ""));
  const b = Buffer.from(String(configured || ""));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function adminConfigReady() {
  const primary = String(process.env.ADMIN_PASSWORD || "");
  const backup = String(process.env.ADMIN_BACKUP_PASSWORD || "");
  return primary.length >= 12 && backup.length >= 12 && primary !== backup;
}

function adminAccessStatus(security) {
  return {
    normalBlocked: Boolean(security.normalBlocked),
    backupBlocked: false,
  };
}

function createAdminSession(response, request) {
  const token = crypto.randomBytes(32).toString("hex");
  createSession(token, { role: "admin", expiresAt: Date.now() + 4 * 60 * 60 * 1000 });
  response.setHeader("Set-Cookie", sessionCookie(token, request));
}

function requireAdmin(request) {
  const admin = sessionFromRequest(request);
  if (!admin || admin.role !== "admin" || admin.expiresAt < Date.now()) {
    throw new HttpError(401, "Connexion administrateur requise.");
  }
  return admin;
}


/**
 * Adresse IP du client pour la limitation de tentatives.
 * Derrière un proxy (Render, Neon, etc.), remoteAddress est celle du proxy : toute la population partagerait
 * alors le même compteur. Avec TRUST_PROXY=true on lit X-Forwarded-For, en ne faisant confiance qu'aux
 * TRUST_PROXY_HOPS derniers sauts (1 par défaut) pour qu'un client ne puisse pas falsifier son adresse.
 */
function clientIp(request) {
  if (process.env.TRUST_PROXY === "true") {
    const hops = Math.max(1, Number(process.env.TRUST_PROXY_HOPS) || 1);
    const forwarded = String(request.headers["x-forwarded-for"] || "").split(",").map((part) => part.trim()).filter(Boolean);
    if (forwarded.length) return forwarded[Math.max(0, forwarded.length - hops)];
  }
  return request.socket.remoteAddress || "unknown";
}

function enforceLoginLimit(request, key) {
  const ip = clientIp(request);
  const id = `${ip}:${key}`;
  const now = Date.now();
  // Nettoyage opportuniste pour éviter une croissance sans limite de la Map.
  if (loginAttempts.size > 5000) {
    for (const [attemptId, attempt] of loginAttempts) {
      if (now - attempt.startedAt > LOGIN_WINDOW_MS) loginAttempts.delete(attemptId);
    }
  }
  const entry = loginAttempts.get(id);
  if (!entry || now - entry.startedAt > LOGIN_WINDOW_MS) {
    loginAttempts.set(id, { startedAt: now, count: 1 });
    return;
  }
  entry.count += 1;
  if (entry.count > LOGIN_MAX_ATTEMPTS) throw new HttpError(429, "Trop de tentatives. Réessayez dans 15 minutes.");
}

function clearLoginLimit(request, key) {
  loginAttempts.delete(`${clientIp(request)}:${key}`);
}
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png", ".mp3": "audio/mpeg",
  ".ico": "image/x-icon",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function passwordMatches(password, savedHash) {
  const [salt, expectedHex] = savedHash.split(":");
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  response.end(JSON.stringify(value));
}

function sessionCookie(token, request) {
  const secure = request.socket.encrypted || request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return `nexora_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${secure}`;
}

function readBody(request) {
  if (request.nexoraBody !== undefined) return Promise.resolve(request.nexoraBody);
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new HttpError(413, "Requête trop volumineuse."));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new HttpError(400, "Le format de la requête est invalide."));
      }
    });
    request.on("error", reject);
  });
}

function sessionFromRequest(request) {
  const cookies = Object.fromEntries((request.headers.cookie || "").split(";").map((cookie) => cookie.trim().split("=")).filter(([name, value]) => name && value));
  const token = cookies.nexora_session;
  if (!token) return null;
  // La base partagée est la source d'autorité : ne jamais accepter une session
  // uniquement parce qu'elle existe dans le cache mémoire d'une instance.
  // Cela garantit qu'une déconnexion/révocation est effective sur toutes les instances.
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const store = readStore();
  const saved = (store.sessions || []).find((item) => item.tokenHash === tokenHash && item.expiresAt >= Date.now());
  if (!saved) {
    sessions.delete(token);
    return null;
  }
  const { tokenHash: ignored, ...session } = saved;
  sessions.set(token, session);
  return session;
}

function createSession(token, session) {
  sessions.set(token, session);
  const store = readStore();
  store.sessions ||= [];
  store.sessions = store.sessions.filter((item) => item.expiresAt >= Date.now());
  store.sessions.push({ tokenHash: crypto.createHash("sha256").update(token).digest("hex"), ...session });
  writeStore(store);
}

function getSession(request, queueId) {
  const session = sessionFromRequest(request);
  if (!session || session.expiresAt < Date.now() || session.queueId !== queueId) {
    throw new HttpError(401, "Session expirée. Connectez-vous de nouveau.");
  }
  if (session.role === "staff" && session.staffId) {
    const store = readStore();
    const establishment = store.establishments?.find((item) => item.id === session.establishmentId);
    const staff = establishment?.staff.find((item) => item.id === session.staffId);
    if (!staff?.active || staff.revoked) throw new HttpError(403, "Votre accès à cet établissement a été suspendu ou retiré.");
  }
  return session;
}

function findQueue(store, queueId) {
  const queue = store.queues.find((item) => item.id === queueId);
  if (!queue) throw new HttpError(404, "Service introuvable.");
  return queue;
}

function findEstablishment(store, establishmentId) {
  store.establishments ||= [];
  const establishment = store.establishments.find((item) => item.id === establishmentId);
  if (!establishment) throw new HttpError(404, "Établissement introuvable.");
  return establishment;
}

function getEstablishmentSession(request, establishmentId) {
  const session = sessionFromRequest(request);
  if (!session || session.expiresAt < Date.now() || session.establishmentId !== establishmentId || session.role !== "owner") {
    throw new HttpError(401, "Session propriétaire expirée. Reconnectez-vous.");
  }
  return session;
}

function safeEstablishment(store, establishment) {
  const staff = (establishment.staff || []).map(({ secretHash, ...person }) => {
    const queue = store.queues.find((item) => item.establishmentId === establishment.id && item.staffId === person.id);
    const day = queue ? (activeDay(queue) || queue.days?.at(-1) || null) : null;
    const tickets = day?.tickets || [];
    return {
      ...person,
      service: queue ? {
        id: queue.id, name: queue.name, state: day?.state || "not_started", date: day?.date || null,
        total: day ? visitorCount(day) : 0,
        waiting: tickets.filter((ticket) => ticket.status === "waiting").length,
        served: tickets.filter((ticket) => ticket.status === "served").length,
        cancelled: tickets.filter((ticket) => ticket.status === "cancelled").length,
        deferred: tickets.filter((ticket) => ticket.status === "deferred").length,
        tickets: tickets.map(({ id, number, name, status, createdAt, calledAt, servedAt }) => ({ id, number, name, status, createdAt, calledAt, servedAt })),
        events: (day?.events || []).slice(-100).map(({ id, action, at, ...details }) => ({ id, action, at, details })),
      } : null,
    };
  });
  const services = (establishment.queueIds || []).map((id) => {
    const queue = store.queues.find((item) => item.id === id);
    if (!queue) return null;
    const day = activeDay(queue);
    const tickets = day?.tickets || [];
    return {
      id: queue.id, name: queue.name, location: queue.location,
      staffId: queue.staffId || null,
      staffName: staff.find((person) => person.id === queue.staffId)?.name || "Professionnel",
      state: day?.state || "not_started", date: day?.date || null,
      total: day ? visitorCount(day) : 0,
      waiting: tickets.filter((ticket) => ticket.status === "waiting").length,
      served: tickets.filter((ticket) => ticket.status === "served").length,
      cancelled: tickets.filter((ticket) => ticket.status === "cancelled").length,
      deferred: tickets.filter((ticket) => ticket.status === "deferred").length,
    };
  }).filter(Boolean);
  return {
    id: establishment.id, name: establishment.name,
    city: establishment.city, commune: establishment.commune, quarter: establishment.quarter,
    staff, services,
    totals: services.reduce((sum, service) => ({
      total: sum.total + service.total, waiting: sum.waiting + service.waiting,
      served: sum.served + service.served, cancelled: sum.cancelled + service.cancelled,
    }), { total: 0, waiting: 0, served: 0, cancelled: 0 }),
  };
}

function activeDay(queue) {
  return queue.days.find((day) => day.state === "active" || day.state === "paused" || day.state === "prepared") || null;
}

function addEvent(day, action, details = {}) {
  day.events ||= [];
  day.events.push({ id: crypto.randomUUID(), action, at: new Date().toISOString(), ...details });
}

function visitorCount(day) {
  return day.tickets.filter((ticket) => ticket.source !== "carryover").length;
}

function nextTicketNumber(day) {
  return day.tickets.reduce((highest, ticket) => Math.max(highest, ticket.number), 0) + 1;
}

function queueSummary(queue) {
  const day = activeDay(queue) || queue.days[0] || null;
  const tickets = day?.tickets || [];
  const currentTicket = tickets.find((ticket) => ticket.id === day?.currentTicketId);
  return {
    id: queue.id,
    name: queue.name,
    location: queue.location,
    state: day?.state || "not_started",
    date: day?.date || null,
    closingTime: day?.closingTime || null,
    pauseUntil: day?.pauseUntil || null,
    total: day ? visitorCount(day) : 0,
    waiting: tickets.filter((ticket) => ticket.status === "waiting").length,
    served: tickets.filter((ticket) => ticket.status === "served").length,
    cancelled: tickets.filter((ticket) => ticket.status === "cancelled").length,
    deferred: tickets.filter((ticket) => ticket.status === "deferred").length,
    transferred: tickets.filter((ticket) => ticket.status === "transferred").length,
    carriedOver: tickets.filter((ticket) => ticket.source === "carryover").length,
    currentNumber: currentTicket?.currentlyCalled ? currentTicket.number : null,
    pendingTransfers: queue.pendingTransfers?.length || 0,
    limit: day?.limit ?? null,
    registrationOpen: Boolean(
      day
      && day.state === "active"
      && !isAfterClosingTime(day.closingTime)
      && (day.limit === null || visitorCount(day) < day.limit),
    ),
  };
}

function ownerQueue(queue) {
  const { passwordHash, pendingTransfers, ...safeQueue } = queue;
  return {
    ...queueSummary(queue),
    ...safeQueue,
    days: queue.days.map(({ deviceCodeHash, deviceSessions, deviceBoards, ...day }) => ({
      ...day,
      sharedScreens: (day.sharedScreens || []).map(({ id, name, createdAt }) => ({ id, name, createdAt })),
      deviceBoards: (deviceBoards || []).map(({ id, name, createdAt }) => ({ id, name, createdAt })),
      tickets: day.tickets.map((ticket) => ({ ...ticket })),
      events: (day.events || []).map((event) => ({ ...event })),
    })),
    qrUrl: `/?queue=${encodeURIComponent(queue.id)}`,
  };
}

function getDeviceSession(request, store) {
  const token = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,})$/)?.[1];
  if (!token) throw new HttpError(401, "Connectez cette borne avec le code de la journée.");
  const hashedToken = crypto.createHash("sha256").update(token).digest("hex");
  for (const queue of store.queues) {
    const day = (queue.days || []).find((item) => (item.deviceSessions || []).includes(hashedToken));
    if (day) return { queue, day };
  }
  throw new HttpError(410, "La journée de cette borne est terminée. Connectez-la à la prochaine journée.");
}

function createDeviceCode() {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = crypto.randomBytes(8);
  return Array.from(bytes.slice(0, 6), (byte) => alphabet[byte % alphabet.length]).join("");
}

function createUniqueDayCode(store) {
  const existing = new Set();
  for (const queue of store.queues || []) for (const day of queue.days || []) {
    for (const board of day.deviceBoards || []) if (board.codeHash) existing.add(board.codeHash);
    for (const screen of day.sharedScreens || []) if (screen.codeHash) existing.add(screen.codeHash);
    if (day.deviceCodeHash) existing.add(day.deviceCodeHash);
    if (day.sharedScreenCodeHash) existing.add(day.sharedScreenCodeHash);
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    const code = createDeviceCode();
    const hash = crypto.createHash("sha256").update(code).digest("hex");
    if (!existing.has(hash)) return code;
  }
  throw new HttpError(503, "Impossible de générer un code unique pour le moment.");
}

function ticketForAction(day, ticketId) {
  const ticket = day.tickets.find((item) => item.id === ticketId);
  if (!ticket) throw new HttpError(404, "Visiteur introuvable.");
  return ticket;
}

function recalculateCurrent(day) {
  const existing = day.tickets.find((ticket) => ticket.id === day.currentTicketId);
  if (existing?.status === "waiting") return;
  if (existing) existing.currentlyCalled = false;
  day.currentTicketId = day.tickets.find((ticket) => ticket.status === "waiting")?.id || null;
}

// Les heures de journée saisies par les professionnels sont des heures locales de l'établissement.
// Le serveur tourne généralement en UTC : on convertit explicitement (NEXORA_TIMEZONE, Africa/Lubumbashi par défaut).
function minutesInServiceTimezone(date = new Date()) {
  const timeZone = process.env.NEXORA_TIMEZONE || "Africa/Lubumbashi";
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  } catch {
    return date.getHours() * 60 + date.getMinutes();
  }
  return Number(parts.find((part) => part.type === "hour").value) * 60 + Number(parts.find((part) => part.type === "minute").value);
}

function isAfterClosingTime(closingTime) {
  const [hour, minute] = closingTime.split(":").map(Number);
  return minutesInServiceTimezone() >= hour * 60 + minute;
}

function assertSameOrigin(request) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
  const origin = request.headers.origin;
  if (!origin) return; // client non navigateur ou requête same-origin sans en-tête Origin
  let originHost;
  try { originHost = new URL(origin).host; } catch { throw new HttpError(403, "Origine de la requête refusée."); }
  const allowed = new Set([String(request.headers.host || "").toLowerCase(), ...String(process.env.NEXORA_ALLOWED_ORIGINS || "").split(",").map((item) => item.trim().toLowerCase().replace(/^https?:\/\//, "")).filter(Boolean)]);
  if (!allowed.has(originHost.toLowerCase())) throw new HttpError(403, "Origine de la requête refusée.");
}

// ───────── Flux temps réel (SSE) : un seul mécanisme pour écrans partagés, agents, bornes et visiteurs ─────────
const openStreams = new Set();
const MAX_OPEN_STREAMS = Number(process.env.NEXORA_MAX_STREAMS) || 2000;

async function openRealtimeStream(request, response, target) {
  if (openStreams.size >= MAX_OPEN_STREAMS) throw new HttpError(503, "Trop de connexions temps réel. Le suivi par actualisation périodique reste actif.");
  response.nexoraStreaming = true;
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "connection": "keep-alive",
    "x-accel-buffering": "no",
  });
  const stream = { response };
  openStreams.add(stream);
  const write = (chunk) => { if (!response.destroyed && !response.writableEnded) response.write(chunk); };
  const unsubscribe = await subscribeToStoreChanges((change) => {
    if (changeAffects(change, target.queueId, { withEstablishments: target.withEstablishments })) write(`event: update\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
  });
  const heartbeat = setInterval(() => write(`event: ping\ndata: {"at":${Date.now()}}\n\n`), 20000);
  heartbeat.unref?.();
  stream.close = () => { write("event: bye\ndata: {}\n\n"); response.end(); };
  const cleanup = () => { clearInterval(heartbeat); openStreams.delete(stream); unsubscribe().catch(() => {}); };
  response.on("close", cleanup);
  write("retry: 3000\nevent: ready\ndata: {}\n\n");
}

function resolveStreamTarget(request, store, route) {
  if (route.kind === "shared-screen") {
    const tokenHash = crypto.createHash("sha256").update(route.key).digest("hex");
    for (const queue of store.queues) for (const day of queue.days || []) {
      if ((day.sharedScreens || []).some((screen) => (screen.sessions || []).includes(tokenHash)) && ["prepared", "active", "paused"].includes(day.state)) return { queueId: queue.id };
    }
    throw new HttpError(401, "Session écran expirée. Reconnectez cet écran.");
  }
  if (route.kind === "agent") {
    const queue = findQueue(store, route.key);
    getSession(request, queue.id);
    return { queueId: queue.id, withEstablishments: true };
  }
  if (route.kind === "kiosk") {
    const tokenHash = crypto.createHash("sha256").update(route.key).digest("hex");
    for (const queue of store.queues) if ((queue.days || []).some((day) => (day.deviceSessions || []).includes(tokenHash))) return { queueId: queue.id };
    throw new HttpError(410, "La journée de cette borne est terminée. Connectez-la à la prochaine journée.");
  }
  if (route.kind === "ticket") {
    for (const queue of store.queues) if ((queue.days || []).some((day) => (day.tickets || []).some((ticket) => ticket.id === route.key))) return { queueId: queue.id };
    throw new HttpError(404, "Ticket introuvable.");
  }
  throw new HttpError(404, "Ressource introuvable.");
}

function matchStreamRoute(pathname) {
  let match;
  if ((match = pathname.match(/^\/api\/shared-screens\/([^/]+)\/events$/))) return { kind: "shared-screen", key: match[1] };
  if ((match = pathname.match(/^\/api\/queues\/([^/]+)\/events$/))) return { kind: "agent", key: match[1] };
  if ((match = pathname.match(/^\/api\/device-sessions\/([^/]+)\/events$/))) return { kind: "kiosk", key: match[1] };
  if ((match = pathname.match(/^\/api\/tickets\/([^/]+)\/events$/))) return { kind: "ticket", key: match[1] };
  return null;
}

function sendFile(response, filePath, headers) {
  const stream = fs.createReadStream(filePath);
  response.on("close", () => stream.destroy());
  stream.once("error", (error) => {
    if (!response.headersSent) json(response, error.code === "ENOENT" ? 404 : 500, { error: "Ressource introuvable." });
    else response.destroy(error);
  });
  stream.once("open", () => { response.writeHead(200, headers); stream.pipe(response); });
}

function applySecurityHeaders(request, response) {
  if (request.socket.encrypted || request.headers["x-forwarded-proto"] === "https") {
    response.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
}

function addEventToStaffQueue(store, establishment, staff, action) {
  for (const queue of store.queues.filter((item) => item.establishmentId === establishment.id && item.staffId === staff.id)) {
    const day = activeDay(queue);
    if (day) { day.state = "paused"; day.pauseUntil = null; addEvent(day, action); }
  }
}

function createServer() {
  const server = http.createServer((request, response) => {
    runWithRequestContext(() => handleRequest(request, response)).catch((error) => {
      console.error("Erreur non gérée dans une requête :", error);
      try {
        if (!response.headersSent) json(response, 500, { error: "Une erreur est survenue. Réessayez." });
        else response.destroy();
      } catch { /* connexion déjà fermée */ }
    });
  });
  // Un client lent ne doit jamais pouvoir occuper le serveur indéfiniment.
  server.headersTimeout = 15000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 65000;
  server.closeRealtimeStreams = () => { for (const stream of [...openStreams]) { try { stream.close(); } catch { /* ignoré */ } } };
  return server;
}

const staticFiles = {
  "/admin": { file: "admin.html", type: "text/html; charset=utf-8", cache: "no-store" },
  "/": { file: "index.html", type: "text/html; charset=utf-8", cache: "no-store" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8", cache: "no-store" },
  "/app.js": { file: "app.js", type: mimeTypes[".js"], cache: "no-cache" },
  "/styl.css": { file: "styl.css", type: mimeTypes[".css"], cache: "no-cache" },
  "/admin.js": { file: "admin.js", type: mimeTypes[".js"], cache: "no-cache" },
  "/admin.css": { file: "admin.css", type: mimeTypes[".css"], cache: "no-cache" },
  "/sw.js": { file: "sw.js", type: mimeTypes[".js"], cache: "no-cache" },
  "/nexora-q-logo.png": { file: "nexora-q-logo.png", type: mimeTypes[".png"], cache: "public, max-age=86400" },
  "/audioQ.mp3": { file: "audioQ.mp3", type: mimeTypes[".mp3"], cache: "public, max-age=86400" },
};

async function handleRequest(request, response) {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Permissions-Policy", "camera=(self), microphone=(self), geolocation=()");
    response.setHeader("Cache-Control", "no-store");
    applySecurityHeaders(request, response);
    // Si le client coupe la connexion avant la fin de la réponse, la transaction éventuelle est annulée et le verrou libéré.
    response.on("close", () => { abortStoreTransaction().catch(() => {}); });

    let pathname;
    try {
      const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return json(response, 400, { error: "Adresse de requête invalide." });
    }

    // Fichiers de l'application : aucun accès à la base, donc aucun verrou et aucune attente.
    if (request.method === "GET" && staticFiles[pathname]) {
      const entry = staticFiles[pathname];
      return sendFile(response, path.join(publicDirectory, entry.file), { "content-type": entry.type, "cache-control": entry.cache, ...(entry.cache === "no-store" ? {} : { "x-content-type-options": "nosniff" }) });
    }
    if (request.method === "GET" && ["/vendor/qr-scanner.umd.min.js", "/vendor/qr-scanner-worker.min.js"].includes(pathname)) {
      const vendorFile = pathname.endsWith("worker.min.js") ? "qr-scanner-worker.min.js" : "qr-scanner.umd.min.js";
      const filePath = path.join(__dirname, "node_modules", "qr-scanner", vendorFile);
      if (!fs.existsSync(filePath)) return json(response, 503, { error: "Le module de lecture QR est absent. Exécutez npm install." });
      return sendFile(response, filePath, { "content-type": mimeTypes[".js"], "cache-control": "public, max-age=86400" });
    }

    // Les en-têtes de réponse sont retenus jusqu'à la validation PostgreSQL (COMMIT) : si l'enregistrement échoue,
    // le client reçoit un vrai 503 et jamais un faux « 201 » suivi d'une connexion coupée.
    const originalEnd = response.end.bind(response);
    const originalWriteHead = response.writeHead.bind(response);
    let pendingHead = null;
    response.writeHead = (...args) => {
      if (response.nexoraStreaming) return originalWriteHead(...args);
      pendingHead = args;
      return response;
    };
    let endStarted = false;
    response.end = (...args) => {
      if (endStarted) return response;
      endStarted = true;
      flushStore().then(() => {
        if (pendingHead) originalWriteHead(...pendingHead);
        originalEnd(...args);
      }).catch((error) => {
        console.error("Échec de persistance PostgreSQL :", error.message);
        if (!response.headersSent) {
          originalWriteHead(503, { "content-type": "application/json; charset=utf-8", "retry-after": "5" });
          originalEnd(JSON.stringify({ error: "Impossible d'enregistrer les données. Réessayez." }));
        } else {
          response.destroy(error);
        }
      });
      return response;
    };

    try {
      try {
        await ensureDatabaseReady();
      } catch (error) {
        console.error("Stockage indisponible :", error.message);
        if (request.method === "GET" && pathname === "/api/health") return json(response, 503, { ok: false, service: "NEXORA Queue", database: "unavailable" }, { "retry-after": "5" });
        return json(response, 503, { error: "Le service est momentanément indisponible. Réessayez dans quelques secondes." }, { "retry-after": "5" });
      }

      if (request.method === "GET" && pathname === "/api/health") {
        const database = await checkDatabase();
        return json(response, database.ok ? 200 : 503, {
          ok: database.ok,
          service: "NEXORA Queue",
          version: APP_VERSION,
          storage: "postgresql-jsonb",
          database: database.ok ? "connected" : "unavailable",
          deploymentMode: "shared-postgresql-state",
          qrAvailable: Boolean(QRCode),
          realtime: { transport: "sse", subscribers: database.subscribers, openStreams: openStreams.size, crossInstanceListener: Boolean(database.crossInstance) },
          features: { establishments: true, staffAccounts: true, queueTracking: true, browserVoice: true, sharedScreenRealtime: true, agentRealtime: true, kioskRealtime: true, visitorRealtime: true, automaticReconnect: true, pushNotifications: false, offlineMode: false, realtimeTransport: "sse+listen-notify+polling-fallback" },
        });
      }

      assertSameOrigin(request);
      if (["POST", "PATCH", "PUT", "DELETE"].includes(request.method)) {
        // Le corps est lu AVANT d'ouvrir la transaction : un client lent ne retient jamais le verrou d'écriture.
        request.nexoraBody = await readBody(request);
      }

      const streamRoute = request.method === "GET" ? matchStreamRoute(pathname) : null;
      if (streamRoute) {
        await beginStoreTransaction({ readOnly: true });
        const target = resolveStreamTarget(request, readStore(), streamRoute);
        await flushStore();
        return openRealtimeStream(request, response, target);
      }

      await beginStoreTransaction({ readOnly: request.method === "GET" });

      // Création d’écrans partagés : chaque écran reçoit un code indépendant.
      const sharedScreensRoute = pathname.match(/^\/api\/queues\/([^/]+)\/shared-screens$/);
      if (sharedScreensRoute && request.method === "POST") {
        const body = await readBody(request);
        const store = readStore();
        const queue = findQueue(store, sharedScreensRoute[1]);
        getSession(request, queue.id);
        const day = activeDay(queue);
        if (!day || !["prepared", "active", "paused"].includes(day.state)) throw new HttpError(409, "Préparez une journée avant de partager un écran.");
        const name = String(body.name || "").trim();
        if (name.length < 2 || name.length > 60) throw new HttpError(400, "Saisissez un nom d’écran valide.");
        day.sharedScreens ||= [];
        const code = createUniqueDayCode(store);
        const screen = { id: crypto.randomUUID(), name, codeHash: crypto.createHash("sha256").update(code).digest("hex"), createdAt: new Date().toISOString(), sessions: [] };
        day.sharedScreens.push(screen);
        addEvent(day, "shared_screen_created", { screenId: screen.id, screenName: name });
        writeStore(store);
        return json(response, 201, { id: screen.id, name, code, date: day.date });
      }

      if (request.method === "POST" && pathname === "/api/shared-screens/connect") {
        const body = await readBody(request);
        const code = String(body.code || "").trim().toUpperCase();
        const name = String(body.name || "").trim();
        if (!/^[A-Z0-9]{6}$/.test(code) || !name) throw new HttpError(400, "Saisissez le nom de l’écran et son code à six caractères.");
        const hash = crypto.createHash("sha256").update(code).digest("hex");
        const store = readStore();
        for (const queue of store.queues) for (const day of queue.days || []) {
          const screen = (day.sharedScreens || []).find(item => item.codeHash === hash && item.name.toLowerCase() === name.toLowerCase());
          if (!screen || !["prepared", "active", "paused"].includes(day.state)) continue;
          const token = crypto.randomBytes(32).toString("base64url");
          screen.sessions ||= [];
          screen.sessions.push(crypto.createHash("sha256").update(token).digest("hex"));
          addEvent(day, "shared_screen_connected", { screenId: screen.id, screenName: screen.name });
          writeStore(store);
          return json(response, 200, { token, queueId: queue.id, screenId: screen.id, screenName: screen.name });
        }
        throw new HttpError(404, "Nom ou code d’écran incorrect, ou journée terminée.");
      }

      const sharedLogoutRoute = pathname.match(/^\/api\/shared-screens\/([^/]+)\/logout$/);
      if (sharedLogoutRoute && request.method === "POST") {
        const tokenHash = crypto.createHash("sha256").update(sharedLogoutRoute[1]).digest("hex");
        const store = readStore(); let found = false;
        for (const queue of store.queues || []) for (const day of queue.days || []) for (const screen of day.sharedScreens || []) {
          const before = (screen.sessions || []).length;
          screen.sessions = (screen.sessions || []).filter(token => token !== tokenHash);
          if (screen.sessions.length !== before) { found = true; addEvent(day, "shared_screen_disconnected", { screenId: screen.id, screenName: screen.name }); }
        }
        if (found) writeStore(store);
        return json(response, 200, { ok: true });
      }
      const sharedSessionRoute = pathname.match(/^\/api\/shared-screens\/([^/]+)$/);
      if (sharedSessionRoute && request.method === "GET") {
        const tokenHash = crypto.createHash("sha256").update(sharedSessionRoute[1]).digest("hex");
        const store = readStore();
        for (const queue of store.queues) for (const day of queue.days || []) {
          const screen = (day.sharedScreens || []).find(item => (item.sessions || []).includes(tokenHash));
          if (!screen) continue;
          const current = day.tickets.find(t => t.status === "waiting" && t.claimedByScreenId === screen.id) || null;
          const deferred = day.tickets.filter(t => t.status === "deferred" && t.deferredByScreenId === screen.id);
          const next = day.tickets.find(t => t.status === "waiting" && !t.claimedByScreenId && t.id !== day.currentTicketId) || null;
          return json(response, 200, { queueId: queue.id, dayState: day.state, screenId: screen.id, screenName: screen.name, current: current && { id: current.id, number: current.number, name: current.name }, next: next && { id: next.id, number: next.number, name: next.name }, deferred: deferred.map(t => ({ id:t.id, number:t.number, name:t.name })) });
        }
        throw new HttpError(410, "Cet écran n’est plus connecté à une journée disponible.");
      }

      const sharedActionRoute = pathname.match(/^\/api\/shared-screens\/([^/]+)\/tickets\/([^/]+)\/action$/);
      if (sharedActionRoute && request.method === "POST") {
        const body = await readBody(request);
        const tokenHash = crypto.createHash("sha256").update(sharedActionRoute[1]).digest("hex");
        const store = readStore();
        let found = null;
        for (const queue of store.queues) for (const day of queue.days || []) {
          const screen = (day.sharedScreens || []).find(item => (item.sessions || []).includes(tokenHash));
          if (screen) { found = { queue, day, screen }; break; }
        }
        if (!found) throw new HttpError(401, "Session écran expirée. Reconnectez cet écran.");
        const { queue, day, screen } = found;
        if (day.state !== "active") throw new HttpError(409, "La journée n’est pas active.");
        const ticket = ticketForAction(day, sharedActionRoute[2]);
        const action = body.action;
        const now = new Date().toISOString();
        if (action === "call") {
          if (ticket.status !== "waiting" || ticket.claimedByScreenId || ticket.id === day.currentTicketId) throw new HttpError(409, "Ce visiteur est déjà pris en charge par un autre écran.");
          const busy = day.tickets.some(t => t.status === "waiting" && t.claimedByScreenId === screen.id);
          if (busy) throw new HttpError(409, "Terminez d’abord le visiteur actuellement en consultation.");
          ticket.claimedByScreenId = screen.id; ticket.calledAt = now; ticket.currentlyCalled = true;
          addEvent(day, "shared_screen_called", { ticketId: ticket.id, number: ticket.number, screenId: screen.id, screenName: screen.name });
        } else {
          if (ticket.status !== "waiting" || ticket.claimedByScreenId !== screen.id) throw new HttpError(409, "Ce visiteur n’est pas pris en charge par cet écran.");
          ticket.currentlyCalled = false;
          if (action === "served") { ticket.status = "served"; ticket.completedAt = now; addEvent(day, "shared_screen_served", { ticketId: ticket.id, number: ticket.number, screenId: screen.id, screenName: screen.name }); }
          else if (action === "cancel") { ticket.status = "cancelled"; ticket.completedAt = now; addEvent(day, "shared_screen_cancelled", { ticketId: ticket.id, number: ticket.number, screenId: screen.id, screenName: screen.name }); }
          else if (action === "defer") { ticket.status = "deferred"; ticket.deferredByScreenId = screen.id; addEvent(day, "shared_screen_deferred", { ticketId: ticket.id, number: ticket.number, screenId: screen.id, screenName: screen.name }); }
          else if (action === "recall") { ticket.status = "waiting"; ticket.claimedByScreenId = screen.id; ticket.calledAt = now; ticket.currentlyCalled = true; addEvent(day, "shared_screen_recalled", { ticketId: ticket.id, number: ticket.number, screenId: screen.id, screenName: screen.name }); }
          else throw new HttpError(400, "Action inconnue.");
          if (action !== "recall") ticket.claimedByScreenId = null;
        }
        writeStore(store);
        return json(response, 200, { ok: true });
      }

      if (request.method === "GET" && pathname === "/api/admin/status") {
        const store = readStore();
        const security = adminSecurity(store);
        return json(response, 200, { configured: adminConfigReady(), ...adminAccessStatus(security) });
      }

      if (request.method === "POST" && pathname === "/api/admin/login") {
        enforceLoginLimit(request, "admin-login");
        if (!adminConfigReady()) throw new HttpError(503, "Configurez ADMIN_PASSWORD et ADMIN_BACKUP_PASSWORD (12 caractères minimum, différents) dans Render.");
        const body = await readBody(request);
        const mode = body.mode === "backup" ? "backup" : "normal";
        const supplied = String(body.password || "");
        const store = readStore();
        const security = adminSecurity(store);

        if (mode === "normal") {
          if (security.normalBlocked) throw new HttpError(423, "Le code d'accès principal est bloqué. Utilisez le code de secours.");
          if (!constantTimeSecretMatch(supplied, process.env.ADMIN_PASSWORD)) {
            security.normalFailures += 1;
            if (security.normalFailures >= ADMIN_MAX_FAILURES) security.normalBlocked = true;
            writeStore(store);
            if (security.normalBlocked) throw new HttpError(423, "Le code d'accès principal est bloqué. Utilisez le code de secours.");
            throw new HttpError(401, `Code incorrect. Tentative ${security.normalFailures} sur ${ADMIN_MAX_FAILURES}.`);
          }
        } else {
          // Le code de secours reste utilisable même après plusieurs erreurs : aucun déblocage par email.
          if (!constantTimeSecretMatch(supplied, process.env.ADMIN_BACKUP_PASSWORD)) {
            security.backupFailures = Number(security.backupFailures || 0) + 1;
            writeStore(store);
            throw new HttpError(401, "Code de secours incorrect.");
          }
        }

        security.normalFailures = 0;
        security.normalBlocked = false;
        security.backupFailures = 0;
        security.backupBlocked = false;
        writeStore(store);
        clearLoginLimit(request, "admin-login");
        createAdminSession(response, request);
        return json(response, 200, { ok: true, stage: "authenticated" });
      }

      if (request.method === "POST" && pathname === "/api/admin/logout") {
        const token = String((request.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith("nexora_session=")) || "").slice("nexora_session=".length);
        if (token) {
          sessions.delete(token);
          const store = readStore();
          const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
          store.sessions = (store.sessions || []).filter((item) => item.tokenHash !== tokenHash);
          writeStore(store);
        }
        return json(response, 200, { ok: true }, { "set-cookie": "nexora_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" });
      }

      if (request.method === "GET" && pathname === "/api/admin/stats") {
        requireAdmin(request);
        const store = readStore();
        const establishments = (store.establishments || []).filter(org => !org.deletedAt).map((org) => {
          const queues = (store.queues || []).filter(q => q.establishmentId === org.id);
          const days = queues.flatMap(q => (q.days || []).map(day => ({ queueName: q.name, date: day.date, state: day.state, tickets: day.tickets || [] })));
          const tickets = days.flatMap(d => d.tickets);
          return { id: org.id, name: org.name, city: org.city || "", commune: org.commune || "", quarter: org.quarter || "", createdAt: org.createdAt, agents: (org.staff || []).filter(x => !x.deletedAt).length, activeAgents: (org.staff || []).filter(x => !x.deletedAt && x.active && !x.revoked).length, services: queues.length, visitors: tickets.filter(t => t.source !== "carryover").length, served: tickets.filter(t => t.status === "served").length, waiting: tickets.filter(t => t.status === "waiting").length, cancelled: tickets.filter(t => t.status === "cancelled").length, days: days.length };
        });
        const personalQueues = (store.queues || []).filter(q => !q.establishmentId && !q.deletedAt);
        const allTickets = (store.queues || []).flatMap(q => (q.days || []).flatMap(d => d.tickets || []));
        return json(response, 200, { totals: { establishments: establishments.length, personalAccounts: personalQueues.length, agents: (store.establishments || []).filter(e => !e.deletedAt).reduce((n, e) => n + (e.staff || []).filter(person => !person.deletedAt).length, 0), users: establishments.length + personalQueues.length + (store.establishments || []).filter(e => !e.deletedAt).reduce((n, e) => n + (e.staff || []).filter(person => !person.deletedAt).length, 0), visitors: allTickets.filter(t => t.source !== "carryover").length, served: allTickets.filter(t => t.status === "served").length }, establishments, personalAccounts: personalQueues.map(q => ({ id:q.id, name:q.name, createdAt:q.createdAt })) });
      }

      const adminEstablishmentRoute = pathname.match(/^\/api\/admin\/establishments\/([^/]+)$/);
      if (request.method === "DELETE" && adminEstablishmentRoute) {
        requireAdmin(request);
        const store = readStore();
        const establishment = findEstablishment(store, adminEstablishmentRoute[1]);
        establishment.deletedAt = new Date().toISOString();
        establishment.ownerPasswordHash = hashPassword(crypto.randomBytes(32).toString("hex"));
        for (const person of (establishment.staff || [])) { person.active = false; person.revoked = true; person.deletedAt ||= establishment.deletedAt; }
        store.sessions = (store.sessions || []).filter(session => session.establishmentId !== establishment.id);
        writeStore(store);
        return json(response, 200, { ok: true, deleted: "establishment", archived: true });
      }
      const adminStaffRoute = pathname.match(/^\/api\/admin\/establishments\/([^/]+)\/staff\/([^/]+)$/);
      if (request.method === "DELETE" && adminStaffRoute) {
        requireAdmin(request);
        const store = readStore();
        const establishment = findEstablishment(store, adminStaffRoute[1]);
        const staff = (establishment.staff || []).find(person => person.id === adminStaffRoute[2]);
        if (!staff) throw new HttpError(404, "Agent introuvable.");
        staff.active = false; staff.revoked = true; staff.deletedAt = new Date().toISOString();
        store.sessions = (store.sessions || []).filter(session => session.staffId !== staff.id);
        writeStore(store);
        return json(response, 200, { ok: true, deleted: "staff", archived: true });
      }
      if (request.method === "DELETE" && pathname === "/api/admin/personal-accounts") {
        requireAdmin(request);
        const body = await readBody(request);
        const store = readStore();
        const queue = (store.queues || []).find(q => q.id === String(body.queueId || "") && !q.establishmentId);
        if (!queue) throw new HttpError(404, "Compte personnel introuvable.");
        queue.deletedAt = new Date().toISOString();
        queue.passwordHash = hashPassword(crypto.randomBytes(32).toString("hex"));
        store.sessions = (store.sessions || []).filter(session => session.queueId !== queue.id);
        writeStore(store);
        return json(response, 200, { ok: true, deleted: "personal-account", archived: true });
      }

      if (request.method === "GET" && adminEstablishmentRoute) {
        requireAdmin(request);
        const store = readStore();
        const org = findEstablishment(store, adminEstablishmentRoute[1]);
        const queues = (store.queues || []).filter(q => q.establishmentId === org.id);
        const services = queues.map(q => { const days = (q.days || []).map(d => ({ date:d.date, state:d.state, total:(d.tickets || []).filter(t=>t.source !== "carryover").length, served:(d.tickets || []).filter(t=>t.status === "served").length, waiting:(d.tickets || []).filter(t=>t.status === "waiting").length, cancelled:(d.tickets || []).filter(t=>t.status === "cancelled").length })); return { name:q.name, staffName:(org.staff || []).find(x=>x.id===q.staffId)?.name || "Agent", days }; });
        const tickets = queues.flatMap(q => (q.days || []).flatMap(d => d.tickets || []));
        return json(response, 200, { establishment:{ name:org.name, city:org.city || "", commune:org.commune || "", quarter:org.quarter || "", createdAt:org.createdAt }, agents:(org.staff || []).filter(person => !person.deletedAt).map(person => ({ id:person.id, name:person.name, active:Boolean(person.active && !person.revoked) })), totals:{ agents:(org.staff || []).filter(person => !person.deletedAt).length, services:queues.length, visitors:tickets.filter(t=>t.source !== "carryover").length, served:tickets.filter(t=>t.status === "served").length, waiting:tickets.filter(t=>t.status === "waiting").length, cancelled:tickets.filter(t=>t.status === "cancelled").length }, services });
      }

      if (request.method === "POST" && pathname === "/api/logout") {
        const session = sessionFromRequest(request);
        const cookies = Object.fromEntries((request.headers.cookie || "").split(";").map((part) => part.trim().split("=")));
        const token = cookies.nexora_session;
        if (token) {
          sessions.delete(token);
          const store = readStore();
          const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
          store.sessions = (store.sessions || []).filter((item) => item.tokenHash !== tokenHash);
          writeStore(store);
        }
        return json(response, 200, { ok: true }, { "set-cookie": "nexora_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" });
      }

      if (request.method === "POST" && pathname === "/api/establishments") {
        enforceLoginLimit(request, "establishment-register");
        const body = await readBody(request);
        const name = String(body.name || "").trim();
        const password = String(body.password || "");
        if (name.length < 2 || name.length > 120) throw new HttpError(400, "Le nom de l’établissement doit contenir entre 2 et 120 caractères.");
        if (password.length < 8 || password.length > 128) throw new HttpError(400, "Le code secret doit contenir au moins 8 caractères.");
        const store = readStore();
        store.establishments ||= [];
        if (store.establishments.some((item) => !item.deletedAt && item.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase())) throw new HttpError(409, "Un établissement porte déjà ce nom. Contactez son responsable ou choisissez un nom distinct.");
        const establishment = { id: crypto.randomUUID(), name, city: "", commune: "", quarter: "", ownerPasswordHash: hashPassword(password), staff: [], queueIds: [], createdAt: new Date().toISOString() };
        store.establishments.push(establishment);
        writeStore(store);
        clearLoginLimit(request, "establishment-register");
        const token = crypto.randomBytes(32).toString("hex");
        createSession(token, { establishmentId: establishment.id, role: "owner", expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
        return json(response, 201, { establishment: safeEstablishment(store, establishment) }, { "set-cookie": sessionCookie(token, request) });
      }

      if (request.method === "POST" && pathname === "/api/establishment-sessions") {
        const body = await readBody(request);
        const store = readStore();
        const establishmentName = String(body.name || "").trim();
        const establishment = (store.establishments || []).find((item) => !item.deletedAt && item.name.trim().toLocaleLowerCase() === establishmentName.toLocaleLowerCase());
        if (!establishment) throw new HttpError(401, "Nom de l’établissement ou code secret incorrect.");
        const password = String(body.password || "");
        if (!passwordMatches(password, establishment.ownerPasswordHash)) throw new HttpError(401, "Identifiant ou code secret incorrect.");
        const token = crypto.randomBytes(32).toString("hex");
        createSession(token, { establishmentId: establishment.id, role: "owner", expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
        return json(response, 200, { establishment: safeEstablishment(store, establishment) }, { "set-cookie": sessionCookie(token, request) });
      }

      const establishmentRoute = pathname.match(/^\/api\/establishments\/([^/]+)$/);
      if (request.method === "DELETE" && establishmentRoute) {
        const store = readStore();
        const establishment = findEstablishment(store, establishmentRoute[1]);
        const session = getEstablishmentSession(request, establishment.id);
        if (session.role !== "owner") throw new HttpError(403, "Seul le propriétaire peut supprimer ce compte.");
        establishment.deletedAt = new Date().toISOString();
        establishment.ownerPasswordHash = hashPassword(crypto.randomBytes(32).toString("hex"));
        for (const person of (establishment.staff || [])) { person.active = false; person.revoked = true; person.deletedAt ||= establishment.deletedAt; }
        store.sessions = (store.sessions || []).filter(item => item.establishmentId !== establishment.id);
        writeStore(store);
        return json(response, 200, { ok: true, archived: true }, { "set-cookie": "nexora_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" });
      }
      if (request.method === "DELETE" && pathname === "/api/account") {
        const session = sessionFromRequest(request);
        if (!session || !session.queueId || session.establishmentId || session.role === "staff") throw new HttpError(401, "Connectez-vous au compte personnel à supprimer.");
        const store = readStore();
        const queue = (store.queues || []).find(item => item.id === session.queueId && !item.establishmentId);
        if (!queue) throw new HttpError(404, "Compte personnel introuvable.");
        queue.deletedAt = new Date().toISOString();
        queue.passwordHash = hashPassword(crypto.randomBytes(32).toString("hex"));
        store.sessions = (store.sessions || []).filter(item => item.queueId !== queue.id);
        writeStore(store);
        return json(response, 200, { ok: true, archived: true }, { "set-cookie": "nexora_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" });
      }
      if (request.method === "GET" && establishmentRoute) {
        const store = readStore();
        const establishment = findEstablishment(store, establishmentRoute[1]);
        getEstablishmentSession(request, establishment.id);
        return json(response, 200, { establishment: safeEstablishment(store, establishment) });
      }

      const ownerServiceRoute = pathname.match(/^\/api\/establishments\/([^/]+)\/services\/([^/]+)$/);
      if (request.method === "GET" && ownerServiceRoute) {
        const store = readStore();
        const establishment = findEstablishment(store, ownerServiceRoute[1]);
        getEstablishmentSession(request, establishment.id);
        const queue = store.queues.find((item) => item.id === ownerServiceRoute[2] && item.establishmentId === establishment.id);
        if (!queue) throw new HttpError(404, "Service introuvable dans cet établissement.");
        return json(response, 200, { service: ownerQueue(queue), establishment: { id: establishment.id, name: establishment.name } });
      }

      const staffRoute = pathname.match(/^\/api\/establishments\/([^/]+)\/staff$/);
      if (request.method === "POST" && staffRoute) {
        const body = await readBody(request);
        const store = readStore();
        const establishment = findEstablishment(store, staffRoute[1]);
        getEstablishmentSession(request, establishment.id);
        const name = String(body.name || "").trim();
        const serviceName = String(body.serviceName || name).trim();
        if (name.length < 2 || name.length > 100) throw new HttpError(400, "Le nom du collaborateur doit contenir entre 2 et 100 caractères.");
        const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        if (establishment.staff.some((person) => !person.deletedAt && person.name.toLocaleLowerCase() === name.toLocaleLowerCase())) throw new HttpError(409, "Ce nom de collaborateur existe déjà dans cet établissement.");
        let secret = "";
        for (let attempt = 0; attempt < 100; attempt++) {
          const candidate = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(0, alphabet.length)]).join("");
          const collision = (store.establishments || []).some(org => (org.staff || []).some(person =>
            !person.deletedAt && person.secretHash && passwordMatches(candidate, person.secretHash)));
          if (!collision) { secret = candidate; break; }
        }
        if (!secret) throw new HttpError(503, "Impossible de générer un code agent unique. Réessayez.");
        const staff = { id: crypto.randomUUID(), name, secretHash: hashPassword(secret), active: true, createdAt: new Date().toISOString() };
        const queue = { id: crypto.randomUUID(), name: serviceName || name, location: [establishment.city, establishment.commune, establishment.quarter].filter(Boolean).join(", "), voiceLanguage: "fr-FR", passwordHash: hashPassword(secret), days: [], establishmentId: establishment.id, staffId: staff.id };
        establishment.staff.push(staff);
        establishment.queueIds.push(queue.id);
        store.queues.push(queue);
        writeStore(store);
        return json(response, 201, { establishment: safeEstablishment(store, establishment), staff: { id: staff.id, name: staff.name, active: staff.active }, serviceId: queue.id, generatedSecret: secret });
      }

      const establishmentArchivesRoute = pathname.match(/^\/api\/establishments\/([^/]+)\/archives$/);
      if (request.method === "GET" && establishmentArchivesRoute) {
        const store = readStore();
        const establishment = findEstablishment(store, establishmentArchivesRoute[1]);
        getEstablishmentSession(request, establishment.id);
        const archives = (establishment.queueIds || []).flatMap((id) => {
          const queue = store.queues.find((item) => item.id === id);
          if (!queue) return [];
          return (queue.days || []).filter((day) => day.state === "closed" || day.state === "archived")
            .map((day) => ({ serviceName: queue.name, day }));
        }).sort((a, b) => String(b.day.date).localeCompare(String(a.day.date)));
        return json(response, 200, { archives });
      }

      const ownerServicePauseRoute = pathname.match(/^\/api\/establishments\/([^/]+)\/services\/([^/]+)\/pause$/);
      if (request.method === "POST" && ownerServicePauseRoute) {
        const body = await readBody(request);
        const store = readStore();
        const establishment = findEstablishment(store, ownerServicePauseRoute[1]);
        getEstablishmentSession(request, establishment.id);
        const queue = store.queues.find((item) => item.id === ownerServicePauseRoute[2] && item.establishmentId === establishment.id);
        if (!queue) throw new HttpError(404, "Service introuvable.");
        const day = activeDay(queue);
        if (!day) throw new HttpError(409, "Ce service n’a pas de journée active.");
        if (body.resume === true) {
          day.state = "active"; day.pauseUntil = null; addEvent(day, "owner_resumed_service");
        } else {
          const minutes = Number(body.minutes);
          if (!Number.isInteger(minutes) || minutes < 1 || minutes > 480) throw new HttpError(400, "La durée doit être comprise entre 1 et 480 minutes.");
          day.state = "paused"; day.pauseUntil = new Date(Date.now() + minutes * 60_000).toISOString();
          addEvent(day, "owner_paused_service", { minutes, pauseUntil: day.pauseUntil });
        }
        writeStore(store);
        return json(response, 200, { establishment: safeEstablishment(store, establishment) });
      }

      const staffStatusRoute = pathname.match(/^\/api\/establishments\/([^/]+)\/staff\/([^/]+)$/);
      if (request.method === "PATCH" && staffStatusRoute) {
        const body = await readBody(request);
        const store = readStore();
        const establishment = findEstablishment(store, staffStatusRoute[1]);
        getEstablishmentSession(request, establishment.id);
        const staff = establishment.staff.find((person) => person.id === staffStatusRoute[2]);
        if (!staff) throw new HttpError(404, "Collaborateur introuvable.");
        if (typeof body.active !== "boolean") throw new HttpError(400, "Indiquez le nouvel état d’accès.");
        staff.active = body.active;
        staff.updatedAt = new Date().toISOString();
        if (!staff.active) {
          for (const queue of store.queues.filter((item) => item.establishmentId === establishment.id && item.staffId === staff.id)) {
            const day = activeDay(queue);
            if (day) { day.state = "paused"; day.pauseUntil = null; addEvent(day, "staff_access_suspended"); }
          }
        }
        writeStore(store);
        return json(response, 200, { establishment: safeEstablishment(store, establishment) });
      }

      if (request.method === "DELETE" && staffStatusRoute) {
        const store = readStore();
        const establishment = findEstablishment(store, staffStatusRoute[1]);
        getEstablishmentSession(request, establishment.id);
        const staff = establishment.staff.find((person) => person.id === staffStatusRoute[2]);
        if (!staff) throw new HttpError(404, "Collaborateur introuvable.");
        staff.active = false;
        staff.revoked = true;
        staff.revokedAt = new Date().toISOString();
        addEventToStaffQueue(store, establishment, staff, "staff_access_revoked");
        writeStore(store);
        return json(response, 200, { establishment: safeEstablishment(store, establishment) });
      }

      if (request.method === "POST" && pathname === "/api/establishment-staff-sessions") {
        const body = await readBody(request);
        const store = readStore();
        const name = String(body.name || "").trim();
        const secret = String(body.secret || "");
        if (name.length < 2 || name.length > 100 || secret.length !== 6) throw new HttpError(400, "Saisissez votre nom et votre code secret à six caractères.");
        const matches = [];
        for (const organization of (store.establishments || []).filter(item => !item.deletedAt)) {
          for (const person of (organization.staff || [])) {
            if (!person.deletedAt && person.name.toLocaleLowerCase() === name.toLocaleLowerCase() && passwordMatches(secret, person.secretHash)) matches.push({ establishment: organization, staff: person });
          }
        }
        if (matches.length !== 1) throw new HttpError(401, "Nom, code secret incorrect ou combinaison non unique.");
        const { establishment, staff } = matches[0];
        if (!staff.active || staff.revoked) throw new HttpError(403, "Votre accès à cet établissement est suspendu ou retiré.");
        const queue = store.queues.find((item) => item.establishmentId === establishment.id && item.staffId === staff.id);
        if (!queue) throw new HttpError(404, "Aucun service n’est associé à ce collaborateur.");
        const token = crypto.randomBytes(32).toString("hex");
        createSession(token, { queueId: queue.id, establishmentId: establishment.id, staffId: staff.id, role: "staff", expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
        return json(response, 200, { queue: ownerQueue(queue), establishment: { id: establishment.id, name: establishment.name }, staff: { id: staff.id, name: staff.name } }, { "set-cookie": sessionCookie(token, request) });
      }

      if (request.method === "GET" && pathname === "/api/staff/personal-qr") {
        if (!QRCode) throw new HttpError(503, "La génération des QR codes n’est pas disponible.");
        const session = sessionFromRequest(request);
        if (!session || session.role !== "staff" || !session.staffId || session.expiresAt < Date.now()) throw new HttpError(401, "Connectez-vous avec votre compte agent.");
        const store = readStore();
        const establishment = store.establishments?.find((item) => item.id === session.establishmentId);
        const staff = establishment?.staff.find((item) => item.id === session.staffId);
        if (!staff?.active || staff.revoked) throw new HttpError(403, "Votre accès à cet établissement est suspendu ou retiré.");
        const queue = store.queues.find((item) => item.establishmentId === establishment.id && item.staffId === staff.id);
        if (!queue) throw new HttpError(404, "Aucun service n’est associé à ce compte agent.");
        const protocol = request.socket.encrypted || request.headers["x-forwarded-proto"] === "https" ? "https" : "http";
        const qrText = new URL(`/?queue=${encodeURIComponent(queue.id)}`, `${protocol}://${request.headers.host}`).toString();
        const qr = await QRCode.toDataURL(qrText, { errorCorrectionLevel: "H", margin: 2, width: 420 });
        return json(response, 200, { qr, qrText, staff: { id: staff.id, name: staff.name }, establishment: { id: establishment.id, name: establishment.name } });
      }

      if (request.method === "POST" && pathname === "/api/professionals") {
        enforceLoginLimit(request, "personal-register");
        const body = await readBody(request);
        const name = String(body.name || "").trim();
        const location = String(body.location || "").trim();
        const password = String(body.password || "");
        if (name.length < 2 || name.length > 100) throw new HttpError(400, "Le nom du service doit contenir entre 2 et 100 caractères.");
        if (location.length > 160) throw new HttpError(400, "L’adresse ne peut pas dépasser 160 caractères.");
        if (password.length < 8 || password.length > 128) throw new HttpError(400, "Le code secret doit contenir au moins 8 caractères.");

        const store = readStore();
        const queue = {
          id: crypto.randomUUID(),
          name,
          location,
          voiceLanguage: "fr-FR",
          passwordHash: hashPassword(password),
          days: [],
        };
        store.queues.push(queue);
        writeStore(store);
        clearLoginLimit(request, "personal-register");

        const token = crypto.randomBytes(32).toString("hex");
        createSession(token, { queueId: queue.id, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
        return json(response, 201, { queue: ownerQueue(queue) }, {
          "set-cookie": sessionCookie(token, request),
        });
      }

      if (request.method === "POST" && pathname === "/api/sessions") {
        const body = await readBody(request);
        const store = readStore();
        const queue = findQueue(store, String(body.queueId || ""));
        if (queue.deletedAt) throw new HttpError(410, "Ce compte a été supprimé. Les archives sont conservées.");
        if (!passwordMatches(String(body.password || ""), queue.passwordHash)) {
          throw new HttpError(401, "Identifiant ou code secret incorrect.");
        }
        const token = crypto.randomBytes(32).toString("hex");
        createSession(token, { queueId: queue.id, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
        return json(response, 200, { queue: ownerQueue(queue) }, {
          "set-cookie": sessionCookie(token, request),
        });
      }

      const publicQueueMatch = pathname.match(/^\/api\/queues\/([^/]+)\/public$/);
      if (request.method === "GET" && publicQueueMatch) {
        const queue = findQueue(readStore(), publicQueueMatch[1]);
        return json(response, 200, queueSummary(queue));
      }

      const deviceBoardsRoute = pathname.match(/^\/api\/queues\/([^/]+)\/device-boards$/);
      if (request.method === "POST" && deviceBoardsRoute) {
        const body = await readBody(request);
        const store = readStore();
        const queue = findQueue(store, deviceBoardsRoute[1]);
        getSession(request, queue.id);
        const day = activeDay(queue);
        if (!day || !["prepared", "active", "paused"].includes(day.state)) throw new HttpError(409, "Préparez une journée avant de créer une borne.");
        const name = String(body.name || "").trim();
        if (name.length < 2 || name.length > 60) throw new HttpError(400, "Le nom de la borne doit contenir entre 2 et 60 caractères.");
        day.deviceBoards ||= [];
        const code = createUniqueDayCode(store);
        const codeHash = crypto.createHash("sha256").update(code).digest("hex");
        if (day.deviceBoards.some(item => item.codeHash === codeHash)) throw new HttpError(409, "Réessayez de générer le code.");
        const board = { id: crypto.randomUUID(), name, codeHash, createdAt: new Date().toISOString(), sessions: [] };
        day.deviceBoards.push(board);
        addEvent(day, "device_board_created", { boardId: board.id, boardName: name });
        writeStore(store);
        return json(response, 201, { id: board.id, name, code, date: day.date });
      }

      if (request.method === "POST" && pathname === "/api/device-sessions") {
        const body = await readBody(request);
        const code = String(body.code || "").trim().toUpperCase();
        const boardName = String(body.name || "").trim();
        if (!/^[2-9A-HJ-NP-Z]{6}$/.test(code)) throw new HttpError(400, "Saisissez le code à 6 caractères affiché par le professionnel.");
        const codeHash = crypto.createHash("sha256").update(code).digest("hex");
        const store = readStore();
        for (const queue of store.queues) {
          const day = activeDay(queue);
          if (!day || !["active", "prepared", "paused"].includes(day.state) || (day.state === "active" && isAfterClosingTime(day.closingTime))) continue;
          const board = (day.deviceBoards || []).find(item => item.codeHash === codeHash && item.name.toLowerCase() === boardName.toLowerCase());
          const legacyMatch = !boardName && day.deviceCodeHash === codeHash;
          if (!board && !legacyMatch) continue;
          const token = crypto.randomBytes(32).toString("base64url");
          const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
          day.deviceSessions ||= [];
          day.deviceSessions.push(tokenHash);
          if (board) { board.sessions ||= []; board.sessions.push(tokenHash); }
          addEvent(day, "device_connected", board ? { boardId: board.id, boardName: board.name } : {});
          writeStore(store);
          return json(response, 200, { token, queueName: queue.name, boardName: board?.name || "Borne d’inscription" });
        }
        throw new HttpError(404, "Code invalide ou journée non active.");
      }

      const deviceLogoutRoute = pathname.match(/^\/api\/device-sessions\/([^/]+)\/logout$/);
      if (deviceLogoutRoute && request.method === "POST") {
        const tokenHash = crypto.createHash("sha256").update(deviceLogoutRoute[1]).digest("hex");
        const store = readStore(); let found = false;
        for (const queue of store.queues || []) for (const day of queue.days || []) {
          const before = (day.deviceSessions || []).length;
          day.deviceSessions = (day.deviceSessions || []).filter(token => token !== tokenHash);
          if (day.deviceSessions.length !== before) { found = true; }
          for (const board of day.deviceBoards || []) board.sessions = (board.sessions || []).filter(token => token !== tokenHash);
        }
        if (found) writeStore(store);
        return json(response, 200, { ok: true });
      }
      const deviceSessionMatch = pathname.match(/^\/api\/device-sessions\/([^/]+)$/);
      if (request.method === "GET" && deviceSessionMatch) {
        const token = deviceSessionMatch[1];
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
        const store = readStore();
        for (const queue of store.queues) {
          const day = (queue.days || []).find((item) => (item.deviceSessions || []).includes(tokenHash));
          if (!day) continue;
          const capacityReached = day.limit !== null && visitorCount(day) >= day.limit;
          const closed = day.state === "closed" || day.state === "archived";
          return json(response, 200, {
            queueId: queue.id,
            queueName: queue.name,
            boardName: (day.deviceBoards || []).find(board => (board.sessions || []).includes(tokenHash))?.name || "Borne d’inscription",
            nextNumber: String(nextTicketNumber(day)).padStart(3, "0"),
            state: day.state,
            capacityReached,
            closed,
            registrationOpen: day.state === "active" && !isAfterClosingTime(day.closingTime) && !capacityReached,
          });
        }
        throw new HttpError(410, "La journée de cette borne est terminée. Connectez-la à la prochaine journée.");
      }

      const privateQueueMatch = pathname.match(/^\/api\/queues\/([^/]+)$/);
      if (request.method === "GET" && privateQueueMatch) {
        const store = readStore();
        const queue = findQueue(store, privateQueueMatch[1]);
        const session = getSession(request, queue.id);
        if (session.role === "staff" && session.staffId) {
          const org = store.establishments?.find((item) => item.id === session.establishmentId);
          const staff = org?.staff.find((item) => item.id === session.staffId);
          if (!staff?.active || staff.revoked) throw new HttpError(403, "Votre accès à cet établissement a été suspendu ou retiré.");
        }
        const result = ownerQueue(queue);
        // Un agent rattaché à un établissement ne reçoit jamais les journées archivées.
        if (session.role === "staff") {
          result.days = result.days.filter((day) => day.state !== "closed" && day.state !== "archived");
        }
        return json(response, 200, result);
      }

      const settingsRoute = pathname.match(/^\/api\/queues\/([^/]+)\/settings$/);
      if (request.method === "PATCH" && settingsRoute) {
        const body = await readBody(request);
        const store = readStore();
        const queue = findQueue(store, settingsRoute[1]);
        getSession(request, queue.id);
        if (!["fr-FR", "ln-CD", "sw-CD"].includes(body.voiceLanguage)) {
          throw new HttpError(400, "Choisissez une langue prise en charge pour les annonces.");
        }
        queue.voiceLanguage = body.voiceLanguage;
        const day = activeDay(queue);
        if (day) addEvent(day, "voice_language_changed", { voiceLanguage: body.voiceLanguage });
        writeStore(store);
        return json(response, 200, ownerQueue(queue));
      }

      const qrMatch = pathname.match(/^\/api\/queues\/([^/]+)\/qr$/);
      if (request.method === "GET" && qrMatch) {
        if (!QRCode) throw new HttpError(503, "Le module QR est absent. Exécutez npm install avant de générer un QR code.");
        const queue = findQueue(readStore(), qrMatch[1]);
        getSession(request, queue.id);
        const protocol = request.socket.encrypted || request.headers["x-forwarded-proto"] === "https" ? "https" : "http";
        const qr = await QRCode.toDataURL(new URL(`/?queue=${encodeURIComponent(queue.id)}`, `${protocol}://${request.headers.host}`).toString(), {
          margin: 2,
          width: 360,
        });
        return json(response, 200, { qr });
      }

      const withdrawMatch = pathname.match(/^\/api\/tickets\/([^/]+)\/withdraw$/);
      if (request.method === "POST" && withdrawMatch) {
        const body = await readBody(request);
        const visitorId = String(body.visitorId || "").trim();
        if (!visitorId) throw new HttpError(400, "Identifiant visiteur manquant.");
        const store = readStore();
        for (const queue of store.queues) {
          for (const day of queue.days || []) {
            const ticket = (day.tickets || []).find((item) => item.id === withdrawMatch[1]);
            if (!ticket) continue;
            if (!ticket.visitorId || ticket.visitorId !== visitorId) throw new HttpError(403, "Vous ne pouvez pas supprimer ce numéro depuis cet appareil.");
            if (!["waiting", "deferred"].includes(ticket.status)) throw new HttpError(409, "Ce numéro a déjà été traité ou appelé. Il ne peut plus être supprimé ici.");
            const now = new Date().toISOString();
            ticket.status = "cancelled";
            ticket.completedAt = now;
            ticket.updatedAt = now;
            ticket.currentlyCalled = false;
            if (day.currentTicketId === ticket.id) day.currentTicketId = null;
            recalculateCurrent(day);
            addEvent(day, "visitor_withdrew", { ticketId: ticket.id, number: ticket.number });
            writeStore(store);
            return json(response, 200, { success: true, message: "Votre numéro a été supprimé." });
          }
        }
        throw new HttpError(404, "Numéro introuvable.");
      }

      const ticketMatch = pathname.match(/^\/api\/tickets\/([^/]+)$/);
      if (request.method === "GET" && ticketMatch) {
        const store = readStore();
        for (const queue of store.queues) {
          for (const day of queue.days) {
            const ticket = day.tickets.find((item) => item.id === ticketMatch[1]);
            if (!ticket) continue;
            const waitingTickets = day.tickets.filter((item) => item.status === "waiting");
            const currentIndex = waitingTickets.findIndex((item) => item.id === day.currentTicketId);
            const currentTicket = waitingTickets.find((item) => item.id === day.currentTicketId);
            const ticketIndex = waitingTickets.findIndex((item) => item.id === ticket.id);
            const statusMessages = {
              waiting: "Vous êtes dans la file d’attente.",
              served: "Votre passage est terminé. Merci.",
              cancelled: "Votre inscription a été annulée.",
              deferred: "Votre passage a été mis de côté. Contactez l’accueil si nécessaire.",
              transferred: "Votre passage a été reporté à la prochaine journée.",
            };
            return json(response, 200, {
              id: ticket.id,
              queueName: queue.name,
              number: String(ticket.number).padStart(3, "0"),
              name: ticket.name,
              status: ticket.status === "waiting" && ticket.id === day.currentTicketId && ticket.currentlyCalled ? "called" : ticket.status,
              ahead: ticket.status === "waiting" && ticketIndex >= 0
                ? Math.max(0, ticketIndex - Math.max(currentIndex, 0))
                : 0,
              currentNumber: currentTicket?.currentlyCalled ? currentTicket.number : null,
              total: visitorCount(day),
              calledAt: ticket.calledAt,
              updatedAt: ticket.updatedAt || ticket.registeredAt,
              originDate: ticket.originDate || null,
              successorId: ticket.transferToTicketId || null,
              state: day.state,
              pauseUntil: day.pauseUntil || null,
              message: statusMessages[ticket.status],
            });
          }
        }
        throw new HttpError(404, "Ticket introuvable.");
      }

      const dayRoute = pathname.match(/^\/api\/queues\/([^/]+)\/day$/);
      if (request.method === "POST" && dayRoute) {
        const body = await readBody(request);
        const store = readStore();
        const queue = findQueue(store, dayRoute[1]);
        getSession(request, queue.id);
        if (activeDay(queue)) throw new HttpError(409, "Une journée est déjà en cours.");
        const date = String(body.date || "");
        const startTime = String(body.startTime || "00:00");
        const closingTime = String(body.closingTime || "23:59");
        const limit = body.limit === "" || body.limit == null ? null : Number(body.limit);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(closingTime)) {
          throw new HttpError(400, "La date et les heures de la journée sont obligatoires.");
        }
        if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 100000)) {
          throw new HttpError(400, "La limite doit être un nombre entier positif.");
        }
        const day = {
          id: crypto.randomUUID(),
          date,
          startTime,
          closingTime,
          limit,
          state: body.prepared === true ? "prepared" : "active",
          startedAt: body.prepared === true ? null : new Date().toISOString(),
          closedAt: null,
          pauseUntil: null,
          currentTicketId: null,
          tickets: [],
          events: [],
          deviceSessions: [],
        };
        // Une réouverture à la même date crée une nouvelle session indépendante :
        // elle repart au numéro 001 et ne réimporte pas les visiteurs de l'archive précédente.
        const reopeningSameDate = (queue.days || []).some((previous) => previous.date === date && ["closed", "archived"].includes(previous.state));
        const carryovers = reopeningSameDate ? [] : (queue.pendingTransfers || []);
        for (const transfer of carryovers) {
          const ticket = {
            id: crypto.randomUUID(),
            number: day.tickets.length + 1,
            name: transfer.name,
            source: "carryover",
            visitorId: transfer.visitorId || null,
            status: "waiting",
            registeredAt: new Date().toISOString(),
            calledAt: null,
            completedAt: null,
            originTicketId: transfer.originTicketId,
            originDate: transfer.originDate,
          };
          const originDay = queue.days.find((item) => item.id === transfer.previousDayId);
          const previousTicket = originDay?.tickets.find((item) => item.id === transfer.previousTicketId);
          if (previousTicket) previousTicket.transferToTicketId = ticket.id;
          day.tickets.push(ticket);
        }
        if (!reopeningSameDate) queue.pendingTransfers = [];
        if (day.tickets[0]) day.currentTicketId = day.tickets[0].id;
        addEvent(day, body.prepared === true ? "day_prepared" : "day_started", { carriedOver: carryovers.length });
        queue.days.unshift(day);
        writeStore(store);
        return json(response, 201, ownerQueue(queue));
      }

      const startDayRoute = pathname.match(/^\/api\/queues\/([^/]+)\/start-day$/);
      if (request.method === "POST" && startDayRoute) {
        const store = readStore();
        const queue = findQueue(store, startDayRoute[1]);
        getSession(request, queue.id);
        const day = activeDay(queue);
        if (!day || day.state !== "prepared") throw new HttpError(409, "Aucune journée préparée à démarrer.");
        day.state = "active";
        day.startedAt = new Date().toISOString();
        addEvent(day, "day_started");
        writeStore(store);
        return json(response, 200, ownerQueue(queue));
      }

      const visitorsRoute = pathname.match(/^\/api\/queues\/([^/]+)\/visitors$/);
      if (request.method === "POST" && visitorsRoute) {
        const body = await readBody(request);
        const store = readStore();
        const queue = findQueue(store, visitorsRoute[1]);
        const day = activeDay(queue);
        if (!day || day.state !== "active") throw new HttpError(409, "Les inscriptions sont fermées pour le moment.");
        if (isAfterClosingTime(day.closingTime)) throw new HttpError(409, "L’heure limite d’inscription est dépassée.");
        const name = String(body.name || "").trim();
        if (name.length < 2 || name.length > 180) throw new HttpError(400, "Veuillez saisir un nom complet valide.");
        const source = body.source === "kiosk" ? "kiosk" : "qr";
        const visitorId = source === "qr" ? String(body.visitorId || "").trim() : "";
        if (source === "qr" && (visitorId.length < 8 || visitorId.length > 100)) throw new HttpError(400, "Identifiant visiteur invalide. Rechargez NEXORA Q puis réessayez.");
        if (visitorId) {
          const existing = store.queues.flatMap((item) => item.days || []).flatMap((item) => item.tickets || [])
            .find((item) => item.visitorId === visitorId && ["waiting", "deferred"].includes(item.status));
          if (existing) throw new HttpError(409, "Vous avez déjà un numéro actif. Supprimez votre numéro actuel avant de rejoindre une autre file.");
        }
        if (source === "kiosk") {
          const device = getDeviceSession(request, store);
          if (device.queue.id !== queue.id || device.day.id !== day.id) throw new HttpError(403, "Cette borne est associée à un autre service.");
        }
        if (day.limit !== null && visitorCount(day) >= day.limit) throw new HttpError(409, "La capacité maximale de la journée est atteinte.");
        const ticket = {
          id: crypto.randomUUID(),
          number: nextTicketNumber(day),
          name,
          source,
          visitorId: visitorId || null,
          status: "waiting",
          registeredAt: new Date().toISOString(),
          calledAt: null,
          completedAt: null,
        };
        day.tickets.push(ticket);
        if (!day.currentTicketId) day.currentTicketId = ticket.id;
        addEvent(day, "visitor_registered", { ticketId: ticket.id, number: ticket.number, source });
        writeStore(store);
        return json(response, 201, {
          id: ticket.id,
          number: String(ticket.number).padStart(3, "0"),
          queueName: queue.name,
        });
      }

      const actionRoute = pathname.match(/^\/api\/queues\/([^/]+)\/tickets\/([^/]+)\/action$/);
      if (request.method === "POST" && actionRoute) {
        const body = await readBody(request);
        const store = readStore();
        const queue = findQueue(store, actionRoute[1]);
        getSession(request, queue.id);
        const day = activeDay(queue);
        if (!day) throw new HttpError(409, "Aucune journée active.");
        const ticket = ticketForAction(day, actionRoute[2]);
        if (body.action === "call" && ticket.status === "waiting") {
          const previousCurrent = day.tickets.find((item) => item.id === day.currentTicketId);
          if (previousCurrent && previousCurrent.id !== ticket.id) previousCurrent.currentlyCalled = false;
          ticket.calledAt = new Date().toISOString();
          ticket.updatedAt = ticket.calledAt;
          ticket.currentlyCalled = true;
          day.currentTicketId = ticket.id;
          addEvent(day, "visitor_called", { ticketId: ticket.id, number: ticket.number });
        } else if (body.action === "served" && ticket.status === "waiting") {
          ticket.status = "served";
          ticket.currentlyCalled = false;
          ticket.completedAt = new Date().toISOString();
          ticket.updatedAt = ticket.completedAt;
          addEvent(day, "visitor_served", { ticketId: ticket.id, number: ticket.number });
          recalculateCurrent(day);
        } else if (body.action === "cancel" && ticket.status === "waiting") {
          ticket.status = "cancelled";
          ticket.currentlyCalled = false;
          ticket.completedAt = new Date().toISOString();
          ticket.updatedAt = ticket.completedAt;
          addEvent(day, "visitor_cancelled", { ticketId: ticket.id, number: ticket.number });
          recalculateCurrent(day);
        } else if (body.action === "defer" && ticket.status === "waiting") {
          ticket.status = "deferred";
          ticket.currentlyCalled = false;
          ticket.updatedAt = new Date().toISOString();
          addEvent(day, "visitor_deferred", { ticketId: ticket.id, number: ticket.number });
          recalculateCurrent(day);
        } else if (body.action === "recall" && ticket.status === "deferred") {
          const previousCurrent = day.tickets.find((item) => item.id === day.currentTicketId);
          if (previousCurrent && previousCurrent.id !== ticket.id) previousCurrent.currentlyCalled = false;
          ticket.status = "waiting";
          ticket.updatedAt = new Date().toISOString();
          ticket.calledAt = new Date().toISOString();
          ticket.currentlyCalled = true;
          addEvent(day, "visitor_recalled", { ticketId: ticket.id, number: ticket.number });
          recalculateCurrent(day);
        } else {
          throw new HttpError(409, "Cette action ne peut pas être appliquée à ce visiteur.");
        }
        if (body.action === "recall") day.currentTicketId = ticket.id;
        writeStore(store);
        return json(response, 200, ownerQueue(queue));
      }

      const pauseRoute = pathname.match(/^\/api\/queues\/([^/]+)\/pause$/);
      if (request.method === "POST" && pauseRoute) {
        const body = await readBody(request);
        const store = readStore();
        const queue = findQueue(store, pauseRoute[1]);
        getSession(request, queue.id);
        const day = activeDay(queue);
        if (!day) throw new HttpError(409, "Aucune journée active.");
        if (body.resume) {
          day.state = "active";
          day.pauseUntil = null;
          addEvent(day, "day_resumed");
        } else {
          const minutes = Number(body.minutes);
          if (!Number.isInteger(minutes) || minutes < 1 || minutes > 480) {
            throw new HttpError(400, "La durée de pause doit être comprise entre 1 et 480 minutes.");
          }
          day.state = "paused";
          day.pauseUntil = new Date(Date.now() + minutes * 60_000).toISOString();
          addEvent(day, "day_paused", { minutes, pauseUntil: day.pauseUntil });
        }
        writeStore(store);
        return json(response, 200, ownerQueue(queue));
      }

      const deviceCodeRoute = pathname.match(/^\/api\/queues\/([^/]+)\/device-code$/);
      if (request.method === "POST" && deviceCodeRoute) {
        const store = readStore();
        const queue = findQueue(store, deviceCodeRoute[1]);
        getSession(request, queue.id);
        const day = activeDay(queue);
        if (!day || !["active", "prepared"].includes(day.state) || (day.state === "active" && isAfterClosingTime(day.closingTime))) throw new HttpError(409, "La journée n’est pas disponible pour connecter un board.");
        const code = createUniqueDayCode(store);
        day.deviceCodeHash = crypto.createHash("sha256").update(code).digest("hex");
        addEvent(day, "device_code_created");
        writeStore(store);
        return json(response, 200, { code, expiresAt: day.closingTime, date: day.date });
      }

      const closeRoute = pathname.match(/^\/api\/queues\/([^/]+)\/close$/);
      if (request.method === "POST" && closeRoute) {
        const body = await readBody(request);
        const store = readStore();
        const queue = findQueue(store, closeRoute[1]);
        getSession(request, queue.id);
        const day = activeDay(queue);
        if (!day) throw new HttpError(409, "Aucune journée active.");
        // Les visiteurs mis de côté ne sont jamais reportés : ils sont supprimés à la clôture.
        const deferred = day.tickets.filter((ticket) => ticket.status === "deferred");
        const pending = day.tickets.filter((ticket) => ticket.status === "waiting");
        if (pending.length && !["cancel", "transfer"].includes(body.remainingAction)) {
          throw new HttpError(400, "Choisissez de supprimer ou de transférer les visiteurs non traités.");
        }
        const now = new Date().toISOString();
        for (const ticket of deferred) {
          ticket.status = "cancelled";
          ticket.completedAt = now;
          ticket.updatedAt = now;
          addEvent(day, "visitor_deferred_removed_on_close", { ticketId: ticket.id, number: ticket.number });
        }
        if (body.remainingAction === "transfer") {
          queue.pendingTransfers ||= [];
          for (const ticket of pending) {
            ticket.status = "transferred";
            ticket.updatedAt = now;
            queue.pendingTransfers.push({
              name: ticket.name,
              originTicketId: ticket.originTicketId || ticket.id,
              originDate: ticket.originDate || day.date,
              previousDayId: day.id,
              previousTicketId: ticket.id,
              visitorId: ticket.visitorId || null,
            });
          }
        } else {
          for (const ticket of pending) {
            ticket.status = "cancelled";
            ticket.completedAt = now;
            ticket.updatedAt = now;
          }
        }
        day.state = "closed";
        day.closedAt = now;
        day.archivedAt = now;
        day.pauseUntil = null;
        // Conserver les sessions de borne pour qu’elles affichent « Inscriptions atteintes ».
        // Elles ne peuvent plus inscrire : l’API vérifie toujours la journée active et son état.
        day.deviceCodeHash = null;
        addEvent(day, "day_closed", { remainingAction: body.remainingAction || "none", affectedVisitors: pending.length + deferred.length, deferredRemoved: deferred.length });
        writeStore(store);
        return json(response, 200, ownerQueue(queue));
      }

      return json(response, 404, { error: "Ressource introuvable." });
    } catch (error) {
      if (error instanceof HttpError) return json(response, error.status, { error: error.message });
      if (error?.status === 503) return json(response, 503, { error: error.message }, { "retry-after": String(error.retryAfter || 5) });
      console.error(error);
      return json(response, 500, { error: "Une erreur est survenue. Réessayez." });
    }
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  ensureDatabaseReady().then(() => {
    const server = createServer();
    server.listen(port, () => {
      console.log(`NEXORA Q ${APP_VERSION} est disponible sur le port ${port} (PostgreSQL connecté).`);
    });
    let stopping = false;
    const shutdown = (signal) => {
      if (stopping) return;
      stopping = true;
      console.log(`${signal} reçu : arrêt propre en cours.`);
      server.closeRealtimeStreams();
      server.close(async () => { await closeDatabase().catch(() => {}); process.exit(0); });
      setTimeout(() => process.exit(0), 10000).unref();
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  }).catch((error) => {
    console.error("Démarrage impossible : configurez DATABASE_URL avec une connexion PostgreSQL valide.", error.message);
    process.exitCode = 1;
  });
  process.on("unhandledRejection", (reason) => console.error("Promesse rejetée non gérée :", reason));
}

module.exports = { createServer, minutesInServiceTimezone };
