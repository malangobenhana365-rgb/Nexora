const app = document.querySelector("#app");
const toast = document.querySelector("#toast");
const state = {
  screen: "home",
  queueId: localStorage.getItem("nexora_queue_id"),
  identity: JSON.parse(localStorage.getItem("nexora_identity") || "null"),
  visitorId: localStorage.getItem("nexora_visitor_id") || (() => { const id = crypto.randomUUID(); localStorage.setItem("nexora_visitor_id", id); return id; })(),
  queue: null,
  establishment: null,
  establishmentId: localStorage.getItem("nexora_establishment_id"),
  staff: null,
  staffEstablishment: null,
  staffPreparedDay: false,
  staffDayCode: null,
  ticketId: null,
  source: "qr",
  returnTo: "scanner",
  cameraStream: null,
  qrScanner: null,
  refreshTimer: null,
  deviceToken: localStorage.getItem("nexora_device_token"),
  deviceQueueId: null,
  wakeLock: null,
  lastTicketNotice: null,
  lastServiceState: null,
  trackedTickets: [],
  trackedStates: new Map(),
  sharedScreenToken: null,
  sharedScreenTimer: null,
  sharedScreenEvents: null,
  sharedScreen: null,
  realtime: null,
  dashboardSync: null,
  offline: false,
  reconnectTimer: null,
  reconnectAttempts: 0,
  qrHandling: false,
};

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
})[character]);

const fullName = (identity) => [identity?.lastName, identity?.postName]
  .filter(Boolean)
  .join(" ") || [identity?.firstName].filter(Boolean).join(" ");

// ───────── Synchronisation : temps réel (SSE) + actualisation de secours ─────────
// Le flux SSE prévient immédiatement d'un changement ; l'actualisation périodique ne sert que de filet de
// sécurité (ralentie tant que le flux est actif) et reprend à pleine cadence dès que le flux est coupé.
const REALTIME_SLOW_MS = 30000;
const REALTIME_SILENCE_MS = 70000;

function startSmartPolling(callback, intervalMs, options = {}) {
  let running = false;
  let lastRun = 0;
  const run = async (force = false) => {
    if (document.hidden || running) return;
    const live = typeof options.realtime === "function" ? options.realtime() : options.realtime;
    if (force !== true && live?.live && Date.now() - lastRun < (options.slowMs || REALTIME_SLOW_MS)) return;
    running = true;
    lastRun = Date.now();
    try { await callback(); } finally { running = false; }
  };
  const timer = setInterval(run, intervalMs);
  if (options.immediate !== false) run(true);
  return timer;
}

function openRealtime(path, onUpdate) {
  const controller = { live: false, attempts: 0 };
  let source = null;
  let stopped = false;
  let retryTimer = null;
  let silenceTimer = null;
  const armSilenceWatch = () => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => { controller.live = false; source?.close(); scheduleRetry(); }, REALTIME_SILENCE_MS);
  };
  const scheduleRetry = () => {
    if (stopped) return;
    clearTimeout(retryTimer);
    const delay = Math.min(30000, 1000 * 2 ** Math.min(controller.attempts++, 5));
    retryTimer = setTimeout(connect, delay);
  };
  function connect() {
    if (stopped || !window.EventSource) return;
    clearTimeout(retryTimer);
    source?.close();
    source = new EventSource(path);
    source.addEventListener("ready", () => { controller.attempts = 0; controller.live = true; armSilenceWatch(); onUpdate("ready"); });
    source.addEventListener("update", () => { armSilenceWatch(); onUpdate("update"); });
    source.addEventListener("ping", armSilenceWatch);
    source.addEventListener("bye", () => { controller.live = false; source.close(); scheduleRetry(); });
    source.onerror = () => {
      controller.live = false;
      // EventSource se reconnecte seul tant que la connexion n'est pas définitivement refusée (401, 410, 503…).
      if (source.readyState === EventSource.CLOSED) scheduleRetry();
    };
  }
  controller.reconnect = () => { controller.attempts = 0; connect(); };
  controller.close = () => { stopped = true; controller.live = false; clearTimeout(retryTimer); clearTimeout(silenceTimer); source?.close(); };
  connect();
  return controller;
}

function closeRealtime() {
  state.realtime?.controller.close();
  state.realtime = null;
}

function useRealtime(key, screens, path, onUpdate) {
  if (state.realtime?.key === key) return state.realtime.controller;
  closeRealtime();
  state.realtime = { key, screens, controller: openRealtime(path, onUpdate) };
  return state.realtime.controller;
}

function currentRealtime() { return state.realtime?.controller; }

function localISODate(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function setOffline(offline) {
  if (state.offline === offline) return;
  state.offline = offline;
  let banner = document.querySelector("#network-banner");
  if (offline) {
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "network-banner";
      banner.setAttribute("role", "status");
      banner.setAttribute("aria-live", "polite");
      document.body.prepend(banner);
    }
    banner.textContent = "Connexion interrompue — NEXORA Q se reconnecte automatiquement…";
  } else {
    banner?.remove();
    notify("Connexion rétablie.");
    resyncCurrentScreen();
  }
}

function resyncCurrentScreen() {
  if (document.hidden) return;
  state.realtime?.controller.reconnect?.();
  if (state.screen === "shared-screen" && (state.sharedScreenToken || localStorage.getItem("nexora_shared_screen_token"))) { state.sharedScreenEvents?.reconnect?.(); refreshSharedScreen().catch(() => {}); }
  else if (state.screen === "kiosk" || state.screen === "kiosk-active") refreshKiosk().catch(() => {});
  else if (state.screen === "ticket") refreshTicket().catch(() => {});
  else if (state.screen === "track") refreshTrackedTickets().catch(() => {});
  else if (state.screen === "dashboard") refreshDashboard().catch(() => {});
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) { persistSpaceLock(); return; }
  const pending = sessionStorage.getItem("nexora_space_lock");
  if (pending) { try { showSpaceLock(JSON.parse(pending)); } catch { sessionStorage.removeItem("nexora_space_lock"); } return; }
  if (["dashboard", "shared-screen", "kiosk", "kiosk-active"].includes(state.screen)) requestWakeLock();
  resyncCurrentScreen();
});
window.addEventListener("pagehide", persistSpaceLock);
window.addEventListener("popstate", () => {
  if (!buildLockSnapshot()) return;
  persistSpaceLock();
  history.pushState({ nexoraPrivateSpace: true }, "", location.href);
  try { showSpaceLock(JSON.parse(sessionStorage.getItem("nexora_space_lock") || "null")); } catch {}
});
window.addEventListener("online", () => resyncCurrentScreen());
window.addEventListener("offline", () => setOffline(true));

function showReconnecting(retry) {
  render("reconnecting", `<section class="panel narrow-panel"><p class="eyebrow">RECONNEXION</p><h1>Connexion interrompue.</h1><p class="muted">Vos données sont conservées. NEXORA Q réessaie automatiquement.</p><button class="button button-outline full-width" data-action="retry-connection">Réessayer maintenant</button></section>`);
  clearTimeout(state.reconnectTimer);
  state.reconnectRetry = retry;
  state.reconnectTimer = setTimeout(() => { state.reconnectAttempts += 1; retry(); }, Math.min(15000, 2000 * 2 ** Math.min(state.reconnectAttempts, 3)));
}

function isTransientError(error) { return Boolean(error?.network) || error?.status === 0 || error?.status >= 500; }

async function showLocalNotification(title, body, tag) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const registration = await navigator.serviceWorker?.getRegistration?.();
    if (registration?.showNotification) {
      await registration.showNotification(title, { body, tag, renotify: true, icon: "/nexora-q-logo.png", badge: "/nexora-q-logo.png", vibrate: [200, 100, 200] });
      return;
    }
  } catch { /* repli ci-dessous */ }
  try { new Notification(title, { body, tag }); } catch { /* certains navigateurs mobiles n'autorisent pas le constructeur */ }
}

function registerServiceWorker() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
}

function getTrackedTicketIds() { const active = localStorage.getItem("nexora_ticket_id"); return active ? [active] : []; }
function rememberTicket(ticketId) { if (ticketId) localStorage.setItem("nexora_ticket_id", ticketId); localStorage.removeItem("nexora_ticket_ids"); }
function clearTrackedTicket(ticketId) { if (!ticketId || localStorage.getItem("nexora_ticket_id") === ticketId) localStorage.removeItem("nexora_ticket_id"); }

function notify(message) {
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(notify.timeout);
  notify.timeout = setTimeout(() => toast.classList.add("hidden"), 4000);
}

// Verrouillage local des espaces privés : aucun mot de passe ni code secret n'est stocké.
function buildLockSnapshot() {
  if (!["dashboard", "establishment-dashboard", "staff-account", "staff-organize-day", "shared-screen", "kiosk-active"].includes(state.screen)) return null;
  if (state.screen === "shared-screen") return { kind: "shared-screen", screenName: state.sharedScreen?.screenName || "", returnScreen: "shared-screen" };
  if (state.screen === "kiosk-active") return { kind: "kiosk", boardName: state.kioskSession?.boardName || "", returnScreen: "kiosk-active" };
  if (state.staff) return { kind: "staff", name: state.staff.name, returnScreen: "dashboard", queueId: state.queueId };
  if (state.establishment && state.establishmentId) return { kind: "establishment", name: state.establishment.name, returnScreen: "establishment-dashboard", establishmentId: state.establishmentId };
  if (state.queueId) return { kind: "personal", queueId: state.queueId, returnScreen: "dashboard" };
  return null;
}
function persistSpaceLock() {
  const snapshot = buildLockSnapshot();
  if (snapshot) sessionStorage.setItem("nexora_space_lock", JSON.stringify(snapshot));
}
function showSpaceLock(snapshot) {
  if (!snapshot) return;
  state.pendingSpaceLock = snapshot;
  closeRealtime(); stopDashboardSync(); clearInterval(state.refreshTimer); state.refreshTimer = null;
  releaseWakeLock();
  const fields = snapshot.kind === "personal" ? `<label>Identifiant du service<input name="queueId" required value="${escapeHtml(snapshot.queueId)}"></label><label>Code secret<input name="secret" type="password" required autocomplete="current-password"></label>`
    : snapshot.kind === "establishment" ? `<label>Nom de la structure<input name="name" required value="${escapeHtml(snapshot.name)}"></label><label>Code secret<input name="secret" type="password" required autocomplete="current-password"></label>`
    : snapshot.kind === "staff" ? `<label>Nom de l’agent<input name="name" required value="${escapeHtml(snapshot.name)}"></label><label>Code secret à six caractères<input name="secret" type="password" required minlength="6" maxlength="6" autocomplete="current-password"></label>`
    : `<label>${snapshot.kind === "kiosk" ? "Nom de la borne" : "Nom de l’écran"}<input name="name" required value="${escapeHtml(snapshot.boardName || snapshot.screenName)}"></label><label>Code secret à six caractères<input name="code" type="password" required minlength="6" maxlength="6" autocomplete="current-password"></label>`;
  render("space-locked", `<section class="panel narrow-panel lock-panel"><p class="eyebrow">PROTECTION DE VOTRE ESPACE</p><h1>Espace verrouillé.</h1><p class="muted">Pour protéger les données, saisissez de nouveau votre code secret. Vous retrouverez votre page et votre journée dans leur état précédent.</p><form data-form="resume-lock" class="form-stack">${fields}<button class="button button-dark full-width" type="submit">Déverrouiller et reprendre →</button></form></section>`);
}
async function resumeLockedSpace(values) {
  const snapshot = state.pendingSpaceLock || JSON.parse(sessionStorage.getItem("nexora_space_lock") || "null");
  if (!snapshot) return home();
  if (snapshot.kind === "personal") {
    const result = await api("/api/sessions", { method: "POST", body: JSON.stringify({ queueId: values.queueId, password: values.secret }) });
    state.queueId = result.queue.id; state.queue = result.queue; localStorage.setItem("nexora_queue_id", state.queueId); await loadDashboard();
  } else if (snapshot.kind === "establishment") {
    const result = await api("/api/establishment-sessions", { method: "POST", body: JSON.stringify({ name: values.name, password: values.secret }) });
    state.establishmentId = result.establishment.id; state.establishment = result.establishment; localStorage.setItem("nexora_establishment_id", state.establishmentId); establishmentDashboard(result.establishment);
  } else if (snapshot.kind === "staff") {
    const result = await api("/api/establishment-staff-sessions", { method: "POST", body: JSON.stringify({ name: values.name, secret: values.secret }) });
    state.queueId = result.queue.id; state.queue = result.queue; state.staff = result.staff; state.staffEstablishment = result.establishment; localStorage.setItem("nexora_queue_id", state.queueId); await loadDashboard();
    if (snapshot.returnScreen === "staff-account") staffAccount(result.staff, result.establishment);
    else if (snapshot.returnScreen === "staff-organize-day") staffOrganizeDay();
  } else if (snapshot.kind === "shared-screen") {
    await connectSharedScreen(values.name, String(values.code).toUpperCase());
  } else if (snapshot.kind === "kiosk") {
    await connectKiosk(String(values.code).toUpperCase(), values.name);
  }
  sessionStorage.removeItem("nexora_space_lock"); state.pendingSpaceLock = null;
}

async function api(path, options = {}) {
  const { timeoutMs = 15000, ...fetchOptions } = options;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(path, {
      ...fetchOptions,
      signal: controller.signal,
      credentials: "same-origin",
      headers: {
        ...(fetchOptions.body ? { "content-type": "application/json" } : {}),
        ...fetchOptions.headers,
      },
    });
  } catch {
    const error = new Error(navigator.onLine === false
      ? "Vous êtes hors ligne. NEXORA Q se reconnectera automatiquement."
      : "Le serveur ne répond pas pour le moment. Nouvelle tentative automatique.");
    error.status = 0;
    error.network = true;
    setOffline(true);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  const result = await response.json().catch(() => ({}));
  if (response.status === 502 || response.status === 503 || response.status === 504) setOffline(true);
  else setOffline(false);
  if (!response.ok) {
    const error = new Error(result.error || "La requête n’a pas abouti.");
    error.status = response.status;
    error.transient = response.status >= 500;
    throw error;
  }
  return result;
}

function stopCamera() {
  if (state.qrScanner) {
    state.qrScanner.stop();
    state.qrScanner.destroy();
    state.qrScanner = null;
  }
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((track) => track.stop());
    state.cameraStream = null;
  }
}

function rememberIssuedDeviceCode(kind, result) {
  try {
    const saved = JSON.parse(sessionStorage.getItem("nexora_issued_device_codes") || "[]");
    const next = saved.filter(item => item.id !== result.id);
    next.unshift({ id: result.id, kind, name: result.name, code: result.code, date: result.date || "" });
    sessionStorage.setItem("nexora_issued_device_codes", JSON.stringify(next.slice(0, 20)));
  } catch { sessionStorage.setItem("nexora_issued_device_codes", JSON.stringify([{ id: result.id, kind, name: result.name, code: result.code, date: result.date || "" }])); }
}
function savedDeviceCodesMarkup() {
  try {
    const saved = JSON.parse(sessionStorage.getItem("nexora_issued_device_codes") || "[]");
    if (!Array.isArray(saved) || !saved.length) return "";
    return `<div class="saved-device-codes"><h3>Codes générés sur cet appareil</h3>${saved.map(item => `<div class="visitor-row"><span class="visitor-name">${item.kind === "screen" ? "Écran" : "Borne"} · ${escapeHtml(item.name)}</span><strong class="saved-device-code">${escapeHtml(item.code)}</strong><button class="mini-button" data-action="copy-persisted-device-code" data-code="${escapeHtml(item.code)}">Copier</button></div>`).join("")}<p class="form-note">Ces codes restent disponibles dans cet onglet. Ils cessent de fonctionner lorsque leur journée est clôturée.</p></div>`;
  } catch { return ""; }
}

function renderPersistentCode(screen, content) {
  // Les codes restent visibles après une actualisation accidentelle ; ils ne disparaissent que lorsque l’utilisateur quitte cet écran.
  sessionStorage.setItem("nexora_pending_code_screen", JSON.stringify({ screen, content }));
  render(screen, content);
}

function render(screen, content) {
  stopCamera();
  clearInterval(state.refreshTimer);
  clearTimeout(state.reconnectTimer);
  const keepAwakeScreens = new Set(["dashboard", "shared-screen", "kiosk", "kiosk-active"]);
  if (!keepAwakeScreens.has(screen)) releaseWakeLock();
  if (state.realtime && !state.realtime.screens.includes(screen)) closeRealtime();
  if (screen !== "dashboard") stopDashboardSync();
  // Actualisation en place du même écran (temps réel) : on conserve la position de défilement et les champs en cours de saisie.
  const refreshInPlace = state.screen === screen && screen === "dashboard";
  const typed = refreshInPlace ? captureFormValues() : null;
  const scrollY = window.scrollY;
  state.screen = screen;
  if (["dashboard", "establishment-dashboard", "staff-account", "staff-organize-day", "shared-screen", "kiosk-active"].includes(screen) && !history.state?.nexoraPrivateSpace) {
    history.pushState({ nexoraPrivateSpace: true }, "", location.href);
  }
  app.innerHTML = content;
  if (typed) restoreFormValues(typed);
  document.querySelector("#site-menu").classList.add("hidden");
  document.querySelector(".menu-button").setAttribute("aria-expanded", "false");
  if (refreshInPlace) window.scrollTo({ top: scrollY }); else window.scrollTo({ top: 0, behavior: "smooth" });
  if (keepAwakeScreens.has(screen)) requestWakeLock();
}

function captureFormValues() {
  const values = [];
  for (const form of app.querySelectorAll("form[data-form]")) {
    for (const field of form.elements) {
      if (!field.name || field.type === "password" || field.type === "submit") continue;
      values.push({ form: form.dataset.form, name: field.name, value: field.value, focused: document.activeElement === field });
    }
  }
  return values;
}

function restoreFormValues(values) {
  for (const entry of values) {
    const field = app.querySelector(`form[data-form="${entry.form}"] [name="${entry.name}"]`);
    if (!field || field.defaultValue !== field.value) continue;
    if (entry.value !== field.value) field.value = entry.value;
    if (entry.focused) field.focus();
  }
}

function accountDeviceType() { return localStorage.getItem("nexora_account_device_type"); }
function accountCreationAllowed(type) {
  const existing = accountDeviceType();
  return !existing || existing === type;
}
function showAccountCreationBlocked(type) {
  const existing = accountDeviceType();
  const label = existing === "personal" ? "compte personnel" : "compte établissement";
  notify(`Ce téléphone est déjà associé à un ${label}. Vous pouvez vous connecter à un autre espace, mais pas créer un second type de compte ici.`);
  if (type === "personal") loginForm(); else establishmentLoginForm("owner");
}
function setAccountDeviceType(type) {
  if (!accountDeviceType()) localStorage.setItem("nexora_account_device_type", type);
}
function clearAccountView() {
  state.queueId = null; state.queue = null; state.establishment = null; state.establishmentId = null;
  state.staff = null; state.staffEstablishment = null;
  localStorage.removeItem("nexora_queue_id");
  localStorage.removeItem("nexora_establishment_id");
}
async function closeServerSession() {
  try { await api("/api/logout", { method: "POST" }); } catch {}
  clearAccountView();
}

const NEXORA_WELCOME_GUIDE = `GUIDE D’ACCUEIL ET D’UTILISATION DE NEXORA Q

Madame, Monsieur,

Toute l'équipe de NEXORA Q vous souhaite la bienvenue et vous remercie d'avoir choisi notre solution pour améliorer l'organisation de votre accueil et la gestion des files d'attente.

1. Choisir son type de compte

Avant de commencer, choisissez le compte adapté à vos besoins :

- Compte établissement : pour gérer plusieurs files d'attente et plusieurs agents depuis un espace centralisé.
- Compte personnel : pour gérer individuellement une seule file d'attente, sans administrer une équipe.

2. Organisation du compte établissement

- Le responsable (Manager) : crée et supervise les comptes des agents, puis organise les activités de l'établissement.
- L'agent : accueille les visiteurs, effectue les inscriptions si nécessaire et gère sa propre file d'attente.

Chaque agent possède son compte et son code secret personnel.

3. Créer et organiser sa journée

Chaque agent crée sa journée, définit ses horaires et, si nécessaire, la limite des inscriptions. Cette étape permet d'organiser les passages et de maîtriser l'accueil.

4. Installer les moyens d'inscription

L'agent peut utiliser deux moyens :

- Le QR code : à télécharger et à imprimer pour permettre aux visiteurs de s'inscrire directement avec leur téléphone.
- La borne d'inscription : un appareil mis à la disposition des visiteurs pour qu'ils obtiennent eux-mêmes leur numéro.

Les deux moyens alimentent la même file d'attente et utilisent la même numérotation.

5. Utiliser les écrans partagés

Les écrans partagés permettent d'afficher les mêmes informations que l'espace de l'agent et d'effectuer des appels depuis plusieurs guichets.

Exemple : un seul agent peut organiser trois guichets et confier un écran à chaque collaborateur. Ils peuvent ainsi appeler plusieurs visiteurs simultanément pour accélérer le service et réduire l'attente.

6. Compte personnel : fonctionnement

Le titulaire accueille les visiteurs, crée sa journée, définit ses horaires et gère seul sa file d'attente. Il peut également connecter ses bornes et écrans partagés, puis utiliser son QR code pour faciliter les inscriptions, sans avoir à gérer des comptes d'agents.

7. Quelques règles importantes

- Gardez vos codes secrets confidentiels.
- Utilisez un appareil et un code de connexion propres à chaque borne et écran.
- Associez chaque équipement à la bonne journée et à la bonne file d'attente.
- Vérifiez votre connexion Internet et le fonctionnement des équipements.
- Protégez les informations des visiteurs et clôturez correctement vos journées.

Conclusion

En suivant ces étapes, vous pourrez mieux organiser votre accueil, accélérer les appels et réduire le temps d'attente des visiteurs.

Nous vous remercions pour votre confiance.

NEXORA Q – Tower Sky Digital
Innover aujourd'hui, bâtir demain.`;

function welcomeGuide(fromSettings = false) {
  state.guideFromSettings = fromSettings;
  render("welcome-guide", `
    <section class="panel guide-panel">
      <p class="eyebrow">TOWER SKY DIGITAL · BIENVENUE</p>
      <h1>Guide d’accueil et d’utilisation de NEXORA Q</h1>
      <p class="muted">Écoutez le guide ou lisez-le à votre rythme. Vous pouvez faire défiler le texte pendant la lecture.</p>
      <audio class="guide-audio" controls preload="metadata" src="/audioQ.mp3">Votre navigateur ne prend pas en charge la lecture audio.</audio>
      <div class="guide-text-scroll" tabindex="0" aria-label="Texte du guide d'accueil">
        <pre class="guide-text">${escapeHtml(NEXORA_WELCOME_GUIDE)}</pre>
      </div>
      <div class="guide-actions">
        <button class="button button-outline" data-action="welcome-guide-skip">Passer</button>
        <button class="button button-dark" data-action="welcome-guide-continue">Continuer <span>→</span></button>
      </div>
    </section>`);
}
function leaveWelcomeGuide() {
  localStorage.setItem("nexora_welcome_guide_seen", "1");
  if (state.guideFromSettings) globalSettings();
  else queueBranchHome("structure");
}

function globalSettings() {
  const isStaff = Boolean(state.staff);
  const isOwner = Boolean(state.establishment && state.establishmentId);
  const isPersonal = Boolean(state.queue && !isStaff && !isOwner);
  const archiveAccess = isStaff
    ? '<p class="notice notice-warm">Les archives ne sont pas accessibles depuis un compte agent. Seul le propriétaire de l’établissement peut les consulter.</p>'
    : isOwner
      ? '<button class="button button-outline full-width" data-action="establishment-archives">Archives de l’établissement →</button>'
      : isPersonal
        ? '<button class="button button-outline full-width" data-action="personal-settings">Archives de mon compte personnel →</button>'
        : '<p class="muted">Les archives sont réservées aux titulaires d’un compte personnel et aux propriétaires d’établissement.</p>';
  render("global-settings", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="home">← Retour</button>
      <p class="eyebrow">CENTRE DE CONTRÔLE NEXORA Q</p><h1>Paramètres.</h1>
      <p class="muted">Les réglages généraux sont disponibles à tous. Les archives et les fonctions privées dépendent de votre type de compte.</p>
      <div class="settings-group"><h2>Paramètres généraux</h2>
        <button class="button button-outline full-width" data-action="identity">Modifier mon identité visiteur</button>
        <button class="button button-outline full-width" data-action="about">À propos de NEXORA Q</button>
        <button class="button button-outline full-width" data-action="privacy">Confidentialité et sécurité</button>
        <button class="button button-outline full-width" data-action="welcome-guide-settings">Guide d’accueil : lire et écouter</button>
        <button class="button button-outline full-width" data-action="scan">Scanner un QR code</button>
        <button class="button button-outline full-width" data-action="kiosk">Se connecter à une borne extérieure</button>
        <button class="button button-outline full-width" data-action="shared-screen-access">Accéder à un écran partagé</button>
      </div>
      <div class="settings-group"><h2>Archives et historique</h2>${archiveAccess}</div>
      <div class="settings-group"><h2>Suppression du compte</h2><p class="notice notice-warm">La suppression est définitive pour l’accès au compte. Les archives historiques de la plateforme peuvent être conservées selon les règles de conservation.</p><button class="button button-danger full-width" data-action="delete-own-account">Supprimer mon compte personnel</button></div>
      <div class="settings-group"><h2>Session et comptes</h2>
        <p class="muted">Un seul espace professionnel peut être connecté à la fois sur ce navigateur. Vous pouvez quitter un espace puis vous connecter à un autre.</p>
        <button class="button button-dark full-width" data-action="switch-account">Changer de compte / Déconnexion</button>
      </div>
    </section>`);
}
function showSimpleInfo(kind) {
  const about = kind === "about";
  render(kind, `<section class="panel narrow-panel"><button class="back-link" data-action="global-settings">← Paramètres</button><p class="eyebrow">${about ? "TOWER SKY DIGITAL" : "PROTECTION DES DONNÉES"}</p><h1>${about ? "À propos de NEXORA Q." : "Confidentialité et sécurité."}</h1><p class="muted">${about ? "NEXORA Q est une solution de Tower Sky Digital dédiée à l’organisation intelligente des files d’attente, à la coordination des équipes et au suivi des visiteurs." : "Les informations de compte et les données des files sont accessibles selon les droits de votre session. Les agents ne peuvent pas consulter les archives de l’établissement. Les archives sont réservées au propriétaire et au titulaire du compte personnel concerné."}</p></section>`);
}
async function establishmentArchives() {
  if (!state.establishmentId || state.staff) { notify("Accès réservé au propriétaire de l’établissement."); return globalSettings(); }
  const result = await api(`/api/establishments/${encodeURIComponent(state.establishmentId)}/archives`);
  const archives = result.archives || [];
  render("establishment-archives", `<section class="panel narrow-panel"><button class="back-link" data-action="global-settings">← Paramètres</button><p class="eyebrow">ESPACE PROPRIÉTAIRE</p><h1>Archives de l’établissement.</h1><p class="muted">Consultation et téléchargement uniquement. Les données historiques ne peuvent pas être modifiées.</p><div class="archive-list">${archives.length ? archives.map(({ serviceName, day }) => `<details class="archive-day"><summary><span>${escapeHtml(serviceName)} · ${escapeHtml(day.date)}</span><small>${day.tickets.length} visiteurs</small><b>+</b></summary><div class="archive-actions"><button class="button button-outline" data-action="print-archive-owner" data-queue-name="${escapeHtml(serviceName)}" data-archive-date="${escapeHtml(day.date)}">Télécharger / Imprimer en PDF</button></div><div class="archive-tickets">${day.tickets.map(ticket => `<span><strong>${String(ticket.number).padStart(3,"0")}</strong> ${escapeHtml(ticket.name)} <small>${escapeHtml(ticket.status)}</small></span>`).join("")}</div></details>`).join("") : '<p class="muted">Aucune journée archivée pour le moment.</p>'}</div></section>`);
  state.establishmentArchives = archives;
}

function home() {
  queueBranchHome();
  const params = new URLSearchParams(location.search);
  const queueId = params.get("queue");
  const ticketId = params.get("ticket");
  if (ticketId) {
    history.replaceState({}, "", "/");
    rememberTicket(ticketId);
    showTicket(ticketId);
  } else if (queueId) {
    history.replaceState({}, "", "/");
    if (state.identity) openVisitor(queueId, "qr");
    else {
      state.queueId = queueId;
      state.source = "qr";
      state.returnTo = "join";
      identityForm();
    }
  }
}

function queueBranchHome(mode = "choice") {
  state.homeMode = mode;
  const choices = mode === "choice" ? `
    <section class="queue-entry-actions queue-entry-choice" aria-label="Choisir un espace">
      <button class="queue-entry-card" type="button" data-action="simple-user"><span class="queue-entry-icon">👤</span><span class="queue-entry-copy"><strong>Utilisateur simple</strong><small>Scanner le QR code d’un service</small></span></button>
      <button class="queue-entry-card" type="button" data-action="structure-connect"><span class="queue-entry-icon">🏢</span><span class="queue-entry-copy"><strong>Structure et Connect</strong><small>Accéder aux fonctionnalités professionnelles</small></span></button>
    </section>` : mode === "simple" ? `
    <section class="queue-entry-actions" aria-label="Espace utilisateur simple">
      <button class="queue-entry-card" type="button" data-action="scan"><span class="queue-entry-icon">▣</span><span class="queue-entry-copy"><strong>Scanner le QR code</strong><small>Rejoindre la file d’un service</small></span></button>
    </section>
    <button class="back-link queue-back-home" type="button" data-action="home-mode-back">← Retour</button>` : `
    <section class="queue-entry-actions" aria-label="Espace Structure et Connect">
      <button class="queue-entry-card" type="button" data-action="establishment"><span class="queue-entry-icon">🏢</span><span class="queue-entry-copy"><strong>Connecter une structure</strong><small>Créer ou ouvrir un compte propriétaire</small></span></button>
      <button class="queue-entry-card" type="button" data-action="staff-login"><span class="queue-entry-icon">⇄</span><span class="queue-entry-copy"><strong>Connexion agent</strong><small>Accéder à l’espace d’un agent</small></span></button>
      <button class="queue-entry-card" type="button" data-action="create-account"><span class="queue-entry-icon">♙</span><span class="queue-entry-copy"><strong>Compte personnel</strong><small>Créer un espace personnel</small></span></button>
      <button class="queue-entry-card" type="button" data-action="login"><span class="queue-entry-icon">🔐</span><span class="queue-entry-copy"><strong>Connexion personnelle</strong><small>Retrouver votre espace</small></span></button>
      <button class="queue-entry-card" type="button" data-action="kiosk"><span class="queue-entry-icon">▣</span><span class="queue-entry-copy"><strong>Connecter une borne</strong><small>Relier une borne à une journée</small></span></button>
      <button class="queue-entry-card" type="button" data-action="shared-screen-access"><span class="queue-entry-icon">▣</span><span class="queue-entry-copy"><strong>Accéder à un écran</strong><small>Rejoindre un écran partagé</small></span></button>
      <button class="queue-entry-card" type="button" data-action="track"><span class="queue-entry-icon">◷</span><span class="queue-entry-copy"><strong>Suivre un numéro</strong><small>Consulter votre position</small></span></button>
    </section>
    <button class="back-link queue-back-home" type="button" data-action="home-mode-back">← Retour au choix des espaces</button>`;
  render("queue-branch", `
    <section class="nexora-welcome queue-branch-welcome"><div class="nexora-orbit nexora-orbit-one"></div><div class="nexora-orbit nexora-orbit-two"></div><p class="nexora-kicker">TOWER SKY DIGITAL · SOLUTION PROFESSIONNELLE</p><div class="nexora-logo-mark"><img src="/nexora-q-logo.png" alt="Logo officiel NEXORA Q"></div><p class="product-overline">QUEUE MANAGEMENT</p><h1><span>NEXORA Q</span></h1><p class="nexora-intro">La gestion des files d’attente, avec précision, fluidité et maîtrise.</p><div class="hero-status"><i></i> PLATEFORME DE GESTION CENTRALISÉE</div></section>
    ${choices}`);
}

function identityForm() {
  render("identity", `
    <section class="panel narrow-panel"><button class="back-link" data-action="branch-queue">← Retour à NEXORA Q</button>
      <p class="eyebrow">PROFIL VISITEUR</p><h1>Comment vous appeler&nbsp;?</h1>
      <p class="muted">Votre nom et votre post-nom seront réutilisés automatiquement lors de vos prochains scans sur cet appareil.</p>
      <form data-form="identity" class="form-stack">
        <label>Nom<input name="lastName" autocomplete="family-name" required maxlength="60" value="${escapeHtml(state.identity?.lastName || "")}"></label>
        <label>Post-nom<input name="postName" required maxlength="60" value="${escapeHtml(state.identity?.postName || "")}"></label>
        <button class="button button-dark" type="submit">Enregistrer mon identité <span>→</span></button>
      </form><p class="form-note">Vous pourrez modifier ces informations dans les paramètres du profil visiteur.</p>
    </section>`);
}
function visitorSettings() {
  render("visitor-settings", `<section class="panel narrow-panel"><button class="back-link" data-action="track">← Retour au suivi</button>
    <p class="eyebrow">PARAMÈTRES VISITEUR</p><h1>Mon identité</h1>
    <form data-form="identity" class="form-stack">
      <label>Nom<input name="lastName" required maxlength="60" value="${escapeHtml(state.identity?.lastName || "")}"></label>
      <label>Post-nom<input name="postName" required maxlength="60" value="${escapeHtml(state.identity?.postName || "")}"></label>
      <button class="button button-dark" type="submit">Enregistrer les modifications</button>
    </form></section>`);
}

function scanner() {
  state.qrHandling = false;
  if (localStorage.getItem("nexora_ticket_id")) { showTrackedTicket(); notify("Vous avez déjà un numéro actif. Supprimez-le avant de scanner un autre QR code."); return; }
  render("scanner", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="home">← Accueil</button>
      <p class="eyebrow">REJOINDRE UNE FILE</p>
      <h1>Scannez le QR code du service.</h1>
      <p class="muted">Votre profil&nbsp;: <strong>${escapeHtml(fullName(state.identity))}</strong></p>
      <div class="camera-frame"><video id="camera" playsinline muted></video><span id="camera-hint">La caméra s’affichera ici.</span></div>
      <p class="form-note">La caméra arrière démarre automatiquement. Dès qu’un QR code officiel NEXORA Q est reconnu, votre numéro est attribué sans confirmation supplémentaire.</p>
    </section>
  `);
  // Le passage par l’écran scanner lance directement la demande d’autorisation caméra ; le scan démarre dès que la caméra est prête.
  startCamera().catch(() => {});
}

function accountForm(type = "personal") {
  const establishment = type === "establishment";
  if (establishment) {
    render("establishment-entry", `
      <section class="panel narrow-panel">
        <button class="back-link" data-action="branch-queue">← Retour à NEXORA Q</button>
        <p class="eyebrow">ESPACE ÉTABLISSEMENT</p>
        <h1>Bienvenue.</h1>
        <p class="muted">Connectez-vous si votre établissement possède déjà un compte, ou inscrivez-le pour commencer.</p>
        <div class="form-stack">
          <button class="button button-dark" data-action="establishment-login">Se connecter <span>→</span></button>
          <button class="button button-outline" data-action="establishment-register">S’inscrire <span>→</span></button>
        </div>
      </section>
    `);
    return;
  }
  if (!accountCreationAllowed("personal")) {
    render("account-form", `<section class="panel narrow-panel"><button class="back-link" data-action="branch-queue">← Retour à NEXORA Q</button><p class="eyebrow">ESPACE PROFESSIONNEL</p><h1>Compte personnel.</h1><p class="notice notice-warm">Ce téléphone est déjà associé à un compte établissement. La création d’un compte personnel supplémentaire n’est pas autorisée sur cet appareil.</p><p class="muted">Si vous possédez déjà un compte personnel, vous pouvez vous y connecter.</p><button class="button button-dark full-width" data-action="login">Se connecter à mon compte personnel →</button></section>`);
    return;
  }
  render("account-form", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="home">← Accueil</button>
      <p class="eyebrow">ESPACE PROFESSIONNEL</p>
      <h1>Créez votre file.</h1>
      <p class="muted">Configurez votre activité et votre compte professionnel indépendant.</p>
      <form data-form="create-account" class="form-stack">
        <label>Nom du professionnel ou du service<input name="name" required minlength="2" maxlength="100" placeholder="Ex. Cabinet Horizon"></label>
        <label>Adresse ou lieu d’activité<input name="location" maxlength="160" placeholder="Ex. Lubumbashi, Golf"></label>
        <label>Code secret du compte professionnel (8 caractères minimum)<input name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label>
        <button class="button button-dark" type="submit">Créer mon espace <span>→</span></button>
      </form>
      <div class="form-switch"><span>Vous avez déjà un espace&nbsp;?</span><button data-action="login">Se connecter</button></div>
    </section>
  `);
}

function establishmentRegisterForm() {
  if (!accountCreationAllowed("establishment")) { showAccountCreationBlocked("establishment"); return; }
  render("establishment-register", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="establishment">← Retour</button>
      <p class="eyebrow">INSCRIPTION</p><h1>Créer un compte établissement.</h1>
      <form data-form="create-establishment" class="form-stack">
        <label>Nom de l’établissement<input name="name" required minlength="2" maxlength="120" placeholder="Ex. Centre Horizon"></label>
        <label>Code secret (8 caractères minimum)<input name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label>
        <button class="button button-dark" type="submit">S’inscrire <span>→</span></button>
      </form>
    </section>
  `);
}

function establishmentLoginForm(mode = "owner") {
  const owner = mode === "owner";
  if (owner) {
    render("establishment-login", `
      <section class="panel narrow-panel">
        <button class="back-link" data-action="establishment">← Retour</button>
        <p class="eyebrow">CONNEXION ÉTABLISSEMENT</p><h1>Accéder à mon établissement.</h1>
        <form data-form="establishment-login" class="form-stack">
          <label>Nom de l’établissement<input name="name" required maxlength="120" autocomplete="username" placeholder="Nom utilisé lors de l’inscription"></label>
          <label>Code secret<input name="password" type="password" required autocomplete="current-password"></label>
          <button class="button button-dark" type="submit">Se connecter <span>→</span></button>
        </form>
        <div class="form-switch"><span>Pas encore de compte ?</span><button data-action="establishment-register">S’inscrire</button></div>
      </section>
    `);
    return;
  }
  render("establishment-login", `<section class="panel narrow-panel"><button class="back-link" data-action="establishment">← Retour</button><p class="eyebrow">CONNEXION AGENT</p><h1>Accéder à mon compte.</h1><p class="muted">Saisissez le nom et le code secret que le responsable de votre établissement vous a communiqués.</p><form data-form="staff-login" class="form-stack"><label>Mon nom<input name="name" required maxlength="100" autocomplete="username"></label><label>Mon code secret<input name="secret" type="password" required minlength="6" maxlength="6" autocomplete="current-password"></label><button class="button button-dark" type="submit">Se connecter <span>→</span></button></form></section>`);
}

function staffAccount(staff, establishment) {
  state.staff = staff;
  state.staffEstablishment = establishment;
  render("staff-account", `
    <section class="dashboard-header panel">
      <div><p class="eyebrow">ESPACE PERSONNEL DE L’AGENT</p><h1>Bonjour, ${escapeHtml(staff.name)}.</h1><p class="muted">${escapeHtml(establishment.name)}</p></div>
      <div class="header-actions"><button class="button button-quiet" data-action="staff-logout">Quitter</button></div>
    </section>
    <section class="panel establishment-main-actions staff-main-actions">
      <button class="button button-dark" data-action="staff-organize-day">Organiser la journée <span>→</span></button>
      <button class="button button-outline" data-action="staff-personal-qr">Mon code QR personnel <span>→</span></button>
    </section>
  `);
}

function staffOrganizeDay() {
  if (state.queue?.state === "active" || state.queue?.state === "paused") { loadDashboard(); return; }
  if (state.queue?.state === "prepared") {
    const day = state.queue.days?.find((item) => item.state === "prepared");
    render("staff-organize-day", `<section class="panel narrow-panel"><button class="back-link" data-action="staff-account">← Retour à mon compte</button><p class="eyebrow">JOURNÉE PRÉPARÉE</p><h1>Votre journée est prête.</h1><p class="muted">Date : ${escapeHtml(day?.date || "—")} · Limite : ${day?.limit ?? "Sans limite"}</p><p class="muted">La distribution des numéros ne commencera qu’après votre confirmation.</p><button class="button button-outline full-width" data-action="shared-screen-create">Partager l’écran</button><button class="button button-outline full-width" data-action="staff-regenerate-board">Connecter un board extérieur</button><button class="button button-dark full-width" data-action="staff-start-distribution">Commencer la distribution des numéros</button></section>`);
    return;
  }
  state.staffPreparedDay = false;
  render("staff-organize-day", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="staff-account">← Retour à mon compte</button>
      <p class="eyebrow">PRÉPARATION DE LA JOURNÉE</p><h1>Organiser la journée.</h1>
      <p class="muted">Choisissez la date et, si vous le souhaitez, le nombre maximum de numéros à distribuer. Laissez la limite vide pour ne fixer aucun plafond.</p>
      <form data-form="staff-organize-day" class="form-stack">
        <label>Date de la journée<input name="date" type="date" required value="${localISODate()}"></label>
        <label>Limite de numérotation <span class="optional">(facultatif)</span><input name="limit" type="number" min="1" max="100000" placeholder="Sans limite"></label>
        <button class="button button-dark" type="submit">Commencer la distribution des numéros <span>→</span></button>
      </form>
      <div class="form-stack staff-board-connect"><p class="eyebrow">APPAREIL D’AFFICHAGE</p><p class="muted">Vous pouvez aussi connecter un board extérieur. Un code de six caractères sera créé pour cette journée.</p><button class="button button-outline full-width" type="button" data-action="shared-screen-create">Partager l’écran</button><button class="button button-outline full-width" type="button" data-action="staff-prepare-board">Connecter un board extérieur</button></div>
    </section>
  `);
}

function sharedScreenAccessForm() {
  render("shared-screen-access", `<section class="panel narrow-panel"><button class="back-link" data-action="branch-queue">← Retour à NEXORA Q</button><p class="eyebrow">ÉCRAN PARTAGÉ</p><h1>Accéder à un écran.</h1><p class="muted">Saisissez exactement le nom de l’écran et le code à six caractères reçus.</p><form data-form="shared-screen-connect" class="form-stack"><label>Nom de l’écran<input name="name" required maxlength="60" placeholder="Guichet numéro 3"></label><label>Code de l’écran<input name="code" required minlength="6" maxlength="6" autocomplete="one-time-code" placeholder="ABC123"></label><button class="button button-dark" type="submit">Accéder à l’écran →</button></form></section>`);
}

async function createSharedScreen() {
  if (!state.queueId) return notify("Connectez-vous à votre espace professionnel.");
  if (!state.queue?.days?.some(day => ["prepared", "active", "paused"].includes(day.state))) {
    const form = document.querySelector('form[data-form="staff-organize-day"], form[data-form="create-day"]');
    if (!form) { notify("Préparez d’abord une journée."); return; }
    const values = Object.fromEntries(new FormData(form).entries());
    if (!values.date) { notify("Choisissez la date de la journée."); return; }
    state.queue = await api(`/api/queues/${state.queueId}/day`, { method: "POST", body: JSON.stringify({ date: values.date, startTime: values.startTime || "00:00", closingTime: values.closingTime || "23:59", limit: values.limit || null, prepared: form.dataset.form === "staff-organize-day" }) });
  }
  const name = prompt("Nom de cet écran (ex. Guichet numéro 3) :");
  if (!name || name.trim().length < 2) return;
  const result = await api(`/api/queues/${state.queueId}/shared-screens`, { method: "POST", body: JSON.stringify({ name: name.trim() }) });
  rememberIssuedDeviceCode("screen", result);
  renderPersistentCode("shared-screen-code", `<section class="panel narrow-panel"><button class="back-link" data-action="dashboard">← Retour au tableau de bord</button><p class="eyebrow">ÉCRAN PARTAGÉ CRÉÉ</p><h1>${escapeHtml(result.name)}</h1><p class="muted">Communiquez le nom et ce code à la personne qui utilisera cet écran.</p><div class="device-code">${escapeHtml(result.code)}</div><button class="button button-dark full-width" data-action="copy-shared-code" data-code="${escapeHtml(result.code)}">Copier le code</button></section>`);
}

async function connectSharedScreen(name, code) {
  const result = await api("/api/shared-screens/connect", { method: "POST", body: JSON.stringify({ name, code }) });
  state.sharedScreenToken = result.token;
  localStorage.setItem("nexora_shared_screen_token", result.token);
  if (state.sharedScreenTimer) clearInterval(state.sharedScreenTimer);
  state.sharedScreenEvents?.close();
  await refreshSharedScreen();
  startSharedScreenEvents();
  state.sharedScreenTimer = startSmartPolling(() => refreshSharedScreen().catch(() => {}), 15000);
}

function announceSharedTicket(ticket, screenName) {
  if (!ticket || !("speechSynthesis" in window)) return;
  const utterance = new SpeechSynthesisUtterance(`Numéro ${ticket.number}, Monsieur ${ticket.name}, ${screenName}.`);
  utterance.lang = "fr-FR"; utterance.rate = 0.92; utterance.pitch = 1;
  speechSynthesis.cancel(); speechSynthesis.speak(utterance);
}

function startSharedScreenEvents() {
  const token = state.sharedScreenToken || localStorage.getItem("nexora_shared_screen_token");
  if (!token || !window.EventSource) return;
  state.sharedScreenEvents?.close();
  state.sharedScreenEvents = openRealtime(`/api/shared-screens/${encodeURIComponent(token)}/events`, () => {
    if (!document.hidden && state.screen === "shared-screen") refreshSharedScreen().catch(() => {});
  });
}

async function refreshSharedScreen() {
  if (!state.wakeLock && navigator.wakeLock?.request) {
    try { state.wakeLock = await navigator.wakeLock.request("screen"); state.wakeLock.addEventListener("release", () => { state.wakeLock = null; }); } catch { /* Le navigateur peut refuser le verrouillage d’écran. */ }
  }
  const token = state.sharedScreenToken || localStorage.getItem("nexora_shared_screen_token");
  if (!token) return sharedScreenAccessForm();
  state.sharedScreenToken = token;
  const data = await api(`/api/shared-screens/${encodeURIComponent(token)}`);
  state.sharedScreen = data;
  const current = data.current;
  render("shared-screen", `<section class="panel narrow-panel shared-screen-panel"><p class="eyebrow">NEXORA Q · ÉCRAN PARTAGÉ</p><h1>${escapeHtml(data.screenName)}</h1><p class="muted">Journée commune · Synchronisation automatique</p><div class="header-actions"><button class="button button-quiet" data-action="shared-screen-exit">Retour / Déconnexion</button></div><div class="current-visitor"><span class="current-label">PROCHAIN VISITEUR DISPONIBLE</span><strong>${data.next ? String(data.next.number).padStart(3,"0") : "—"}</strong><h3>${data.next ? escapeHtml(data.next.name) : "Aucun visiteur en attente"}</h3></div><div class="current-visitor"><span class="current-label">EN CONSULTATION SUR CET ÉCRAN</span><strong>${current ? String(current.number).padStart(3,"0") : "—"}</strong><h3>${current ? escapeHtml(current.name) : "Aucun visiteur appelé"}</h3></div>${current ? `<div class="current-actions"><button class="button button-outline" data-action="shared-screen-announce">🔊 Annoncer</button><button class="button button-dark" data-action="shared-screen-action" data-ticket="${current.id}" data-kind="served">Suivant</button><button class="button button-quiet" data-action="shared-screen-action" data-ticket="${current.id}" data-kind="defer">Mettre à côté</button><button class="button button-quiet danger-text" data-action="shared-screen-action" data-ticket="${current.id}" data-kind="cancel">Supprimer</button></div>` : data.next ? `<button class="button button-dark full-width" data-action="shared-screen-action" data-ticket="${data.next.id}" data-kind="call">Appeler le prochain visiteur</button>` : ""}<details class="deferred-list"><summary>Mes visiteurs mis à côté (${data.deferred.length})</summary><div class="visitor-list">${data.deferred.map(t => `<article class="visitor-row"><span class="visitor-number">${String(t.number).padStart(3,"0")}</span><span class="visitor-name">${escapeHtml(t.name)}</span><button class="mini-button" data-action="shared-screen-action" data-ticket="${t.id}" data-kind="recall">Rappeler</button></article>`).join("") || '<p class="muted">Aucun visiteur mis à côté.</p>'}</div></details></section>`);
}

async function prepareStaffDay(connectBoard) {
  const form = document.querySelector('form[data-form="staff-organize-day"]');
  if (!form) return;
  const values = Object.fromEntries(new FormData(form).entries());
  if (!values.date) { notify("Choisissez la date de la journée."); return; }
  if (values.limit && (!Number.isInteger(Number(values.limit)) || Number(values.limit) < 1 || Number(values.limit) > 100000)) { notify("La limite doit être un nombre entier positif."); return; }
  const result = await api(`/api/queues/${state.queueId}/day`, { method: "POST", body: JSON.stringify({ date: values.date, startTime: "00:00", closingTime: "23:59", limit: values.limit || null, prepared: true }) });
  state.queue = result;
  state.staffPreparedDay = true;
  if (connectBoard) await showStaffBoardCode();
  else await startStaffDistribution();
}

async function showStaffBoardCode() {
  const name = prompt("Nom de cette borne (ex. Accueil principal, Guichet 2) :");
  if (!name || name.trim().length < 2) return;
  const result = await api(`/api/queues/${state.queueId}/device-boards`, { method: "POST", body: JSON.stringify({ name: name.trim() }) });
  state.staffDayCode = result.code;
  sessionStorage.setItem("nexora_staff_day_code", result.code);
  renderPersistentCode("staff-board-code", `<section class="panel narrow-panel"><button class="back-link" data-action="staff-organize-day">← Retour à la journée</button><p class="eyebrow">BORNE CRÉÉE</p><h1>${escapeHtml(result.name)}</h1><p class="muted">Communiquez le nom et le code secret à la personne qui connectera cette borne. Vous pouvez créer d’autres bornes pour la même file.</p><div class="device-code">${escapeHtml(result.code)}</div><p class="form-note">Journée du ${escapeHtml(result.date)} · Code individuel valable pour cette journée.</p><button class="button button-outline full-width" data-action="copy-staff-day-code">Copier le code</button><button class="button button-outline full-width" data-action="staff-regenerate-board">Ajouter une autre borne</button><button class="button button-dark full-width" data-action="staff-start-distribution">Commencer la distribution des numéros</button></section>`);
}

async function startStaffDistribution() {
  if (state.queue?.state === "prepared") {
    state.queue = await api(`/api/queues/${state.queueId}/start-day`, { method: "POST", body: JSON.stringify({}) });
  }
  await loadDashboard();
}

async function showStaffQr() {
  try {
    const { qr, qrText } = await api("/api/staff/personal-qr");
    state.staffQrText = qrText;
    render("staff-qr", `
      <section class="panel qr-panel">
        <button class="back-link" data-action="staff-account">← Retour à mon compte</button>
        <p class="eyebrow">QR CODE PERSONNEL UNIQUE</p><h1>${escapeHtml(state.staff?.name || "Agent")}</h1>
        <p class="muted">Ce QR code est personnel et propre à votre compte d’agent.</p>
        <img class="qr-image" id="staff-personal-qr-image" src="${qr}" alt="QR code personnel de l’agent">
        <div class="header-actions qr-actions"><button class="button button-dark" data-action="download-staff-qr">Télécharger</button><button class="button button-outline" data-action="print-qr">Imprimer</button><button class="button button-outline" data-action="share-staff-qr">Partager</button></div>
      </section>
    `);
  } catch (error) { notify(error.message); }
}

function establishmentDashboard(establishment) {
  clearInterval(state.refreshTimer);
  state.refreshTimer = null;
  state.establishment = establishment;
  state.establishmentId = establishment.id;
  render("establishment-dashboard", `
    <section class="dashboard-header panel">
      <div><p class="eyebrow">ESPACE ÉTABLISSEMENT</p><h1>${escapeHtml(establishment.name)}</h1></div>
      <div class="header-actions"><button class="button button-quiet" data-action="establishment-logout">Quitter</button><button class="button button-danger" data-action="delete-own-establishment">Supprimer mon compte</button></div>
    </section>
    <section class="panel establishment-main-actions">
      <button class="button button-dark" data-action="establishment-overview">Tableau de bord <span>→</span></button>
      <button class="button button-outline" data-action="add-agent">Ajouter un agent <span>→</span></button>
    </section>
  `);
}

function establishmentNextStep(title) {
  if (title === "Ajouter un agent") {
    render("add-agent", `
      <section class="panel narrow-panel">
        <button class="back-link" data-action="establishment-dashboard">← Retour à l’établissement</button>
        <p class="eyebrow">GESTION DES AGENTS</p><h1>Ajouter un agent.</h1>
        <p class="muted">NEXORA génère automatiquement un code secret individuel à six caractères pour chaque agent.</p>
        <form data-form="add-staff" class="form-stack">
          <label>Nom de l’agent<input name="name" required minlength="2" maxlength="100" autocomplete="off" placeholder="Nom complet de l’agent"></label>
          <button class="button button-dark" type="submit">Créer le compte agent <span>→</span></button>
        </form>
      </section>
    `);
    return;
  }
  render("establishment-next-step", `<section class="panel narrow-panel"><button class="back-link" data-action="establishment-dashboard">← Retour</button><p class="eyebrow">ESPACE ÉTABLISSEMENT</p><h1>${escapeHtml(title)}</h1><p class="muted">Cette fonctionnalité sera définie et développée à l’étape suivante.</p></section>`);
}

function establishmentOverview(establishment) {
  state.establishment = establishment;
  state.establishmentId = establishment.id;
  const stateLabel = (value) => ({ active: "En activité", paused: "En pause", closed: "Terminée", not_started: "Pas encore démarrée" }[value] || value || "Inconnu");
  const actionLabel = (value) => ({ visitor_registered: "Visiteur inscrit", visitor_called: "Visiteur appelé", visitor_served: "Visiteur reçu", visitor_cancelled: "Inscription annulée", visitor_deferred: "Visiteur reporté", visitor_recalled: "Visiteur rappelé", owner_paused_service: "Service mis en pause", owner_resumed_service: "Service repris", staff_access_suspended: "Accès de l’agent suspendu", staff_access_revoked: "Accès de l’agent supprimé" }[value] || String(value || "Activité" ).replaceAll("_", " "));
  render("establishment-overview", `
    <section class="panel">
      <div class="dashboard-header"><div><button class="back-link" data-action="establishment-dashboard">← Espace établissement</button><p class="eyebrow">SUPERVISION GÉNÉRALE</p><h1>Tableau de bord</h1><p class="muted">${escapeHtml(establishment.name)} · Identifiant : <strong>${escapeHtml(establishment.id)}</strong></p></div><button class="button button-outline" data-action="establishment-overview-refresh">Actualiser</button></div>
      <div class="stats-grid"><div class="stat"><strong>${establishment.staff.length}</strong><span>Agents enregistrés</span></div><div class="stat"><strong>${establishment.totals.total}</strong><span>Visiteurs inscrits</span></div><div class="stat"><strong>${establishment.totals.waiting}</strong><span>En attente</span></div><div class="stat"><strong>${establishment.totals.served}</strong><span>Déjà reçus</span></div></div>
      <h2>Agents et activité de la journée</h2>
      ${establishment.staff.length ? establishment.staff.map((agent) => {
        const service = agent.service;
        const paused = service?.state === "paused";
        const activity = service?.events || [];
        return `<article class="panel staff-supervision-card"><div class="dashboard-header"><div><h3>${escapeHtml(agent.name)}</h3><p class="muted">${agent.revoked ? "Accès supprimé" : agent.active ? "Accès actif" : "Accès suspendu"} · ${escapeHtml(service?.name || "Aucune activité")}</p></div><span class="status-pill">${escapeHtml(stateLabel(service?.state))}</span></div>
          ${service ? `<div class="stats-grid"><div class="stat"><strong>${service.total}</strong><span>Inscrits</span></div><div class="stat"><strong>${service.waiting}</strong><span>En attente</span></div><div class="stat"><strong>${service.served}</strong><span>Reçus</span></div><div class="stat"><strong>${service.cancelled}</strong><span>Annulés</span></div></div>
          <h4>Visiteurs et suivi</h4>${service.tickets.length ? `<div class="visitor-list">${service.tickets.map(ticket => `<div class="visitor-row"><strong>${String(ticket.number).padStart(3,"0")}</strong><span class="visitor-name">${escapeHtml(ticket.name)}<small>${escapeHtml(ticket.status)}</small></span></div>`).join("")}</div>` : `<p class="muted">Aucun visiteur enregistré pour cette journée.</p>`}
          <h4>Journal d’activité</h4>${activity.length ? `<ul class="agent-activity-list">${activity.slice().reverse().map(event => `<li><strong>${escapeHtml(actionLabel(event.action))}</strong><small>${new Date(event.at).toLocaleString("fr-FR")}</small></li>`).join("")}</ul>` : `<p class="muted">Aucune action enregistrée pour le moment.</p>`}` : `<p class="muted">L’agent n’a pas encore de service associé.</p>`}
          <div class="agent-controls">${service ? `<button class="button button-outline" data-action="staff-pause" data-queue="${service.id}" data-resume="${paused}">${paused ? "Reprendre l’agent" : "Mettre en pause"}</button>` : ""}<button class="button button-outline" data-action="staff-toggle" data-staff="${agent.id}" data-active="${!agent.active}">${agent.active ? "Suspendre l’accès" : "Réactiver l’accès"}</button><button class="button button-quiet" data-action="staff-revoke" data-staff="${agent.id}">Supprimer l’agent</button></div>
        </article>`;
      }).join("") : `<p class="muted">Aucun agent ajouté pour le moment.</p>`}
    </section>
  `);
}

async function refreshEstablishment() {
  if (!state.establishmentId) return establishmentLoginForm();
  const result = await api(`/api/establishments/${encodeURIComponent(state.establishmentId)}`);
  establishmentDashboard(result.establishment);
}

async function ownerServiceDetails(queueId) {
  const result = await api(`/api/establishments/${encodeURIComponent(state.establishmentId)}/services/${encodeURIComponent(queueId)}`);
  const queue = result.service;
  const day = queue.days.find((item) => item.state === "active" || item.state === "paused") || queue.days[0];
  render("owner-service-details", `
    <section class="panel"><button class="back-link" data-action="establishment-dashboard">← Tableau de bord établissement</button>
      <p class="eyebrow">SUPERVISION DU SERVICE</p><h1>${escapeHtml(queue.name)}</h1><p class="muted">${escapeHtml(queue.location || "")}</p>
      <div class="stats-grid"><div class="stat"><strong>${queue.total}</strong><span>Inscrits</span></div><div class="stat"><strong>${queue.waiting}</strong><span>En attente</span></div><div class="stat"><strong>${queue.served}</strong><span>Reçus</span></div><div class="stat"><strong>${queue.cancelled}</strong><span>Annulés</span></div></div>
      <p class="notice notice-warm">Vue de supervision en lecture seule. Les actions opérationnelles restent dans l’espace du professionnel.</p>
      ${day ? `<h2>Journée du ${escapeHtml(day.date)}</h2><div class="visitor-list">${day.tickets.map((ticket) => `<div class="visitor-row"><strong>${String(ticket.number).padStart(3,"0")}</strong><span class="visitor-name">${escapeHtml(ticket.name)}<small>${escapeHtml(ticket.status)}</small></span></div>`).join("") || '<p class="muted">Aucun visiteur inscrit.</p>'}</div>` : '<p class="muted">Aucune journée n’a encore été créée pour ce service.</p>'}
    </section>
  `);
}

function loginForm() {
  render("login", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="home">← Accueil</button>
      <p class="eyebrow">ESPACE PROFESSIONNEL</p><h1>Content de vous revoir.</h1>
      <form data-form="login" class="form-stack">
        <label>Identifiant du service<input name="queueId" required value="${escapeHtml(state.queueId || "")}"></label>
        <label>Code secret<input name="password" type="password" required autocomplete="current-password"></label>
        <button class="button button-dark" type="submit">Se connecter <span>→</span></button>
      </form>
    </section>
  `);
}

function kioskForm() {
  render("kiosk", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="home">← Accueil</button>
      <p class="eyebrow">BORNE D’INSCRIPTION</p><h1>Choisissez votre service.</h1>
      <p class="muted">Saisissez le nom de la borne et son code secret à six caractères fournis par le professionnel.</p>
      ${state.deviceToken ? '<button class="saved-ticket" data-action="resume-kiosk"><span>Cette borne a déjà été connectée</span><strong>Reprendre la session de la borne →</strong></button>' : ""}
      <form data-form="kiosk" class="form-stack">
        <label>Nom de la borne<input name="name" required maxlength="60" placeholder="Accueil principal"></label><label>Code secret<input name="code" required minlength="6" maxlength="6" autocomplete="one-time-code" placeholder="6 caractères"></label>
        <button class="button button-dark" type="submit">Connecter cette borne <span>→</span></button>
      </form>
    </section>
  `);
}

function kioskScreen(session, ticket = null) {
  state.screen = "kiosk-active";
  app.innerHTML = `
    <section class="kiosk-screen">
      <p class="eyebrow">BORNE D’INSCRIPTION</p>
      <h1>${escapeHtml(session.boardName || session.queueName)}</h1><p class="muted">${escapeHtml(session.queueName)} · File commune</p><div class="header-actions"><button class="button button-quiet" data-action="kiosk-exit">Retour / Déconnexion</button></div>
      ${session.closed || session.capacityReached
        ? '<div class="notice notice-warm kiosk-closed-message">Inscriptions atteintes</div>'
        : session.state === "paused"
          ? '<div class="notice notice-warm">Le service est en pause. La borne reste connectée; les inscriptions reprendront à la réouverture.</div>'
          : session.state === "prepared"
            ? '<div class="notice notice-warm">La journée est préparée. Les inscriptions commenceront lorsque l’agent ouvrira la distribution.</div>'
          : !(session.registrationOpen ?? (session.state === "active" && !session.closed && !session.capacityReached))
            ? '<div class="notice notice-warm">Les inscriptions ne sont pas ouvertes pour le moment.</div>'
        : ticket
        ? `<div class="kiosk-receipt"><span>VOTRE NUMÉRO</span><strong>${escapeHtml(ticket.number)}</strong><small>${escapeHtml(ticket.name)}</small></div><p class="muted">Votre numéro a été transmis au service.</p><button class="button button-dark full-width" data-action="kiosk-next">Prendre un autre numéro</button>`
        : `<p class="muted">Le prochain numéro disponible est</p><div class="kiosk-next-number" id="kiosk-next-number">${escapeHtml(session.nextNumber || "001")}</div><form data-form="kiosk-visitor" class="form-stack"><label>Votre nom<input name="lastName" required minlength="2" maxlength="80" autocomplete="family-name" placeholder="Votre nom"></label><label>Votre post-nom<input name="postName" required minlength="2" maxlength="80" placeholder="Votre post-nom"></label><div class="kiosk-form-actions"><button class="button button-outline" type="button" data-action="speak-name"><svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v12M8 6v5a4 4 0 0 0 8 0V6M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8"/></svg>Dire mon nom</button><button class="button button-dark" type="submit">Prendre mon numéro <span>→</span></button></div></form><p class="form-note">Votre nom et votre numéro seront transmis au professionnel.</p>`}
    </section>
  `;
}

function releaseWakeLock() {
  if (state.wakeLock) {
    state.wakeLock.release().catch(() => {});
    state.wakeLock = null;
  }
}

async function requestWakeLock() {
  if (!("wakeLock" in navigator) || document.hidden || state.wakeLock) return;
  try {
    const lock = await navigator.wakeLock.request("screen");
    state.wakeLock = lock;
    lock.addEventListener("release", () => {
      if (state.wakeLock === lock) state.wakeLock = null;
      if (!document.hidden && ["dashboard", "shared-screen", "kiosk", "kiosk-active"].includes(state.screen)) {
        setTimeout(() => requestWakeLock(), 250);
      }
    }, { once: true });
  } catch {
    // Certains navigateurs refusent Wake Lock sans geste utilisateur ; la session applicative reste conservée.
  }
}

async function refreshKiosk(ticket = null) {
  try {
    const session = await api(`/api/device-sessions/${encodeURIComponent(state.deviceToken)}`);
    state.kioskSession = session;
    state.deviceQueueId = session.queueId;
    if (state.screen === "kiosk" || state.screen === "kiosk-active") {
      const visitorForm = document.querySelector('form[data-form="kiosk-visitor"]');
      const nextNumber = document.querySelector("#kiosk-next-number");
      if (!ticket && visitorForm && nextNumber && session.state === "active" && session.registrationOpen) {
        nextNumber.textContent = session.nextNumber;
      } else {
        kioskScreen(session, ticket);
      }
    }
    if (!ticket && !state.wakeLock) await requestWakeLock();
  } catch (error) {
    if (error.status === 410) {
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
      localStorage.removeItem("nexora_device_token");
      state.deviceToken = null;
      kioskForm();
    } else if (isTransientError(error) && document.querySelector('form[data-form="kiosk-visitor"]')) {
      // Coupure pendant qu'un visiteur remplit le formulaire : on garde le formulaire, le bandeau réseau informe.
      return;
    } else {
      state.screen = "kiosk-active";
      app.innerHTML = `<section class="kiosk-screen"><p class="eyebrow">RECONNEXION DE LA BORNE</p><h1>La connexion est interrompue.</h1><p class="muted">Votre session est conservée sur cet appareil. La borne réessaiera automatiquement.</p><div class="kiosk-next-number">…</div></section>`;
    }
    if (!error.network) notify(error.message);
  }
}

async function connectKiosk(code, name) {
  const result = await api("/api/device-sessions", {
    method: "POST",
    body: JSON.stringify({ code, name }),
  });
  state.deviceToken = result.token;
  localStorage.setItem("nexora_device_token", result.token);
  await refreshKiosk();
  startKioskPolling();
}

function startKioskPolling() {
  clearInterval(state.refreshTimer);
  const token = state.deviceToken || localStorage.getItem("nexora_device_token");
  if (token) {
    useRealtime(`kiosk:${token}`, ["kiosk", "kiosk-active"], `/api/device-sessions/${encodeURIComponent(token)}/events`, (kind) => {
      if ((kind === "update" || kind === "ready") && (state.screen === "kiosk" || state.screen === "kiosk-active")) refreshKiosk().catch(() => {});
    });
  }
  state.refreshTimer = startSmartPolling(() => refreshKiosk(), 5000, { realtime: currentRealtime });
}

async function openVisitor(queueId, source = "qr") {
  if (source === "qr" && localStorage.getItem("nexora_ticket_id")) { showTrackedTicket(); notify("Vous avez déjà un numéro actif. Supprimez-le avant de rejoindre une autre file."); return; }
  state.source = source;
  state.queueId = queueId;
  state.identity ||= JSON.parse(localStorage.getItem("nexora_identity") || "null");
  if (!state.identity) {
    state.returnTo = "join";
    identityForm();
    return;
  }
  render("visitor", `<section class="panel narrow-panel"><p class="eyebrow">VOTRE INSCRIPTION</p><h1>Vérification du service…</h1></section>`);
  try {
    const queue = await api(`/api/queues/${encodeURIComponent(queueId)}/public`);
    const canJoin = queue.registrationOpen;
    const stateMessage = queue.state === "not_started"
      ? "Les inscriptions ne sont pas encore ouvertes. Revenez lorsque le service aura commencé."
      : queue.state === "closed"
        ? "Les inscriptions de cette journée sont clôturées."
        : queue.state === "paused"
          ? `Le service est en pause${queue.pauseUntil ? ` jusqu’à ${new Date(queue.pauseUntil).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : ""}.`
            : !queue.registrationOpen && queue.state === "active"
              ? queue.limit !== null && queue.total >= queue.limit
                ? "La capacité maximale d’inscriptions est atteinte."
                : "L’heure limite d’inscription de cette journée est dépassée."
          : queue.limit !== null && queue.total >= queue.limit
            ? "La capacité maximale d’inscriptions est atteinte."
            : "";
    if (canJoin && source === "qr") {
      await joinQueue();
      return;
    }
    render("visitor", `
      <section class="panel narrow-panel">
        <button class="back-link" data-action="${source === "kiosk" ? "kiosk" : "scanner"}">← Retour</button>
        <p class="eyebrow">SERVICE IDENTIFIÉ</p><h1>${escapeHtml(queue.name)}</h1>
        ${queue.location ? `<p class="muted">${escapeHtml(queue.location)}</p>` : ""}
        ${canJoin ? `
          <div class="queue-open"><span class="status-dot"></span> Inscriptions ouvertes <small>${queue.total} ${queue.total === 1 ? "personne inscrite" : "personnes inscrites"}</small></div>
          <div class="identity-preview"><span class="avatar">${escapeHtml(fullName(state.identity).slice(0, 1).toUpperCase())}</span><span>Inscription au nom de<strong>${escapeHtml(fullName(state.identity))}</strong></span></div>
          <button class="button button-dark full-width" data-action="join-queue">Prendre mon numéro <span>→</span></button>
        ` : `<div class="notice notice-warm">${escapeHtml(stateMessage)}</div>`}
      </section>
    `);
  } catch (error) {
    render("visitor", `<section class="panel narrow-panel"><button class="back-link" data-action="home">← Accueil</button><div class="notice notice-warm">${escapeHtml(error.message)}</div><button class="button button-outline full-width" data-action="${source === "kiosk" ? "kiosk" : "scanner"}">Réessayer</button></section>`);
  }
}

async function joinQueue() {
  const name = fullName(state.identity);
  try {
    const ticket = await api(`/api/queues/${encodeURIComponent(state.queueId)}/visitors`, {
      method: "POST",
      body: JSON.stringify({ name, source: state.source, visitorId: state.visitorId }),
    });
    state.ticketId = ticket.id;
    rememberTicket(ticket.id);
    showTicket(ticket.id);
  } catch (error) {
    notify(error.message);
    if (error.status === 409) {
      render("visitor", `<section class="panel narrow-panel"><p class="eyebrow">INSCRIPTION NON EFFECTUÉE</p><h1>Un numéro est déjà actif.</h1><p class="muted">${escapeHtml(error.message)}</p><button class="button button-outline full-width" data-action="track">Ouvrir le suivi</button><button class="back-link" data-action="branch-queue">Retour à NEXORA Q</button></section>`);
      return;
    }
    openVisitor(state.queueId, state.source);
  }
}

async function showTicket(ticketId) {
  state.ticketId = ticketId;
  rememberTicket(ticketId);
  state.lastTicketNotice = null;
  state.lastServiceState = null;
  render("ticket", `<section class="panel narrow-panel"><p class="eyebrow">VOTRE TICKET</p><h1>Chargement de votre suivi…</h1></section>`);
  if ((await refreshTicket()) !== false) {
    useRealtime(`ticket:${ticketId}`, ["ticket"], `/api/tickets/${encodeURIComponent(ticketId)}/events`, (kind) => {
      if ((kind === "update" || kind === "ready") && state.screen === "ticket") refreshTicket().catch(() => {});
    });
    state.refreshTimer = startSmartPolling(refreshTicket, 5000, { immediate: false, realtime: currentRealtime });
  }
}

async function refreshTicket() {
  if (state.screen !== "ticket" || !state.ticketId) return;
  try {
    const ticket = await api(`/api/tickets/${encodeURIComponent(state.ticketId)}`);
    if (ticket.successorId) {
      const previousTicketId = state.ticketId;
      state.ticketId = ticket.successorId;
      rememberTicket(ticket.successorId, previousTicketId);
      return refreshTicket();
    }
    const statusClass = ["waiting", "called"].includes(ticket.status) ? "ticket-waiting" : "ticket-finished";
    const extraMessage = ticket.state === "paused" && ["waiting", "called"].includes(ticket.status)
      ? `<div class="notice notice-warm">Le service est temporairement en pause${ticket.pauseUntil ? `, reprise estimée à ${new Date(ticket.pauseUntil).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : ""}.</div>`
      : "";
    const changedStatus = ticket.status !== state.lastTicketNotice;
    if (changedStatus) {
      if (ticket.status === "called" || ticket.status === "deferred" || ticket.status === "cancelled") {
        if ("vibrate" in navigator) navigator.vibrate(ticket.status === "called" ? [200, 100, 200] : 150);
      }
      state.lastTicketNotice = ticket.status;
    }
    const statusLabel = ticket.status === "called" ? "Votre numéro est appelé — présentez-vous au service."
      : ticket.status === "deferred" ? "Votre passage a été mis de côté. Le professionnel pourra vous rappeler."
        : ticket.status === "transferred" ? "Votre passage est reporté à la prochaine journée."
          : ticket.message;
    if (changedStatus && ticket.status !== "waiting") showLocalNotification(ticket.queueName, statusLabel, `ticket-${ticket.id}`);
    if (ticket.state === "paused" && state.lastServiceState !== "paused") showLocalNotification(ticket.queueName, "Le service est en pause.", `service-${ticket.id}`);
    state.lastServiceState = ticket.state;
    app.innerHTML = `
      <section class="ticket-page">
        <button class="back-link" data-action="home">← Accueil</button>
        <p class="eyebrow">SUIVI DE VOTRE PASSAGE</p><h1>${escapeHtml(ticket.queueName)}</h1>
        <div class="ticket-number-card ${statusClass}"><span>VOTRE NUMÉRO</span><strong>${escapeHtml(ticket.number)}</strong><small>${escapeHtml(ticket.name)}</small><small>${escapeHtml(statusLabel)}</small></div>
        <div class="position-card"><span>Numéro actuellement appelé</span><strong>${ticket.currentNumber ? String(ticket.currentNumber).padStart(3, "0") : "—"}</strong><small>${ticket.total} visiteurs inscrits aujourd’hui · ${ticket.status === "waiting" || ticket.status === "called" ? `${ticket.ahead} personne(s) avant vous` : "Votre inscription est enregistrée"}</small></div>
        ${extraMessage}
        ${"Notification" in window && Notification.permission === "default" ? '<button class="button button-outline full-width notification-button" data-action="enable-notifications">Activer les notifications</button>' : ""}
        <button class="button button-outline full-width" data-action="copy-ticket">Copier mon lien de suivi</button>
        <p class="form-note">Gardez cette page ouverte ou enregistrez le lien pour retrouver votre suivi.</p>
      </section>
    `;
    return true;
  } catch (error) {
    if (error.status === 404) {
      app.innerHTML = `<section class="panel narrow-panel"><p class="eyebrow">SUIVI INDISPONIBLE</p><h1>Nous n’avons pas trouvé ce ticket.</h1><p class="muted">${escapeHtml(error.message)}</p><button class="button button-outline full-width" data-action="track">Retour au suivi</button></section>`;
      return false;
    }
    // Coupure passagère : le dernier état du ticket reste affiché, le bandeau réseau informe, la reprise est automatique.
    if (!app.querySelector(".position-card")) app.innerHTML = `<section class="panel narrow-panel"><p class="eyebrow">RECONNEXION</p><h1>Le suivi est momentanément interrompu.</h1><p class="muted">Votre ticket est conservé. NEXORA réessaiera automatiquement.</p></section>`;
    return null;
  }
}

async function showTrackedTicket() {
  render("track", `<section class="panel narrow-panel"><button class="back-link" data-action="branch-queue">← Accueil NEXORA Q</button>
    <p class="eyebrow">SUIVI DE VOTRE PASSAGE</p><h1>Votre numéro</h1>
    <div id="tracked-tickets" class="tracked-tickets"><p class="muted">Chargement de votre suivi…</p></div>
    <button class="button button-outline full-width" data-action="visitor-settings">Paramètres de mon identité</button></section>`);
  await refreshTrackedTickets();
  if (state.screen === "track") {
    const id = localStorage.getItem("nexora_ticket_id");
    if (id) useRealtime(`track:${id}`, ["track"], `/api/tickets/${encodeURIComponent(id)}/events`, (kind) => {
      if ((kind === "update" || kind === "ready") && state.screen === "track") refreshTrackedTickets().catch(() => {});
    });
    state.refreshTimer = startSmartPolling(refreshTrackedTickets, 4000, { immediate: false, realtime: currentRealtime });
  }
}
async function refreshTrackedTickets() {
  if (state.screen !== "track") return;
  const id = localStorage.getItem("nexora_ticket_id"); const container = document.querySelector("#tracked-tickets");
  if (!id) { if (container) container.innerHTML = '<div class="notice notice-warm">Vous ne suivez aucun numéro actuellement.</div><button class="button button-dark full-width" data-action="scan">Scanner le QR code d’un agent</button>'; return; }
  try {
    let ticket = await api(`/api/tickets/${encodeURIComponent(id)}`);
    if (ticket.successorId) { rememberTicket(ticket.successorId); ticket = await api(`/api/tickets/${encodeURIComponent(ticket.successorId)}`); }
    const statusLabel = ticket.status === "called" ? "Votre numéro est appelé — présentez-vous au service." : ticket.status === "deferred" ? "Votre passage est en attente de rappel." : ticket.message;
    if (container && state.screen === "track") container.innerHTML = `<article class="tracked-ticket"><span class="tracked-ticket-number">${escapeHtml(ticket.number)}</span><span class="tracked-ticket-info"><strong>${escapeHtml(ticket.queueName)}</strong><small>${escapeHtml(ticket.name)} · ${escapeHtml(statusLabel)}</small><small>Numéro en cours : ${ticket.currentNumber ? String(ticket.currentNumber).padStart(3, "0") : "—"}</small><small>Personnes devant vous : ${ticket.ahead} · Numéros distribués aujourd’hui : ${ticket.total}</small></span></article>${["waiting","called","deferred"].includes(ticket.status) ? '<button class="button button-danger full-width" data-action="withdraw-ticket">Supprimer mon numéro et libérer ma place</button>' : '<button class="button button-outline full-width" data-action="clear-ticket">Terminer ce suivi</button>'}`;
  } catch (error) {
    // Le numéro n'est oublié que si le serveur confirme qu'il n'existe plus (404). Une coupure réseau ne doit JAMAIS le supprimer.
    if (isTransientError(error)) return;
    clearTrackedTicket(id);
    if (container) container.innerHTML = `<div class="notice notice-warm">${escapeHtml(error.message)}<p>Vous pouvez scanner un nouveau QR code.</p></div>`;
  }
}

function formatTime(value) {
  return new Date(value).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function statsMarkup(queue) {
  return `
    <div class="stats-grid stats-grid-compact">
      <div class="stat"><strong>${queue.total}</strong><span>Numéros pris</span></div>
      <div class="stat"><strong>${queue.cancelled}</strong><span>Supprimés</span></div>
      <div class="stat"><strong>${queue.deferred}</strong><span>Mis de côté</span></div>
    </div>
  `;
}

function voiceSettingsMarkup(queue) {
  const language = queue.voiceLanguage || "fr-FR";
  return `
    <div class="voice-settings">
      <label for="announcement-language">Langue des annonces vocales</label>
      <select id="announcement-language" data-setting="voiceLanguage">
        <option value="fr-FR" ${language === "fr-FR" ? "selected" : ""}>Français</option>
        <option value="ln-CD" ${language === "ln-CD" ? "selected" : ""}>Lingala</option>
        <option value="sw-CD" ${language === "sw-CD" ? "selected" : ""}>Swahili</option>
      </select>
      <small>La voix dépend de celles disponibles dans le navigateur ou l’appareil.</small>
    </div>
  `;
}

function announceTicket(ticket) {
  if (!("speechSynthesis" in window)) {
    notify("La synthèse vocale n’est pas disponible sur cet appareil. Vous pouvez appeler le visiteur à voix haute.");
    return;
  }
  const languages = {
    "fr-FR": {
      locale: "fr-FR",
      phrase: `Numéro ${String(ticket.number).padStart(3, "0")}, ${ticket.name}, veuillez vous présenter au service ${state.queue?.name || ""}.`,
    },
    "ln-CD": {
      locale: "ln-CD",
      phrase: `Nimero ${String(ticket.number).padStart(3, "0")}, ${ticket.name}, boya epai ya service ${state.queue?.name || ""}.`,
    },
    "sw-CD": {
      locale: "sw-CD",
      phrase: `Nambari ${String(ticket.number).padStart(3, "0")}, ${ticket.name}, tafadhali fika kwenye huduma ya ${state.queue?.name || ""}.`,
    },
  };
  const language = languages[state.queue?.voiceLanguage] || languages["fr-FR"];
  const voices = speechSynthesis.getVoices();
  const matchingVoices = voices.filter((voice) => voice.lang.toLowerCase().startsWith(language.locale.slice(0, 2).toLowerCase()));
  const preferredVoice = matchingVoices.find((voice) => /female|woman|femme|zira|samantha|amelie|audrey|julie/i.test(voice.name));
  const utterance = new SpeechSynthesisUtterance(language.phrase);
  utterance.lang = language.locale;
  utterance.rate = 0.94;
  utterance.pitch = 1.02;
  if (preferredVoice || matchingVoices[0]) utterance.voice = preferredVoice || matchingVoices[0];
  if (!matchingVoices.length) notify(`Aucune voix ${language.locale.slice(0, 2)} n’a été détectée. La voix par défaut sera utilisée.`);
  utterance.onerror = () => notify("L’annonce vocale n’a pas pu être diffusée. Vous pouvez appeler le visiteur à voix haute.");
  speechSynthesis.cancel();
  speechSynthesis.speak(utterance);
}

function ticketActions(ticket, queueId, isCurrent) {
  const number = String(ticket.number).padStart(3, "0");
  if (ticket.status === "deferred") {
    return `<article class="visitor-row"><span class="visitor-number">${number}</span><span class="visitor-name">${escapeHtml(ticket.name)}<small>Mis de côté</small></span><button class="mini-button" data-action="ticket-action" data-ticket="${escapeHtml(ticket.id)}" data-kind="recall">Rappeler</button></article>`;
  }
  if (ticket.status !== "waiting") return "";
  return `<article class="visitor-row ${isCurrent ? "visitor-current" : ""}"><span class="visitor-number">${number}</span><span class="visitor-name">${escapeHtml(ticket.name)}${ticket.calledAt ? `<small>Appelé à ${formatTime(ticket.calledAt)}</small>` : ""}</span><div class="row-actions"><button title="Appeler" aria-label="Appeler ${escapeHtml(ticket.name)}" class="mini-button" data-action="ticket-action" data-ticket="${escapeHtml(ticket.id)}" data-kind="call">Appeler</button><button title="Rappeler plus tard" aria-label="Rappeler plus tard" class="mini-button mini-muted" data-action="ticket-action" data-ticket="${escapeHtml(ticket.id)}" data-kind="defer">↪</button><button title="Annuler l’inscription" aria-label="Annuler l’inscription" class="mini-button mini-danger" data-action="ticket-action" data-ticket="${escapeHtml(ticket.id)}" data-kind="cancel">×</button></div></article>`;
}

function ownerDashboard(queue) {
  state.queue = queue;
  state.queueId = queue.id;
  localStorage.setItem("nexora_queue_id", queue.id);
  const active = queue.state === "active" || queue.state === "paused";
  const day = active ? queue.days.find((item) => item.state === queue.state) : null;
  const current = day?.tickets.find((ticket) => ticket.id === day.currentTicketId)
    || day?.tickets.find((ticket) => ticket.status === "waiting");
  const waiting = day?.tickets.filter((ticket) => ticket.status === "waiting") || [];
  const deferred = day?.tickets.filter((ticket) => ticket.status === "deferred") || [];
  render("dashboard", `
    <section class="dashboard-header">
      <div><p class="eyebrow">ESPACE PROFESSIONNEL</p><h1>${escapeHtml(queue.name)}</h1><p class="muted">${escapeHtml(queue.location || "Votre espace de service")} · Code <strong>${escapeHtml(queue.id)}</strong></p></div>
      <div class="header-actions"><button class="button button-outline" data-action="show-qr">Mon QR code</button><button class="button button-outline" data-action="personal-settings">Paramètres</button><button class="button button-quiet" data-action="logout">Quitter</button></div>
    </section>
    ${voiceSettingsMarkup(queue)}
    ${active ? `
      <div class="day-toolbar"><div><span class="live-pill"><i></i>${queue.state === "paused" ? "En pause" : "Journée active"}</span><span class="toolbar-detail">${escapeHtml(day.date)} · ${escapeHtml(day.startTime)}–${escapeHtml(day.closingTime)}${day.limit ? ` · Limite ${day.limit}` : ""}</span></div>
        <div class="header-actions">
          ${queue.state === "paused" ? '<button class="button button-outline" data-action="resume-day">Reprendre</button>' : '<button class="button button-outline" data-action="pause-day">Mettre en pause</button>'}
          <button class="button button-outline" data-action="shared-screen-create">Partager l’écran</button><button class="button button-outline" data-action="connect-device">Connecter un appareil</button>
          <button class="button button-danger" data-action="close-day">Clôturer</button>
        </div>
      </div>
      ${queue.pendingTransfers ? `<div class="notice notice-warm">${queue.pendingTransfers} visiteur(s) reporté(s) seront placés en tête de la prochaine journée, sans compter comme nouvelles inscriptions.</div>` : ""}
      <section class="panel device-management-panel"><div class="section-heading"><div><p class="eyebrow">APPAREILS DE LA JOURNÉE</p><h2>Bornes et écrans connectés</h2></div><span class="count-pill">${(day.deviceBoards || []).length + (day.sharedScreens || []).length}</span></div><p class="muted">Les appareils déjà connectés restent associés à cette journée même lorsque vous quittez le tableau de bord. Vous pouvez ajouter plusieurs bornes et plusieurs écrans.</p>${savedDeviceCodesMarkup()}<div class="device-list">${(day.deviceBoards || []).map(board => `<div class="visitor-row"><span class="visitor-name">Borne · ${escapeHtml(board.name)}</span><small>Code de cette journée</small></div>`).join("")}${(day.sharedScreens || []).map(screen => `<div class="visitor-row"><span class="visitor-name">Écran · ${escapeHtml(screen.name)}</span><small>Code de cette journée</small></div>`).join("")}${!(day.deviceBoards || []).length && !(day.sharedScreens || []).length ? '<p class="muted">Aucun appareil connecté pour le moment.</p>' : ""}</div><div class="header-actions"><button class="button button-outline" data-action="connect-device">Ajouter une borne extérieure</button><button class="button button-outline" data-action="shared-screen-create">Ajouter un écran partagé</button></div></section>
      <div class="dashboard-grid">
        <section class="panel current-panel">
          <div class="section-heading"><div><p class="eyebrow">EN COURS</p><h2>Prochain visiteur</h2></div><span class="live-pill"><i></i>Synchronisé</span></div>
          ${current ? `
            <div class="current-visitor"><span class="current-label">NUMÉRO</span><strong>${String(current.number).padStart(3, "0")}</strong><h3>${escapeHtml(current.name)}</h3><span class="current-meta">${current.calledAt ? `Dernier appel à ${formatTime(current.calledAt)}` : "En attente d’appel"}</span></div>
            <div class="current-actions">
              <button class="button button-outline" data-action="ticket-action" data-ticket="${escapeHtml(current.id)}" data-kind="call" aria-label="Annoncer le nom du visiteur"><svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v12M8 6v5a4 4 0 0 0 8 0V6M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8"/></svg>Micro · Appeler le nom</button>
              <button class="button button-dark" data-action="ticket-action" data-ticket="${escapeHtml(current.id)}" data-kind="served">Suivant <span>→</span></button>
              <button class="button button-quiet" data-action="ticket-action" data-ticket="${escapeHtml(current.id)}" data-kind="defer">Mettre de côté</button>
              <button class="button button-quiet danger-text" data-action="ticket-action" data-ticket="${escapeHtml(current.id)}" data-kind="cancel">Supprimer</button>
            </div>
          ` : '<div class="empty-state"><span>✓</span><strong>Aucune numérotation encore prise</strong><p>Le premier visiteur apparaîtra ici dès son inscription.</p></div>'}
          ${statsMarkup(queue)}
        </section>
        <aside class="panel side-panel"><div class="section-heading"><div><p class="eyebrow">SUIVI</p><h2>File du jour</h2></div><span class="count-pill">${waiting.length}</span></div>
          <p class="muted">Seul le visiteur à traiter est affiché dans le panneau principal.</p>
          ${deferred.length ? `<details class="deferred-list"><summary><h3>Visiteurs mis de côté <span>${deferred.length}</span></h3></summary><div class="visitor-list">${deferred.map((ticket) => ticketActions(ticket, queue.id, false)).join("")}</div></details>` : '<p class="muted empty-list">Aucun visiteur mis de côté.</p>'}
        </aside>
      </div>
    ` : `
      <div class="dashboard-grid dashboard-grid-start">
        <section class="panel">
          <div class="empty-state"><span>◷</span><strong>Aucune journée n’est actuellement activée.</strong><p>Préparez et démarrez une journée pour recevoir les visiteurs.</p></div>
          <p class="eyebrow">${queue.days.length ? "PROCHAINE JOURNÉE" : "VOTRE PREMIÈRE JOURNÉE"}</p>
          <h2>Préparez le service.</h2><p class="muted">Une fois démarrée, cette journée partagera la même file entre les inscriptions QR et les appareils d’accueil.</p>
          <form data-form="create-day" class="form-stack day-form">
            <div class="two-fields"><label>Date<input name="date" type="date" required value="${localISODate()}"></label><label>Début<input name="startTime" type="time" required value="08:00"></label></div>
            <div class="two-fields"><label>Fin des inscriptions<input name="closingTime" type="time" required value="17:00"></label><label>Nombre maximum <span class="optional">(facultatif)</span><input name="limit" type="number" min="1" placeholder="Sans limite"></label></div>
            <button class="button button-dark" type="submit">Commencer la journée <span>→</span></button><button class="button button-outline" type="button" data-action="shared-screen-create">Partager l’écran</button>
          </form>
        </section>
        <aside class="panel side-panel"><p class="eyebrow">À PORTÉE DE MAIN</p><h2>Votre QR code permanent.</h2><p class="muted">Affichez-le dans votre espace pour que les visiteurs rejoignent la file active.</p><button class="button button-outline full-width" data-action="show-qr">Afficher mon QR code</button></aside>
      </div>
    `}

  `);
  if (active) startDashboardSync(); else stopDashboardSync();
}

// La synchronisation du tableau de bord vit en dehors du rendu : un nouveau rendu ne relance plus d'actualisation immédiate
// (c'était une boucle d'environ 100 requêtes par seconde). Le flux SSE déclenche l'actualisation ; le polling n'est qu'un filet.
function startDashboardSync() {
  const queueId = state.queueId;
  if (!queueId) return;
  if (state.dashboardSync?.queueId === queueId) return;
  stopDashboardSync();
  const controller = useRealtime(`dashboard:${queueId}`, ["dashboard"], `/api/queues/${encodeURIComponent(queueId)}/events`, (kind) => {
    if (kind === "update" || kind === "ready") refreshDashboard().catch(() => {});
  });
  state.dashboardSync = { queueId, controller, timer: startSmartPolling(refreshDashboard, 5000, { immediate: false, realtime: currentRealtime }) };
}

function stopDashboardSync() {
  if (!state.dashboardSync) return;
  clearInterval(state.dashboardSync.timer);
  state.dashboardSync = null;
}


function personalSettings() {
  const queue = state.queue;
  if (!queue) return loadDashboard();
  const archives = (queue.days || []).filter((day) => day.state === "closed");
  render("personal-settings", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="dashboard">← Retour à mon espace</button>
      <p class="eyebrow">COMPTE PERSONNEL</p><h1>Paramètres.</h1>
      <p class="muted">Gérez votre espace et consultez les archives de vos journées. Les archives sont en lecture seule : elles ne peuvent pas être modifiées.</p>
      <div class="section-heading"><div><p class="eyebrow">HISTORIQUE</p><h2>Journées archivées</h2></div><span class="count-pill">${archives.length}</span></div>
      <div class="archive-list">${archives.length ? archives.map((archived) => `
        <details class="archive-day"><summary><span>${escapeHtml(archived.date)}</span><small>${archived.tickets.length} visiteurs · ${archived.tickets.filter((t) => t.status === "served").length} reçus</small><b>+</b></summary>
          <div class="archive-actions"><button class="button button-outline" data-action="print-archive" data-date="${escapeHtml(archived.date)}">Télécharger / Imprimer en PDF</button></div>
          <div class="archive-tickets">${archived.tickets.map((ticket) => `<span><strong>${String(ticket.number).padStart(3, "0")}</strong> ${escapeHtml(ticket.name)} <small>${escapeHtml(ticket.status)}${ticket.originDate ? ` · reporté du ${escapeHtml(ticket.originDate)}` : ""}</small></span>`).join("") || '<p class="muted">Aucun visiteur inscrit.</p>'}</div>
          <div class="archive-events"><h3>Historique des actions</h3>${(archived.events || []).map((item) => `<span>${escapeHtml(formatTime(item.at))} · ${escapeHtml(item.action.replaceAll("_", " "))}${item.number ? ` · ${escapeHtml(String(item.number).padStart(3, "0"))}` : ""}</span>`).join("") || '<small>Aucune action enregistrée.</small>'}</div>
        </details>`).join("") : '<p class="muted">Aucune journée archivée pour le moment.</p>'}</div>
      <p class="form-note">Consultation et téléchargement uniquement. Les données historiques restent intactes.</p>
    </section>
  `);
}

function showDeviceCode(result) {
  rememberIssuedDeviceCode("kiosk", result);
  renderPersistentCode("device-code", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="dashboard">← Espace professionnel</button>
      <p class="eyebrow">CONNEXION DE LA BORNE</p><h1>Code de cette journée.</h1>
      <p class="muted">Saisissez ce code sur l’appareil d’accueil. Il ne fonctionne que pendant la journée active. Vous pouvez générer un nouveau code à tout moment.</p>
      <div class="device-code">${escapeHtml(result.code)}</div>
      <p class="form-note">Journée du ${escapeHtml(result.date)} · La borne sera déconnectée à la clôture.</p>
      <button class="button button-dark full-width" data-action="copy-device-code" data-code="${escapeHtml(result.code)}">Copier le code</button>
      <button class="button button-outline full-width" data-action="connect-device">Générer un nouveau code</button>
    </section>
  `);
}

function showCloseChoices() {
  const tickets = state.queue?.days.find((day) => day.state === state.queue.state)?.tickets || [];
  const pending = tickets.filter((ticket) => ticket.status === "waiting");
  const deferred = tickets.filter((ticket) => ticket.status === "deferred");
  render("close-day", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="dashboard">← Retour à la journée</button>
      <p class="eyebrow">CLÔTURE DE LA JOURNÉE</p><h1>Que faire des visiteurs restants&nbsp;?</h1>
      <p class="muted">La journée sera archivée et la borne déconnectée. ${pending.length} visiteur(s) attendent encore. ${deferred.length} visiteur(s) mis de côté seront automatiquement supprimés.</p>
      ${pending.length ? `<div class="close-options">
        <button class="close-option" data-action="confirm-close" data-kind="cancel"><strong>Non, supprimer les visiteurs restants</strong><small>Ils seront marqués comme supprimés dans les archives.</small></button>
        <button class="close-option" data-action="confirm-close" data-kind="transfer"><strong>Oui, transférer à demain</strong><small>Ils garderont leur ordre et recevront les premiers numéros disponibles demain.</small></button>
      </div>` : `<button class="button button-danger full-width" data-action="confirm-close" data-kind="cancel">Clôturer et archiver la journée</button>`}
    </section>
  `);
}

async function refreshDashboard() {
  if (state.screen !== "dashboard" || !state.queueId) return;
  try {
    const queue = await api(`/api/queues/${encodeURIComponent(state.queueId)}`);
    // Aucune mise à jour du DOM si rien n'a changé : le tableau de bord ne clignote plus et la saisie n'est jamais perdue.
    const signature = JSON.stringify(queue);
    if (signature === state.dashboardSignature && state.screen === "dashboard") return;
    state.dashboardSignature = signature;
    ownerDashboard(queue);
  } catch (error) {
    // Coupure réseau ou erreur serveur passagère : on conserve l'affichage et la synchronisation, la reprise est automatique.
    if (isTransientError(error)) return;
    stopDashboardSync();
    closeRealtime();
    if (error.status === 401) loginForm();
    else notify(error.message);
  }
}

async function showQr() {
  try {
    const { qr } = await api(`/api/queues/${encodeURIComponent(state.queueId)}/qr`);
    render("qr", `
      <section class="panel qr-panel">
        <button class="back-link" data-action="dashboard">← Espace professionnel</button>
        <p class="eyebrow">QR CODE PERMANENT</p><h1>${escapeHtml(state.queue?.name || "Mon service")}</h1>
        <p class="muted">Ce code reste identique chaque jour. Les inscriptions ne sont possibles que lorsque votre journée est active.</p>
        <img class="qr-image" src="${qr}" alt="QR code permanent du service">
        <code class="queue-code">${escapeHtml(state.queueId)}</code>
        <div class="header-actions qr-actions"><button class="button button-dark" data-action="print-qr">Imprimer</button><button class="button button-outline" data-action="copy-link">Copier le lien</button></div>
      </section>
    `);
  } catch (error) {
    notify(error.message);
  }
}

async function loadDashboard() {
  if (!state.queueId) return loginForm();
  try {
    const queue = await api(`/api/queues/${encodeURIComponent(state.queueId)}`);
    state.dashboardSignature = JSON.stringify(queue);
    state.reconnectAttempts = 0;
    ownerDashboard(queue);
  } catch (error) {
    // Une coupure Internet ne doit jamais déconnecter l'agent : seul un refus d'authentification renvoie vers la connexion.
    if (isTransientError(error)) return showReconnecting(() => loadDashboard());
    loginForm();
  }
}

async function startCamera() {
  const video = document.querySelector("#camera");
  if (!navigator.mediaDevices?.getUserMedia) {
    notify("La caméra n’est pas accessible dans ce navigateur. Saisissez le code ou le lien du QR code.");
    return;
  }
  try {
    document.querySelector("#camera-hint").classList.remove("hidden");
    document.querySelector("#camera-hint").textContent = "Démarrage de la caméra…";
    if (window.QrScanner) {
      window.QrScanner.WORKER_PATH = "/vendor/qr-scanner-worker.min.js";
      state.qrScanner = new window.QrScanner(video, async (result) => {
        const value = typeof result === "string" ? result : result?.data;
        if (!value || state.screen !== "scanner" || state.qrHandling) return;
        state.qrHandling = true;
        stopCamera();
        document.querySelector("#camera-hint")?.classList.add("hidden");
        try { await openVisitor(resolveQueueCode(value), "qr"); }
        catch (error) { state.qrHandling = false; notify(error.message); if (state.screen === "scanner") startCamera().catch(() => {}); }
      }, { preferredCamera: "environment", maxScansPerSecond: 8, returnDetailedScanResult: true });
      await state.qrScanner.start();
      document.querySelector("#camera-hint").classList.add("hidden");
      return;
    }
    if (!("BarcodeDetector" in window)) {
      throw new Error("Le lecteur QR n’est pas chargé. Rechargez la page ou saisissez le code du service.");
    }
    const formats = await BarcodeDetector.getSupportedFormats?.();
    if (formats && !formats.includes("qr_code")) throw new Error("Le lecteur QR n’est pas pris en charge par ce navigateur. Saisissez le code du service.");
    const detector = new BarcodeDetector({ formats: ["qr_code"] });
    try {
      state.cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    } catch {
      state.cameraStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }
    video.srcObject = state.cameraStream;
    await video.play();
    document.querySelector("#camera-hint").classList.add("hidden");
    const scan = async () => {
      if (!state.cameraStream || state.screen !== "scanner") return;
      try {
        const codes = await detector.detect(video);
        if (codes[0]?.rawValue && !state.qrHandling) {
          const value = codes[0].rawValue;
          state.qrHandling = true;
          stopCamera();
          try { await openVisitor(resolveQueueCode(value), "qr"); }
          catch (error) { state.qrHandling = false; notify(error.message); if (state.screen === "scanner") startCamera().catch(() => {}); }
          return;
        }
      } catch {}
      setTimeout(scan, 250);
    };
    scan();
  } catch (error) {
    stopCamera();
    const hint = document.querySelector("#camera-hint");
    if (hint) { hint.classList.remove("hidden"); hint.textContent = error.message; }
    notify(error.message || "Impossible d’accéder à la caméra. Vérifiez les autorisations et utilisez HTTPS.");
  }
}

function resolveQueueCode(rawValue) {
  const value = String(rawValue || "").trim();
  if (!value) throw new Error("Saisissez le code ou le lien du service.");
  try {
    const scannedUrl = new URL(value);
    if (scannedUrl.searchParams.has("queue")) {
      const queueId = scannedUrl.searchParams.get("queue");
      if (!queueId) throw new Error("Lien QR code incomplet.");
      return queueId;
    }
    if (scannedUrl.protocol === "http:" || scannedUrl.protocol === "https:") throw new Error("Ce lien ne contient pas de QR code NEXORA Q.");
  } catch (error) {
    if (error.message !== "Invalid URL") throw error;
  }
  return value;
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (["kiosk", "kiosk-active", "shared-screen"].includes(state.screen) && !state.wakeLock) {
    requestWakeLock().catch(() => {});
  }
});

document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  if (["shared-screen-code", "staff-board-code", "device-code", "device-board-code"].includes(state.screen)
      && !["copy-shared-code", "copy-staff-day-code"].includes(action)) {
    sessionStorage.removeItem("nexora_pending_code_screen");
    sessionStorage.removeItem("nexora_staff_day_code");
    state.staffDayCode = null;
  }
  try {
    if (action === "lock-now") { persistSpaceLock(); showSpaceLock(JSON.parse(sessionStorage.getItem("nexora_space_lock") || "null")); }
    else if (action === "shared-screen-lock") { persistSpaceLock(); showSpaceLock(JSON.parse(sessionStorage.getItem("nexora_space_lock") || "null")); }
    else if (action === "shared-screen-exit") { const token = state.sharedScreenToken || localStorage.getItem("nexora_shared_screen_token"); if (token) await api(`/api/shared-screens/${encodeURIComponent(token)}/logout`, { method: "POST" }); localStorage.removeItem("nexora_shared_screen_token"); state.sharedScreenToken = null; state.sharedScreen = null; state.sharedScreenEvents?.close(); if (state.sharedScreenTimer) clearInterval(state.sharedScreenTimer); state.sharedScreenTimer = null; sharedScreenAccessForm(); }
    else if (action === "kiosk-exit") { const token = state.deviceToken || localStorage.getItem("nexora_device_token"); if (token) await api(`/api/device-sessions/${encodeURIComponent(token)}/logout`, { method: "POST" }); localStorage.removeItem("nexora_device_token"); state.deviceToken = null; state.kioskSession = null; clearInterval(state.refreshTimer); state.refreshTimer = null; kioskForm(); }
    else if (action === "home") { if (buildLockSnapshot()) { persistSpaceLock(); showSpaceLock(JSON.parse(sessionStorage.getItem("nexora_space_lock") || "null")); } else home(); }
    else if (action === "global-settings") globalSettings();
    else if (action === "about" || action === "privacy") showSimpleInfo(action);
    else if (action === "establishment-archives") await establishmentArchives();
    else if (action === "switch-account") { await closeServerSession(); home(); notify("Session fermée. Vous pouvez choisir un autre espace."); }
    else if (action === "delete-own-establishment") { if (state.establishmentId && confirm("Supprimer définitivement votre compte propriétaire et ses services ? Cette action est irréversible.")) { await api(`/api/establishments/${encodeURIComponent(state.establishmentId)}`, { method: "DELETE" }); clearAccountView(); home(); notify("Votre compte a été supprimé."); } }
    else if (action === "delete-own-account") { if (confirm("Supprimer définitivement votre compte personnel et ses services ? Cette action est irréversible.")) { await api("/api/account", { method: "DELETE" }); clearAccountView(); home(); notify("Votre compte personnel a été supprimé."); } }
    else if (action === "branch-queue") queueBranchHome();
    else if (action === "simple-user") queueBranchHome("simple");
    else if (action === "structure-connect") { if (localStorage.getItem("nexora_welcome_guide_seen") !== "1") welcomeGuide(false); else queueBranchHome("structure"); }
    else if (action === "welcome-guide-settings") welcomeGuide(true);
    else if (action === "welcome-guide-skip" || action === "welcome-guide-continue") leaveWelcomeGuide();
    else if (action === "home-mode-back") queueBranchHome("choice");
    else if (action === "shared-screen-access") sharedScreenAccessForm();
    else if (action === "shared-screen-create") await createSharedScreen();
    else if (action === "copy-shared-code" || action === "copy-generated-agent-code" || action === "copy-device-code" || action === "copy-persisted-device-code") { await navigator.clipboard.writeText(button.dataset.code); notify("Code copié."); }
    else if (action === "shared-screen-announce") announceSharedTicket(state.sharedScreen?.current, state.sharedScreen?.screenName || "");
    else if (action === "shared-screen-action") {
      const token = state.sharedScreenToken || localStorage.getItem("nexora_shared_screen_token");
      const kind = button.dataset.kind;
      await api(`/api/shared-screens/${encodeURIComponent(token)}/tickets/${button.dataset.ticket}/action`, { method: "POST", body: JSON.stringify({ action: kind }) });
      if (kind === "call" || kind === "recall") {
        const ticket = kind === "call" ? state.sharedScreen?.next : state.sharedScreen?.deferred?.find(t => t.id === button.dataset.ticket);
        if (ticket) announceSharedTicket(ticket, state.sharedScreen?.screenName || "");
      }
      await refreshSharedScreen();
    }
    else if (action === "toggle-menu") {
      const menu = document.querySelector("#site-menu");
      menu.classList.toggle("hidden");
      button.setAttribute("aria-expanded", String(!menu.classList.contains("hidden")));
    } else if (action === "scan") {
      if (state.identity) scanner();
      else {
        state.returnTo = "scanner";
        identityForm();
      }
    } else if (action === "identity") {
      state.returnTo = "scanner";
      identityForm();
    }
    else if (action === "establishment") accountForm("establishment");
    else if (action === "establishment-register") establishmentRegisterForm();
    else if (action === "establishment-login" || action === "owner-login") establishmentLoginForm("owner");
    else if (action === "staff-login") establishmentLoginForm("staff");
    else if (action === "staff-account") staffAccount(state.staff, state.staffEstablishment);
    else if (action === "staff-organize-day") staffOrganizeDay();
    else if (action === "staff-prepare-board") await prepareStaffDay(true);
    else if (action === "staff-regenerate-board") await showStaffBoardCode();
    else if (action === "staff-start-distribution") await startStaffDistribution();
    else if (action === "copy-staff-day-code") { const code = state.staffDayCode || sessionStorage.getItem("nexora_staff_day_code") || ""; if (!code) throw new Error("Le code n’est plus disponible. Générez-en un nouveau."); await navigator.clipboard.writeText(code); notify("Code de la journée copié."); }
    else if (action === "staff-personal-qr") showStaffQr();
    else if (action === "download-staff-qr") { const link = document.createElement("a"); link.href = document.querySelector("#staff-personal-qr-image").src; link.download = `NEXORA-QR-${(state.staff?.name || "agent").replace(/[^a-z0-9_-]/gi, "-")}.png`; link.click(); }
    else if (action === "share-staff-qr") { const image = document.querySelector("#staff-personal-qr-image"); const blob = await (await fetch(image.src)).blob(); const file = new File([blob], "NEXORA-QR-agent.png", { type: "image/png" }); if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) await navigator.share({ title: "Mon QR code NEXORA", files: [file] }); else { await navigator.clipboard.writeText(state.staffQrText || ""); notify("Le code QR a été copié sous forme de texte."); } }
    else if (action === "staff-logout") { await closeServerSession(); establishmentLoginForm("staff"); }
    else if (action === "create-account") accountForm();
    else if (action === "login") loginForm();
    else if (action === "track") showTrackedTicket();
    else if (action === "visitor-settings") visitorSettings();
    else if (action === "clear-ticket") { clearTrackedTicket(); showTrackedTicket(); }
    else if (action === "withdraw-ticket") { const id = localStorage.getItem("nexora_ticket_id"); if (id) { await api(`/api/tickets/${encodeURIComponent(id)}/withdraw`, { method: "POST", body: JSON.stringify({ visitorId: state.visitorId }) }); clearTrackedTicket(id); notify("Votre numéro a été supprimé. Vous pouvez maintenant scanner un autre QR code."); } showTrackedTicket(); }
    else if (action === "kiosk") kioskForm();
    else if (action === "resume-kiosk") {
      await refreshKiosk();
      if (state.screen === "kiosk-active") startKioskPolling();
    } else if (action === "kiosk-next") {
      await refreshKiosk();
      if (state.screen === "kiosk-active") startKioskPolling();
    }
    else if (action === "speak-name") {
      const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!Recognition) {
        notify("La saisie vocale n’est pas disponible sur cet appareil.");
      } else {
        const recognition = new Recognition();
        recognition.lang = "fr-FR";
        recognition.interimResults = false;
        recognition.onresult = (result) => {
          const input = document.querySelector('form[data-form="kiosk-visitor"] input[name="lastName"]');
          if (input) input.value = result.results[0][0].transcript;
        };
        recognition.onerror = () => notify("La reconnaissance vocale n’a pas abouti. Vous pouvez saisir votre nom.");
        recognition.start();
      }
    } else if (action === "connect-device") {
      const name = prompt("Nom de cette borne (ex. Accueil principal, Guichet 2) :");
      if (name && name.trim().length >= 2) {
        const result = await api(`/api/queues/${state.queueId}/device-boards`, { method: "POST", body: JSON.stringify({ name: name.trim() }) });
        state.staffDayCode = result.code;
        sessionStorage.setItem("nexora_staff_day_code", result.code);
        renderPersistentCode("device-board-code", `<section class="panel narrow-panel"><button class="back-link" data-action="dashboard">← Retour au tableau de bord</button><p class="eyebrow">BORNE CRÉÉE</p><h1>${escapeHtml(result.name)}</h1><p class="muted">Communiquez le nom et le code secret à la personne qui connectera cette borne. Vous pouvez en créer plusieurs pour cette même journée.</p><div class="device-code">${escapeHtml(result.code)}</div><p class="form-note">Journée du ${escapeHtml(result.date)} · Code individuel à six caractères.</p><button class="button button-outline full-width" data-action="copy-staff-day-code">Copier le code</button><button class="button button-outline full-width" data-action="connect-device">Ajouter une autre borne</button><button class="button button-dark full-width" data-action="dashboard">Terminer</button></section>`);
      }
    } else if (action === "confirm-close") {
      const kind = button.dataset.kind;
      await api(`/api/queues/${state.queueId}/close`, {
        method: "POST",
        body: JSON.stringify({ remainingAction: kind }),
      });
      await loadDashboard();
    } else if (action === "print-archive") {
      const day = state.queue?.days.find((item) => item.date === button.dataset.date);
      if (day) printArchive(day, state.queue.name);
    }
    else if (action === "start-camera") startCamera();
    else if (action === "join-queue") joinQueue();
    else if (action === "dashboard") loadDashboard();
    else if (action === "establishment-dashboard") refreshEstablishment();
    else if (action === "establishment-overview") establishmentOverview(await api(`/api/establishments/${encodeURIComponent(state.establishmentId)}` ).then(result => result.establishment));
    else if (action === "establishment-overview-refresh") establishmentOverview(await api(`/api/establishments/${encodeURIComponent(state.establishmentId)}`).then(result => result.establishment));
    else if (action === "add-agent") establishmentNextStep("Ajouter un agent");
    else if (action === "owner-service-details") {
      await ownerServiceDetails(button.dataset.queue);
    } else if (action === "owner-toggle-service-pause") {
      const route = `/api/establishments/${state.establishmentId}/services/${button.dataset.queue}/pause`;
      if (button.dataset.resume === "true") await api(route, { method: "POST", body: JSON.stringify({ resume: true }) });
      else {
        const minutes = Number(prompt("Durée estimée de la pause en minutes (1 à 480) :"));
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 480) return;
        await api(route, { method: "POST", body: JSON.stringify({ minutes }) });
      }
      await refreshEstablishment();
    } else if (action === "staff-pause") {
      const route = `/api/establishments/${state.establishmentId}/services/${button.dataset.queue}/pause`;
      if (button.dataset.resume === "true") await api(route, { method: "POST", body: JSON.stringify({ resume: true }) });
      else {
        const minutes = Number(prompt("Durée de la pause en minutes (1 à 480) :"));
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 480) return;
        await api(route, { method: "POST", body: JSON.stringify({ minutes }) });
      }
      const result = await api(`/api/establishments/${encodeURIComponent(state.establishmentId)}`);
      establishmentOverview(result.establishment);
    } else if (action === "staff-toggle") {
      await api(`/api/establishments/${state.establishmentId}/staff/${button.dataset.staff}`, { method: "PATCH", body: JSON.stringify({ active: button.dataset.active === "true" }) });
      const result = await api(`/api/establishments/${encodeURIComponent(state.establishmentId)}`);
      establishmentOverview(result.establishment);
    } else if (action === "staff-revoke") {
      if (!confirm("Retirer définitivement l’accès de ce collaborateur ? Ses archives et les actions déjà enregistrées seront conservées.")) return;
      await api(`/api/establishments/${state.establishmentId}/staff/${button.dataset.staff}`, { method: "DELETE" });
      const result = await api(`/api/establishments/${encodeURIComponent(state.establishmentId)}`);
      establishmentOverview(result.establishment);
    } else if (action === "owner-open-service") {
      state.queueId = button.dataset.queue;
      localStorage.setItem("nexora_queue_id", state.queueId);
      await loadDashboard();
    } else if (action === "establishment-logout") {
      await closeServerSession();
      establishmentLoginForm("owner");
    } else if (action === "show-qr") showQr();
    else if (action === "personal-settings") personalSettings();
    else if (action === "print-archive-owner") {
      const entry = (state.establishmentArchives || []).find(item => item.serviceName === button.dataset.queueName && item.day.date === button.dataset.archiveDate);
      if (entry) printArchive(entry.day, entry.serviceName);
    }
    else if (action === "dashboard") loadDashboard();
    else if (action === "retry-connection") { clearTimeout(state.reconnectTimer); state.reconnectRetry?.(); }
    else if (action === "logout") {
      await closeServerSession();
      loginForm();
    } else if (action === "open-saved-ticket") showTicket(localStorage.getItem("nexora_ticket_id"));
    else if (action === "open-tracked-ticket") showTicket(button.dataset.ticket);
    else if (action === "enable-notifications") {
      const permission = await Notification.requestPermission();
      if (permission === "granted") registerServiceWorker();
      notify(permission === "granted" ? "Les notifications de suivi sont activées." : "Les notifications ne sont pas autorisées.");
      await refreshTicket();
    } else if (action === "enable-tracked-notifications") {
      const permission = await Notification.requestPermission();
      if (permission === "granted") registerServiceWorker();
      notify(permission === "granted" ? "Les notifications de suivi sont activées." : "Les notifications ne sont pas autorisées.");
      await refreshTrackedTickets();
    }
    else if (action === "copy-ticket") {
      await navigator.clipboard.writeText(`${location.origin}/?ticket=${encodeURIComponent(state.ticketId)}`);
      notify("Lien de suivi copié.");
    }
    else if (action === "print-qr") window.print();
    else if (action === "copy-link") {
      await navigator.clipboard.writeText(`${location.origin}/?queue=${encodeURIComponent(state.queueId)}`);
      notify("Lien du QR code copié.");
    } else if (action === "pause-day") {
      const minutes = Number(prompt("Durée estimée de la pause en minutes (1 à 480) :"));
      if (Number.isFinite(minutes) && minutes > 0) {
        await api(`/api/queues/${state.queueId}/pause`, { method: "POST", body: JSON.stringify({ minutes }) });
        await loadDashboard();
      }
    } else if (action === "resume-day") {
      await api(`/api/queues/${state.queueId}/pause`, { method: "POST", body: JSON.stringify({ resume: true }) });
      await loadDashboard();
    } else if (action === "close-day") {
      showCloseChoices();
    } else if (action === "ticket-action") {
      const { ticket, kind } = button.dataset;
      await api(`/api/queues/${state.queueId}/tickets/${ticket}/action`, {
        method: "POST",
        body: JSON.stringify({ action: kind }),
      });
      if (kind === "call") {
        const item = state.queue?.days.flatMap((day) => day.tickets).find((candidate) => candidate.id === ticket);
        if (item) announceTicket(item);
      }
      await loadDashboard();
    }
  } catch (error) {
    notify(error.message);
  }
});

function printArchive(day, serviceName) {
  const popup = window.open("", "_blank");
  if (!popup) {
    notify("Autorisez les fenêtres contextuelles pour imprimer l’archive.");
    return;
  }
  const rows = day.tickets.map((ticket) => `<tr><td>${String(ticket.number).padStart(3, "0")}</td><td>${escapeHtml(ticket.name)}</td><td>${escapeHtml(ticket.status)}</td><td>${escapeHtml(ticket.source === "carryover" ? `Reporté du ${ticket.originDate || ""}` : ticket.source)}</td></tr>`).join("");
  popup.document.write(`<!doctype html><html lang="fr"><meta charset="utf-8"><title>Rapport ${escapeHtml(day.date)}</title><style>body{font:14px Arial,sans-serif;margin:36px;color:#17211f}h1{font-size:24px}p{color:#59645e}table{width:100%;border-collapse:collapse;margin:22px 0}th,td{text-align:left;padding:9px;border-bottom:1px solid #ddd}th{background:#f2f5f2}.stats{display:flex;gap:25px}@media print{body{margin:12mm}}</style><h1>${escapeHtml(serviceName)} — rapport quotidien</h1><p>${escapeHtml(day.date)} · Clôturé le ${escapeHtml(day.closedAt || "")}</p><div class="stats"><span>Nouvelles inscriptions : ${day.tickets.filter((ticket) => ticket.source !== "carryover").length}</span><span>Reportés entrants : ${day.tickets.filter((ticket) => ticket.source === "carryover").length}</span><span>Reçus : ${day.tickets.filter((ticket) => ticket.status === "served").length}</span><span>Annulés : ${day.tickets.filter((ticket) => ticket.status === "cancelled").length}</span><span>Reportés sortants : ${day.tickets.filter((ticket) => ticket.status === "transferred").length}</span></div><table><thead><tr><th>Numéro</th><th>Nom</th><th>Statut</th><th>Origine</th></tr></thead><tbody>${rows}</tbody></table><h2>Historique des actions</h2><ul>${(day.events || []).map((item) => `<li>${escapeHtml(formatTime(item.at))} — ${escapeHtml(item.action.replaceAll("_", " "))}</li>`).join("")}</ul><script>window.print()</script></html>`);
  popup.document.close();
}

document.addEventListener("change", async (event) => {
  const setting = event.target.closest("[data-setting='voiceLanguage']");
  if (!setting || !state.queueId) return;
  try {
    const result = await api(`/api/queues/${encodeURIComponent(state.queueId)}/settings`, {
      method: "PATCH",
      body: JSON.stringify({ voiceLanguage: setting.value }),
    });
    ownerDashboard(result);
    notify("La langue des annonces a été enregistrée.");
  } catch (error) {
    setting.value = state.queue?.voiceLanguage || "fr-FR";
    notify(error.message);
  }
});

document.addEventListener("submit", async (event) => {
  const form = event.target.closest("form[data-form]");
  if (!form) return;
  event.preventDefault();
  const values = Object.fromEntries(new FormData(form));
  try {
    if (form.dataset.form === "resume-lock") { await resumeLockedSpace(values); }
    else if (form.dataset.form === "shared-screen-connect") {
      await connectSharedScreen(String(values.name).trim(), String(values.code).trim().toUpperCase());
    } else if (form.dataset.form === "identity") {
      state.identity = { lastName: String(values.lastName).trim(), postName: String(values.postName || "").trim() };
      localStorage.setItem("nexora_identity", JSON.stringify(state.identity));
      if (state.returnTo === "join") await openVisitor(state.queueId, state.source);
      else if (state.screen === "visitor-settings") showTrackedTicket();
      else scanner();
    } else if (form.dataset.form === "join-code") {
      await openVisitor(resolveQueueCode(values.queueId), "qr");
    } else if (form.dataset.form === "kiosk") {
      await connectKiosk(String(values.code).trim(), String(values.name || "").trim());
    } else if (form.dataset.form === "kiosk-visitor") {
      const result = await api(`/api/queues/${encodeURIComponent(state.deviceQueueId)}/visitors`, {
        method: "POST",
        headers: { authorization: `Bearer ${state.deviceToken}` },
        body: JSON.stringify({ name: `${String(values.lastName).trim()} ${String(values.postName).trim()}`, source: "kiosk" }),
      });
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
      const session = await api(`/api/device-sessions/${encodeURIComponent(state.deviceToken)}`);
      kioskScreen(session, result);
      if ("vibrate" in navigator) navigator.vibrate(100);
    } else if (form.dataset.form === "create-establishment") {
      if (!accountCreationAllowed("establishment")) { showAccountCreationBlocked("establishment"); return; }
      await closeServerSession();
      const result = await api("/api/establishments", { method: "POST", body: JSON.stringify(values) });
      state.establishmentId = result.establishment.id;
      state.establishment = result.establishment;
      setAccountDeviceType("establishment");
      localStorage.setItem("nexora_establishment_id", state.establishmentId);
      establishmentDashboard(result.establishment);
      notify("Inscription réussie.");
    } else if (form.dataset.form === "establishment-login") {
      await closeServerSession();
      const result = await api("/api/establishment-sessions", { method: "POST", body: JSON.stringify(values) });
      state.establishmentId = result.establishment.id;
      state.establishment = result.establishment;
      setAccountDeviceType("establishment");
      localStorage.setItem("nexora_establishment_id", state.establishmentId);
      establishmentDashboard(result.establishment);
    } else if (form.dataset.form === "staff-login") {
      await closeServerSession();
      const result = await api("/api/establishment-staff-sessions", { method: "POST", body: JSON.stringify(values) });
      state.queueId = result.queue.id;
      state.queue = result.queue;
      state.staff = result.staff;
      state.staffEstablishment = result.establishment;
      setAccountDeviceType("establishment");
      localStorage.setItem("nexora_queue_id", result.queue.id);
      staffAccount(result.staff, result.establishment);
    } else if (form.dataset.form === "add-staff") {
      const result = await api(`/api/establishments/${state.establishmentId}/staff`, { method: "POST", body: JSON.stringify(values) });
      render("agent-created", `<section class="panel narrow-panel"><p class="eyebrow">COMPTE AGENT CRÉÉ</p><h1>${escapeHtml(result.staff.name)}</h1><p class="muted">Voici son code secret définitif. Communiquez-le à l’agent : il ne sera affiché qu’à cette étape.</p><div class="device-code">${escapeHtml(result.generatedSecret)}</div><button class="button button-dark full-width" data-action="copy-generated-agent-code" data-code="${escapeHtml(result.generatedSecret)}">Copier le code secret</button><p class="form-note">Identifiant établissement : ${escapeHtml(state.establishmentId)}</p><button class="button button-outline full-width" data-action="establishment-dashboard">Terminer</button></section>`);
    } else if (form.dataset.form === "create-account") {
      if (!accountCreationAllowed("personal")) { showAccountCreationBlocked("personal"); return; }
      await closeServerSession();
      const result = await api("/api/professionals", { method: "POST", body: JSON.stringify(values) });
      state.queueId = result.queue.id;
      state.queue = result.queue;
      setAccountDeviceType("personal");
      localStorage.setItem("nexora_queue_id", result.queue.id);
      ownerDashboard(result.queue);
    } else if (form.dataset.form === "login") {
      await closeServerSession();
      const result = await api("/api/sessions", { method: "POST", body: JSON.stringify(values) });
      state.queueId = result.queue.id;
      state.queue = result.queue;
      setAccountDeviceType("personal");
      localStorage.setItem("nexora_queue_id", result.queue.id);
      ownerDashboard(result.queue);
    } else if (form.dataset.form === "staff-organize-day") {
      await prepareStaffDay(false);
    } else if (form.dataset.form === "create-day") {
      await api(`/api/queues/${state.queueId}/day`, { method: "POST", body: JSON.stringify(values) });
      await loadDashboard();
    } else if (form.dataset.form === "track") {
      const ticketId = String(values.ticketId).trim();
      rememberTicket(ticketId);
      await showTicket(ticketId);
    }
  } catch (error) {
    notify(error.message);
  }
});

// Accès discret à l'administration : maintenir le bouton menu 10 secondes.
// Toute interruption avant le terme annule le compteur et impose de recommencer.
(() => {
  let holdTimer = null;
  let adminEntryOpened = false;
  const menuButtonFrom = (target) => target instanceof Element
    ? target.closest(".menu-button")
    : null;
  const suppressMenuButtonAction = (event) => {
    if (!menuButtonFrom(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const cancelHold = () => {
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = null;
  };
  document.addEventListener("pointerdown", (event) => {
    if (!menuButtonFrom(event.target)) return;
    if (!event.isPrimary || event.button !== 0) return;
    cancelHold();
    adminEntryOpened = false;
    holdTimer = setTimeout(() => {
      adminEntryOpened = true;
      location.assign("/admin");
    }, 10_000);
  }, true);
  document.addEventListener("pointerup", cancelHold);
  document.addEventListener("pointercancel", cancelHold);
  document.addEventListener("pointerleave", (event) => {
    if (event.target?.matches?.(".menu-button")) cancelHold();
  }, true);
  document.addEventListener("click", (event) => {
    if (!adminEntryOpened || !menuButtonFrom(event.target)) return;
    suppressMenuButtonAction(event);
    adminEntryOpened = false;
  }, true);
  document.addEventListener("contextmenu", suppressMenuButtonAction, true);
  document.addEventListener("dragstart", suppressMenuButtonAction, true);
})();

if ("Notification" in window && Notification.permission === "granted") registerServiceWorker();
home();
try { const savedLock = JSON.parse(sessionStorage.getItem("nexora_space_lock") || "null"); if (savedLock) showSpaceLock(savedLock); } catch { sessionStorage.removeItem("nexora_space_lock"); }
state.staffDayCode = sessionStorage.getItem("nexora_staff_day_code");
try {
  const pendingCodeScreen = JSON.parse(sessionStorage.getItem("nexora_pending_code_screen") || "null");
  if (pendingCodeScreen && ["shared-screen-code", "staff-board-code", "device-code", "device-board-code"].includes(pendingCodeScreen.screen)
      && typeof pendingCodeScreen.content === "string") {
    render(pendingCodeScreen.screen, pendingCodeScreen.content);
  }
} catch { sessionStorage.removeItem("nexora_pending_code_screen"); }
if (!sessionStorage.getItem("nexora_space_lock") && !location.search && !["shared-screen-code", "staff-board-code", "device-code", "device-board-code"].includes(state.screen)) {
  const savedSharedScreen = localStorage.getItem("nexora_shared_screen_token");
  if (savedSharedScreen) {
    state.sharedScreenToken = savedSharedScreen;
    refreshSharedScreen().then(() => {
      if (state.sharedScreenTimer) clearInterval(state.sharedScreenTimer);
      startSharedScreenEvents();
      state.sharedScreenTimer = startSmartPolling(() => refreshSharedScreen().catch(() => {}), 15000);
    }).catch(() => {
      localStorage.removeItem("nexora_shared_screen_token");
      state.sharedScreenToken = null;
      if (state.establishmentId) refreshEstablishment().catch(() => {});
      else if (state.queueId) loadDashboard().catch(() => {});
    });
  } else if (state.establishmentId) refreshEstablishment().catch(() => {});
  else if (state.queueId) loadDashboard().catch(() => {});
}
