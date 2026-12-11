const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { URL } = require("node:url");
const QRCode = require("qrcode");
const { readStore, writeStore } = require("./db");

const publicDirectory = __dirname;
const sessions = new Map();
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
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

function getSession(request, queueId) {
  const cookies = Object.fromEntries(
    (request.headers.cookie || "")
      .split(";")
      .map((cookie) => cookie.trim().split("="))
      .filter(([name, value]) => name && value),
  );
  const session = sessions.get(cookies.nexora_session);
  if (!session || session.expiresAt < Date.now() || session.queueId !== queueId) {
    throw new HttpError(401, "Session expirée. Connectez-vous de nouveau.");
  }
  return session;
}

function findQueue(store, queueId) {
  const queue = store.queues.find((item) => item.id === queueId);
  if (!queue) throw new HttpError(404, "Service introuvable.");
  return queue;
}

function activeDay(queue) {
  return queue.days.find((day) => day.state === "active" || day.state === "paused") || null;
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
    days: queue.days.map(({ deviceCodeHash, deviceSessions, ...day }) => ({
      ...day,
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
    const day = activeDay(queue);
    if (!day) continue;
    if ((day.deviceSessions || []).includes(hashedToken)) return { queue, day };
  }
  throw new HttpError(410, "La journée de cette borne est terminée. Connectez-la à la prochaine journée.");
}

function createDeviceCode() {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = crypto.randomBytes(8);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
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

function isAfterClosingTime(closingTime) {
  const [hour, minute] = closingTime.split(":").map(Number);
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes() >= hour * 60 + minute;
}

function createServer() {
  return http.createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    const pathname = decodeURIComponent(url.pathname);

    try {
      if (request.method === "GET" && pathname === "/api/health") {
        return json(response, 200, { ok: true });
      }

      if (request.method === "POST" && pathname === "/api/professionals") {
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

        const token = crypto.randomBytes(32).toString("hex");
        sessions.set(token, { queueId: queue.id, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
        return json(response, 201, { queue: ownerQueue(queue) }, {
          "set-cookie": sessionCookie(token, request),
        });
      }

      if (request.method === "POST" && pathname === "/api/sessions") {
        const body = await readBody(request);
        const store = readStore();
        const queue = findQueue(store, String(body.queueId || ""));
        if (!passwordMatches(String(body.password || ""), queue.passwordHash)) {
          throw new HttpError(401, "Identifiant ou code secret incorrect.");
        }
        const token = crypto.randomBytes(32).toString("hex");
        sessions.set(token, { queueId: queue.id, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
        return json(response, 200, { queue: ownerQueue(queue) }, {
          "set-cookie": sessionCookie(token, request),
        });
      }

      const publicQueueMatch = pathname.match(/^\/api\/queues\/([^/]+)\/public$/);
      if (request.method === "GET" && publicQueueMatch) {
        const queue = findQueue(readStore(), publicQueueMatch[1]);
        return json(response, 200, queueSummary(queue));
      }

      if (request.method === "POST" && pathname === "/api/device-sessions") {
        const body = await readBody(request);
        const code = String(body.code || "").trim().toUpperCase();
        if (!/^[2-9A-HJ-NP-Z]{8}$/.test(code)) throw new HttpError(400, "Saisissez le code à 8 caractères affiché par le professionnel.");
        const codeHash = crypto.createHash("sha256").update(code).digest("hex");
        const store = readStore();
        for (const queue of store.queues) {
          const day = activeDay(queue);
          if (!day || day.state !== "active" || isAfterClosingTime(day.closingTime) || day.deviceCodeHash !== codeHash) continue;
          const token = crypto.randomBytes(32).toString("base64url");
          day.deviceSessions ||= [];
          day.deviceSessions.push(crypto.createHash("sha256").update(token).digest("hex"));
          addEvent(day, "device_connected");
          writeStore(store);
          return json(response, 200, { token, queueName: queue.name });
        }
        throw new HttpError(404, "Code invalide ou journée non active.");
      }

      const deviceSessionMatch = pathname.match(/^\/api\/device-sessions\/([^/]+)$/);
      if (request.method === "GET" && deviceSessionMatch) {
        const token = deviceSessionMatch[1];
        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
        const store = readStore();
        for (const queue of store.queues) {
          const day = activeDay(queue);
          if (!day || !(day.deviceSessions || []).includes(tokenHash)) continue;
          return json(response, 200, {
            queueId: queue.id,
            queueName: queue.name,
            nextNumber: String(nextTicketNumber(day)).padStart(3, "0"),
            state: day.state,
            registrationOpen: day.state === "active" && !isAfterClosingTime(day.closingTime) && (day.limit === null || visitorCount(day) < day.limit),
          });
        }
        throw new HttpError(410, "La journée de cette borne est terminée. Connectez-la à la prochaine journée.");
      }

      const privateQueueMatch = pathname.match(/^\/api\/queues\/([^/]+)$/);
      if (request.method === "GET" && privateQueueMatch) {
        const store = readStore();
        const queue = findQueue(store, privateQueueMatch[1]);
        getSession(request, queue.id);
        return json(response, 200, ownerQueue(queue));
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
        const queue = findQueue(readStore(), qrMatch[1]);
        getSession(request, queue.id);
        const protocol = request.socket.encrypted || request.headers["x-forwarded-proto"] === "https" ? "https" : "http";
        const qr = await QRCode.toDataURL(new URL(`/?queue=${encodeURIComponent(queue.id)}`, `${protocol}://${request.headers.host}`).toString(), {
          margin: 2,
          width: 360,
        });
        return json(response, 200, { qr });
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
        const startTime = String(body.startTime || "");
        const closingTime = String(body.closingTime || "");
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
          state: "active",
          startedAt: new Date().toISOString(),
          closedAt: null,
          pauseUntil: null,
          currentTicketId: null,
          tickets: [],
          events: [],
          deviceSessions: [],
        };
        const carryovers = queue.pendingTransfers || [];
        for (const transfer of carryovers) {
          const ticket = {
            id: crypto.randomUUID(),
            number: day.tickets.length + 1,
            name: transfer.name,
            source: "carryover",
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
        queue.pendingTransfers = [];
        if (day.tickets[0]) day.currentTicketId = day.tickets[0].id;
        addEvent(day, "day_started", { carriedOver: carryovers.length });
        queue.days.unshift(day);
        writeStore(store);
        return json(response, 201, ownerQueue(queue));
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
        if (!day || day.state !== "active" || isAfterClosingTime(day.closingTime)) throw new HttpError(409, "Les inscriptions sont fermées. Vérifiez la journée ou son heure de fermeture.");
        const code = createDeviceCode();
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
        const pending = day.tickets.filter((ticket) => ticket.status === "waiting" || ticket.status === "deferred");
        if (pending.length && !["cancel", "transfer"].includes(body.remainingAction)) {
          throw new HttpError(400, "Choisissez d’annuler ou de reporter les visiteurs restants.");
        }
        const now = new Date().toISOString();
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
        day.deviceCodeHash = null;
        day.deviceSessions = [];
        addEvent(day, "day_closed", { remainingAction: body.remainingAction || "none", affectedVisitors: pending.length });
        writeStore(store);
        return json(response, 200, ownerQueue(queue));
      }

      if (request.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return fs.createReadStream(path.join(publicDirectory, "index.html")).pipe(response);
      }

      if (request.method === "GET" && ["/app.js", "/styl.css"].includes(pathname)) {
        const filePath = path.join(publicDirectory, pathname.slice(1));
        response.writeHead(200, { "content-type": mimeTypes[path.extname(filePath)] });
        return fs.createReadStream(filePath).pipe(response);
      }

      return json(response, 404, { error: "Ressource introuvable." });
    } catch (error) {
      if (error instanceof HttpError) return json(response, error.status, { error: error.message });
      console.error(error);
      return json(response, 500, { error: "Une erreur est survenue. Réessayez." });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  createServer().listen(port, () => {
    console.log(`NEXORA est disponible sur http://localhost:${port}`);
  });
}

module.exports = { createServer };