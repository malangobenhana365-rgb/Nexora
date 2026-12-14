const app = document.querySelector("#app");
const toast = document.querySelector("#toast");
const state = {
  screen: "home",
  queueId: localStorage.getItem("nexora_queue_id"),
  identity: JSON.parse(localStorage.getItem("nexora_identity") || "null"),
  queue: null,
  establishment: null,
  establishmentId: localStorage.getItem("nexora_establishment_id"),
  ticketId: null,
  source: "qr",
  returnTo: "scanner",
  cameraStream: null,
  refreshTimer: null,
  deviceToken: localStorage.getItem("nexora_device_token"),
  deviceQueueId: null,
  wakeLock: null,
  lastTicketNotice: null,
  lastServiceState: null,
  trackedTickets: [],
  trackedStates: new Map(),
};

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
})[character]);

const fullName = (identity) => [identity?.firstName, identity?.postName, identity?.lastName]
  .filter(Boolean)
  .join(" ");

function getTrackedTicketIds() {
  const saved = JSON.parse(localStorage.getItem("nexora_ticket_ids") || "[]");
  const legacy = localStorage.getItem("nexora_ticket_id");
  return [...new Set([...(Array.isArray(saved) ? saved : []), ...(legacy ? [legacy] : [])])]
    .filter((id) => typeof id === "string" && id.length > 0)
    .slice(-20);
}

function rememberTicket(ticketId, replaceId) {
  const ids = getTrackedTicketIds().filter((id) => id !== ticketId && id !== replaceId);
  ids.push(ticketId);
  const latest = ids.slice(-20);
  localStorage.setItem("nexora_ticket_ids", JSON.stringify(latest));
  localStorage.setItem("nexora_ticket_id", ticketId);
}

function notify(message) {
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(notify.timeout);
  notify.timeout = setTimeout(() => toast.classList.add("hidden"), 4000);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || "La requête n’a pas abouti.");
    error.status = response.status;
    throw error;
  }
  return result;
}

function stopCamera() {
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((track) => track.stop());
    state.cameraStream = null;
  }
}

function render(screen, content) {
  stopCamera();
  clearInterval(state.refreshTimer);
  if (screen !== "kiosk") releaseWakeLock();
  state.screen = screen;
  app.innerHTML = content;
  document.querySelector("#site-menu").classList.add("hidden");
  document.querySelector(".menu-button").setAttribute("aria-expanded", "false");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function home() {
  render("home", `
    <section class="hero">
      <div class="hero-copy">
        <p class="eyebrow">LE SERVICE, SANS LA FILE</p>
        <h1>Votre temps mérite<br><span>mieux qu’une attente.</span></h1>
        <p class="hero-description">Prenez un numéro, suivez votre tour et laissez NEXORA organiser la suite.</p>
      </div>
      <div class="hero-art" aria-hidden="true">
        <div class="orbit orbit-one"></div><div class="orbit orbit-two"></div>
        <div class="ticket-art"><span>VOTRE NUMÉRO</span><strong>024</strong><small><i></i> La file avance.</small></div>
        <span class="spark spark-one">✦</span><span class="spark spark-two">✳</span>
      </div>
    </section>
    <section class="home-actions" aria-label="Actions principales">
      <button class="action-card action-primary" data-action="scan">
        <span class="action-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v6h-6v-2"/></svg></span><span><strong>Scanner un QR code</strong><small>Rejoindre une file en quelques secondes</small></span><b>→</b>
      </button>
      <button class="action-card" data-action="establishment">
        <span class="action-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 20h18M5 20V8l7-4 7 4v12M9 20v-6h6v6M9 9h.01M15 9h.01"/></svg></span><span><strong>Créer un établissement</strong><small>Configurer un espace de service</small></span><b>→</b>
      </button>
      <button class="action-card" data-action="create-account">
        <span class="action-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 20v-1.5a4.5 4.5 0 0 0-4.5-4.5h-3A4.5 4.5 0 0 0 4 18.5V20M10 10a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM19 8v6M16 11h6"/></svg></span><span><strong>Créer un compte personnel</strong><small>Gérer votre propre file d’attente</small></span><b>→</b>
      </button>
      <button class="action-card" data-action="track">
        <span class="action-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m16 16 4 4M11 7v4l2.5 1.5"/></svg></span><span><strong>Suivi</strong><small>Retrouver votre ticket et votre position</small></span><b>→</b>
      </button>
      <button class="action-card" data-action="kiosk">
        <span class="action-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 7h6M9 11h6M10 17h4"/></svg></span><span><strong>Se connecter à un appareil</strong><small>Inscrire un visiteur depuis une borne</small></span><b>→</b>
      </button>
    </section>
    <section class="trust-strip"><span>Une file unique, synchronisée</span><span>Numéros en temps réel</span><span>Accessible sur tous vos appareils</span></section>
    <section class="about" id="about"><p class="eyebrow">NEXORA EN BREF</p><h2>Un accueil plus clair.<br>Une journée mieux maîtrisée.</h2><p>NEXORA aide les services ouverts au public à organiser les passages, informer les visiteurs et retrouver les statistiques de chaque journée.</p></section>
    <section class="about compact-about" id="privacy"><p class="eyebrow">VOTRE VIE PRIVÉE</p><h2>Vos informations restent utiles, pas envahissantes.</h2><p>Votre ticket est accessible grâce à un lien personnel difficile à deviner. Les informations détaillées de la file sont réservées au professionnel connecté.</p></section>
  `);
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

function identityForm() {
  render("identity", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="home">← Accueil</button>
      <p class="eyebrow">VOTRE PROFIL VISITEUR</p>
      <h1>Comment vous appeler&nbsp;?</h1>
      <p class="muted">Ces informations seront réutilisées lors de vos prochaines inscriptions sur cet appareil.</p>
      <form data-form="identity" class="form-stack">
        <label>Nom<input name="lastName" autocomplete="family-name" required maxlength="60" value="${escapeHtml(state.identity?.lastName || "")}"></label>
        <label>Postnom<input name="postName" required maxlength="60" value="${escapeHtml(state.identity?.postName || "")}"></label>
        <label>Prénom<input name="firstName" autocomplete="given-name" required maxlength="60" value="${escapeHtml(state.identity?.firstName || "")}"></label>
        <button class="button button-dark" type="submit">Enregistrer mon identité <span>→</span></button>
      </form>
      <p class="form-note">Vous pourrez modifier ces informations à tout moment. Les tickets déjà créés conservent leur nom d’origine.</p>
    </section>
  `);
}

function scanner() {
  render("scanner", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="home">← Accueil</button>
      <p class="eyebrow">REJOINDRE UNE FILE</p>
      <h1>Scannez le QR code du service.</h1>
      <p class="muted">Votre profil&nbsp;: <strong>${escapeHtml(fullName(state.identity))}</strong></p>
      <div class="camera-frame"><video id="camera" playsinline muted></video><span id="camera-hint">La caméra s’affichera ici.</span></div>
      <button class="button button-outline full-width" type="button" data-action="start-camera"><svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v6h-6v-2"/></svg>Activer la caméra</button>
      <div class="or-divider"><span>ou saisir le code du service</span></div>
      <form data-form="join-code" class="inline-form">
        <input name="queueId" placeholder="Identifiant du service" aria-label="Identifiant du service" required>
        <button class="button button-dark" type="submit">Continuer</button>
      </form>
      <p class="form-note">Si la caméra n’est pas disponible, demandez le code du service à l’accueil.</p>
    </section>
  `);
}

function accountForm(type = "personal") {
  const establishment = type === "establishment";
  render("account-form", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="home">← Accueil</button>
      <p class="eyebrow">${establishment ? "ESPACE CENTRALISÉ" : "ESPACE PROFESSIONNEL"}</p>
      <h1>${establishment ? "Créer un établissement." : "Créez votre file."}</h1>
      <p class="muted">${establishment ? "Créez l’espace central de votre structure. Vous pourrez ensuite ajouter vos collaborateurs et leurs services." : "Configurez votre activité et votre compte professionnel indépendant."}</p>
      <form data-form="${establishment ? "create-establishment" : "create-account"}" class="form-stack">
        <label>${establishment ? "Nom de l’établissement" : "Nom du professionnel ou du service"}<input name="${establishment ? "name" : "name"}" required minlength="2" maxlength="100" placeholder="${establishment ? "Ex. Centre Horizon" : "Ex. Cabinet Horizon"}"></label>
        ${establishment ? `
          <label>Ville<input name="city" required maxlength="80" placeholder="Ex. Lubumbashi"></label>
          <label>Commune<input name="commune" required maxlength="80" placeholder="Ex. Lubumbashi"></label>
          <label>Quartier<input name="quarter" required maxlength="80" placeholder="Ex. Golf"></label>
        ` : '<label>Adresse ou lieu d’activité<input name="location" maxlength="160" placeholder="Ex. Lubumbashi, Golf"></label>'}
        <label>${establishment ? "Code secret propriétaire" : "Code secret du compte professionnel"} (8 caractères minimum)<input name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label>
        <button class="button button-dark" type="submit">${establishment ? "Créer l’établissement" : "Créer mon espace"} <span>→</span></button>
      </form>
      ${establishment ? `
        <div class="form-switch"><span>Vous avez déjà un établissement ?</span><button data-action="establishment-login">Se connecter</button></div>
        <p class="form-note">Après la création, vous pourrez ajouter les collaborateurs, chacun avec son code secret individuel.</p>
      ` : '<div class="form-switch"><span>Vous avez déjà un espace&nbsp;?</span><button data-action="login">Se connecter</button></div>'}
    </section>
  `);
}

function establishmentLoginForm(mode = "owner") {
  const owner = mode === "owner";
  render("establishment-login", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="establishment">← Retour</button>
      <p class="eyebrow">${owner ? "PROPRIÉTAIRE" : "COLLABORATEUR"}</p>
      <h1>${owner ? "Accéder à mon établissement." : "Rejoindre mon espace de travail."}</h1>
      <form data-form="${owner ? "establishment-login" : "staff-login"}" class="form-stack">
        <label>Identifiant de l’établissement<input name="establishmentId" required autocomplete="username" placeholder="Identifiant communiqué à la création"></label>
        ${owner ? '' : '<label>Nom du collaborateur<input name="name" required maxlength="100"></label>'}
        <label>Code secret<input name="${owner ? "password" : "secret"}" type="password" required autocomplete="current-password"></label>
        <button class="button button-dark" type="submit">Se connecter <span>→</span></button>
      </form>
      ${owner ? '<div class="form-switch"><span>Vous êtes collaborateur ?</span><button data-action="staff-login">Connexion collaborateur</button></div>' : '<div class="form-switch"><span>Vous êtes propriétaire ?</span><button data-action="owner-login">Connexion propriétaire</button></div>'}
    </section>
  `);
}

function establishmentDashboard(establishment) {
  state.establishment = establishment;
  state.establishmentId = establishment.id;
  const staffRows = establishment.staff.map((person) => `
    <div class="visitor-row"><span class="visitor-name">${escapeHtml(person.name)}<small>${person.active ? "Accès actif" : "Accès suspendu"}</small></span>
      ${person.revoked ? '<small>Accès retiré</small>' : `<button class="mini-button ${person.active ? "mini-danger" : ""}" data-action="staff-toggle" data-staff="${escapeHtml(person.id)}" data-active="${person.active ? "false" : "true"}">${person.active ? "Suspendre" : "Réactiver"}</button><button class="mini-button mini-danger" data-action="staff-revoke" data-staff="${escapeHtml(person.id)}">Retirer</button>`}
    </div>`).join("");
  const serviceRows = establishment.services.map((service) => `
    <article class="panel service-summary"><div class="section-heading"><div><h3>${escapeHtml(service.name)}</h3><p class="muted">${escapeHtml(service.staffName)} · ${escapeHtml(service.state)}</p></div><span class="count-pill">${service.waiting} en attente</span></div>
      <div class="stats-grid"><div class="stat"><strong>${service.total}</strong><span>Inscrits</span></div><div class="stat"><strong>${service.served}</strong><span>Reçus</span></div><div class="stat"><strong>${service.cancelled}</strong><span>Annulés</span></div></div>
      <div class="header-actions"><button class="button button-outline" data-action="owner-service-details" data-queue="${escapeHtml(service.id)}">Consulter</button>${service.state === "paused" ? `<button class="button button-dark" data-action="owner-toggle-service-pause" data-queue="${escapeHtml(service.id)}" data-resume="true">Reprendre</button>` : service.state === "active" ? `<button class="button button-quiet" data-action="owner-toggle-service-pause" data-queue="${escapeHtml(service.id)}">Mettre en pause</button>` : ""}</div></article>`).join("");
  render("establishment-dashboard", `
    <section class="dashboard-header panel"><div><p class="eyebrow">ESPACE PROPRIÉTAIRE</p><h1>${escapeHtml(establishment.name)}</h1><p class="muted">${escapeHtml([establishment.city, establishment.commune, establishment.quarter].join(" · "))}</p></div><button class="button button-quiet" data-action="establishment-logout">Quitter</button></section>
    <section class="stats-grid"><div class="stat"><strong>${establishment.totals.total}</strong><span>Inscrits</span></div><div class="stat"><strong>${establishment.totals.served}</strong><span>Reçus</span></div><div class="stat"><strong>${establishment.totals.waiting}</strong><span>En attente</span></div><div class="stat"><strong>${establishment.totals.cancelled}</strong><span>Annulés</span></div></section>
    <section class="panel"><div class="section-heading"><div><p class="eyebrow">ÉQUIPE</p><h2>Ajouter un collaborateur</h2></div></div>
      <form data-form="add-staff" class="form-stack">
        <label>Nom complet du collaborateur<input name="name" required minlength="2" maxlength="100"></label>
        <label>Nom du service / file <span class="optional">(facultatif, nom du collaborateur par défaut)</span><input name="serviceName" maxlength="100" placeholder="Ex. Consultation générale"></label>
        <label>Code secret individuel (8 caractères minimum)<input name="secret" type="password" required minlength="8" maxlength="128"></label>
        <button class="button button-dark" type="submit">Ajouter le collaborateur <span>→</span></button>
      </form>
      <p class="form-note">Communiquez au collaborateur son nom, son code secret et l’identifiant de l’établissement : ${escapeHtml(establishment.id)}. Ne partagez pas le code avec d’autres personnes.</p>
    </section>
    <section class="panel"><div class="section-heading"><div><p class="eyebrow">COLLABORATEURS</p><h2>Accès de l’équipe</h2></div></div><div class="visitor-list">${staffRows || '<p class="muted">Aucun collaborateur pour le moment.</p>'}</div></section>
    <section><div class="section-heading"><div><p class="eyebrow">SUPERVISION</p><h2>Services et files</h2></div></div><div class="service-grid">${serviceRows || '<p class="muted">Ajoutez un collaborateur pour créer le premier service.</p>'}</div></section>
  `);
  state.refreshTimer = setInterval(async () => {
    if (state.screen !== "establishment-dashboard") return;
    try {
      const result = await api(`/api/establishments/${encodeURIComponent(state.establishmentId)}`);
      const scrollY = window.scrollY;
      establishmentDashboard(result.establishment);
      window.scrollTo(0, scrollY);
    } catch (error) { notify(error.message); }
  }, 5000);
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
      <p class="muted">Saisissez le code de journée fourni par le professionnel.</p>
      ${state.deviceToken ? '<button class="saved-ticket" data-action="resume-kiosk"><span>Cette borne a déjà été connectée</span><strong>Reprendre la session de la borne →</strong></button>' : ""}
      <form data-form="kiosk" class="form-stack">
        <label>Code de connexion<input name="code" required minlength="8" maxlength="8" autocomplete="one-time-code" placeholder="8 caractères"></label>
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
      <h1>${escapeHtml(session.queueName)}</h1>
      ${session.state === "paused"
        ? '<div class="notice notice-warm">Le service est en pause. La borne reste connectée; les inscriptions reprendront à la réouverture.</div>'
        : !session.registrationOpen
          ? '<div class="notice notice-warm">Les inscriptions sont fermées pour cette journée.</div>'
        : ticket
        ? `<div class="kiosk-receipt"><span>VOTRE NUMÉRO</span><strong>${escapeHtml(ticket.number)}</strong><small>${escapeHtml(ticket.name)}</small></div><p class="muted">Votre numéro a été transmis au service.</p><button class="button button-dark full-width" data-action="kiosk-next">Prendre un autre numéro</button>`
        : `<p class="muted">Le prochain numéro disponible est</p><div class="kiosk-next-number" id="kiosk-next-number">${escapeHtml(session.nextNumber)}</div><form data-form="kiosk-visitor" class="form-stack"><label>Votre nom complet<input name="name" required minlength="2" maxlength="120" autocomplete="name" placeholder="Nom et prénom"></label><div class="kiosk-form-actions"><button class="button button-outline" type="button" data-action="speak-name"><svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v12M8 6v5a4 4 0 0 0 8 0V6M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8"/></svg>Dire mon nom</button><button class="button button-dark" type="submit">Prendre mon numéro <span>→</span></button></div></form><p class="form-note">Votre nom et votre numéro seront transmis au professionnel.</p>`}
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
  if (!("wakeLock" in navigator)) return;
  try {
    state.wakeLock = await navigator.wakeLock.request("screen");
    state.wakeLock.addEventListener("release", () => { state.wakeLock = null; });
  } catch {
    notify("L’écran ne peut pas rester allumé sur cet appareil. La session de la borne reste enregistrée.");
  }
}

async function refreshKiosk(ticket = null) {
  try {
    const session = await api(`/api/device-sessions/${encodeURIComponent(state.deviceToken)}`);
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
    } else {
      state.screen = "kiosk-active";
      app.innerHTML = `<section class="kiosk-screen"><p class="eyebrow">RECONNEXION DE LA BORNE</p><h1>La connexion est interrompue.</h1><p class="muted">Votre session est conservée sur cet appareil. La borne réessaiera automatiquement.</p><div class="kiosk-next-number">…</div></section>`;
    }
    notify(error.message);
  }
}

async function connectKiosk(code) {
  const result = await api("/api/device-sessions", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
  state.deviceToken = result.token;
  localStorage.setItem("nexora_device_token", result.token);
  await refreshKiosk();
  startKioskPolling();
}

function startKioskPolling() {
  clearInterval(state.refreshTimer);
  state.refreshTimer = setInterval(() => refreshKiosk(), 5000);
}

async function openVisitor(queueId, source = "qr") {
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
      body: JSON.stringify({ name, source: state.source }),
    });
    state.ticketId = ticket.id;
    rememberTicket(ticket.id);
    showTicket(ticket.id);
  } catch (error) {
    notify(error.message);
    openVisitor(state.queueId, state.source);
  }
}

async function showTicket(ticketId) {
  state.ticketId = ticketId;
  rememberTicket(ticketId);
  state.lastTicketNotice = null;
  state.lastServiceState = null;
  render("ticket", `<section class="panel narrow-panel"><p class="eyebrow">VOTRE TICKET</p><h1>Chargement de votre suivi…</h1></section>`);
  if ((await refreshTicket()) !== false) state.refreshTimer = setInterval(refreshTicket, 5000);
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
    if (changedStatus && ticket.status !== "waiting" && "Notification" in window && Notification.permission === "granted") {
        new Notification(ticket.queueName, { body: statusLabel });
    }
    if (ticket.state === "paused" && state.lastServiceState !== "paused" && "Notification" in window && Notification.permission === "granted") {
        new Notification(ticket.queueName, { body: "Le service est en pause." });
    }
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
    app.innerHTML = `<section class="panel narrow-panel"><p class="eyebrow">RECONNEXION</p><h1>Le suivi est momentanément interrompu.</h1><p class="muted">Votre ticket est conservé. NEXORA réessaiera automatiquement.</p></section>`;
    return null;
  }
}

async function showTrackedTicket() {
  render("track", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="home">← Accueil</button>
      <p class="eyebrow">SUIVI</p><h1>Retrouvez votre ticket.</h1>
      <div id="tracked-tickets" class="tracked-tickets"><p class="muted">Chargement des suivis enregistrés…</p></div>
      ${"Notification" in window && Notification.permission === "default" ? '<button class="button button-outline full-width notification-button" data-action="enable-tracked-notifications">Activer les notifications de suivi</button>' : ""}
      <form data-form="track" class="form-stack">
        <label>Code de suivi du ticket<input name="ticketId" required placeholder="Collez votre code de suivi"></label>
        <button class="button button-dark" type="submit">Voir ma position <span>→</span></button>
      </form>
    </section>
  `);
  await refreshTrackedTickets();
  state.refreshTimer = setInterval(refreshTrackedTickets, 5000);
}

async function refreshTrackedTickets() {
  if (state.screen !== "track") return;
  const ids = getTrackedTicketIds();
  state.trackedTickets = await Promise.all(ids.map(async (id) => {
    try {
      let trackedId = id;
      let ticket = await api(`/api/tickets/${encodeURIComponent(trackedId)}`);
      for (let redirects = 0; ticket.successorId && redirects < 20; redirects += 1) {
        const previousId = trackedId;
        trackedId = ticket.successorId;
        ticket = await api(`/api/tickets/${encodeURIComponent(trackedId)}`);
        rememberTicket(trackedId, previousId);
      }
      const previousState = state.trackedStates.get(trackedId);
      if (previousState && (previousState.status !== ticket.status || previousState.state !== ticket.state)) {
        const message = ticket.status === "called"
          ? "Votre numéro est appelé. Présentez-vous au service."
          : ticket.state === "paused"
            ? "Le service est en pause."
            : ticket.status === "deferred"
              ? "Votre passage a été mis de côté."
              : ticket.status === "cancelled"
                ? "Votre inscription a été annulée."
              : previousState.status === "deferred" && ticket.status === "called"
                ? "Votre passage a été rappelé. Présentez-vous au service."
                : previousState.status === "called" && ticket.status === "waiting"
                  ? "Votre inscription reste en attente."
                  : ticket.message;
        if ("vibrate" in navigator) navigator.vibrate(ticket.status === "called" ? [200, 100, 200] : 150);
        if ("Notification" in window && Notification.permission === "granted") {
          new Notification(ticket.queueName, { body: message });
        }
      }
      state.trackedStates.set(trackedId, { status: ticket.status, state: ticket.state });
      return { id: trackedId, ticket, error: null };
    } catch (error) {
      return { id, ticket: null, error: error.message };
    }
  }));
  const container = document.querySelector("#tracked-tickets");
  if (!container || state.screen !== "track") return;
  container.innerHTML = state.trackedTickets.length
    ? state.trackedTickets.map(({ id, ticket, error }) => ticket
      ? `<button class="tracked-ticket" data-action="open-tracked-ticket" data-ticket="${escapeHtml(id)}"><span class="tracked-ticket-number">${escapeHtml(ticket.number)}</span><span class="tracked-ticket-info"><strong>${escapeHtml(ticket.queueName)}</strong><small>${escapeHtml(ticket.name)} · ${escapeHtml(ticket.status === "called" ? "À vous — présentez-vous" : ticket.message)}</small><small>Appelé : ${ticket.currentNumber ? String(ticket.currentNumber).padStart(3, "0") : "—"} · Total inscrit : ${ticket.total} · Avant vous : ${ticket.ahead}</small></span><b>→</b></button>`
      : `<div class="tracked-ticket tracked-ticket-error"><span class="tracked-ticket-info"><strong>Suivi indisponible</strong><small>${escapeHtml(error)}</small></span></div>`
    ).join("")
    : '<p class="muted">Aucun ticket enregistré sur cet appareil. Collez le code de suivi reçu lors de l’inscription.</p>';
}

function formatTime(value) {
  return new Date(value).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function statsMarkup(queue) {
  return `
    <div class="stats-grid">
      <div class="stat"><strong>${queue.total}</strong><span>Inscrits</span></div>
      <div class="stat"><strong>${queue.waiting}</strong><span>En attente</span></div>
      <div class="stat"><strong>${queue.served}</strong><span>Reçus</span></div>
      <div class="stat"><strong>${queue.deferred}</strong><span>À rappeler</span></div>
      <div class="stat"><strong>${queue.cancelled}</strong><span>Annulés</span></div>
      <div class="stat"><strong>${queue.carriedOver}</strong><span>Reportés</span></div>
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
      <div class="header-actions"><button class="button button-outline" data-action="show-qr">Mon QR code</button><button class="button button-quiet" data-action="logout">Quitter</button></div>
    </section>
    ${voiceSettingsMarkup(queue)}
    ${active ? `
      <div class="day-toolbar"><div><span class="live-pill"><i></i>${queue.state === "paused" ? "En pause" : "Journée active"}</span><span class="toolbar-detail">${escapeHtml(day.date)} · ${escapeHtml(day.startTime)}–${escapeHtml(day.closingTime)}${day.limit ? ` · Limite ${day.limit}` : ""}</span></div>
        <div class="header-actions">
          ${queue.state === "paused" ? '<button class="button button-outline" data-action="resume-day">Reprendre</button>' : '<button class="button button-outline" data-action="pause-day">Mettre en pause</button>'}
          <button class="button button-outline" data-action="connect-device">Connecter un appareil</button>
          <button class="button button-danger" data-action="close-day">Clôturer</button>
        </div>
      </div>
      ${queue.pendingTransfers ? `<div class="notice notice-warm">${queue.pendingTransfers} visiteur(s) reporté(s) seront placés en tête de la prochaine journée, sans compter comme nouvelles inscriptions.</div>` : ""}
      <div class="dashboard-grid">
        <section class="panel current-panel">
          <div class="section-heading"><div><p class="eyebrow">EN COURS</p><h2>Prochain visiteur</h2></div><span class="live-pill"><i></i>Synchronisé</span></div>
          ${current ? `
            <div class="current-visitor"><span class="current-label">NUMÉRO</span><strong>${String(current.number).padStart(3, "0")}</strong><h3>${escapeHtml(current.name)}</h3><span class="current-meta">${current.calledAt ? `Dernier appel à ${formatTime(current.calledAt)}` : "En attente d’appel"}</span></div>
            <div class="current-actions">
              <button class="button button-outline" data-action="ticket-action" data-ticket="${escapeHtml(current.id)}" data-kind="call"><svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4zM15 9a4 4 0 0 1 0 6M18 6a8 8 0 0 1 0 12"/></svg>Appeler</button>
              <button class="button button-dark" data-action="ticket-action" data-ticket="${escapeHtml(current.id)}" data-kind="served">Suivant <span>→</span></button>
              <button class="button button-quiet" data-action="ticket-action" data-ticket="${escapeHtml(current.id)}" data-kind="defer">Rappeler plus tard</button>
              <button class="button button-quiet danger-text" data-action="ticket-action" data-ticket="${escapeHtml(current.id)}" data-kind="cancel">Annuler</button>
            </div>
          ` : '<div class="empty-state"><span>✓</span><strong>La file est vide</strong><p>Les nouvelles inscriptions apparaîtront ici.</p></div>'}
          ${statsMarkup(queue)}
        </section>
        <aside class="panel side-panel"><div class="section-heading"><div><p class="eyebrow">FILE DU JOUR</p><h2>Visiteurs</h2></div><span class="count-pill">${waiting.length}</span></div>
          <div class="visitor-list">${waiting.length ? waiting.map((ticket) => ticketActions(ticket, queue.id, ticket.id === current?.id)).join("") : '<p class="muted empty-list">Aucun visiteur en attente.</p>'}</div>
          ${deferred.length ? `<div class="deferred-list"><h3>À rappeler <span>${deferred.length}</span></h3>${deferred.map((ticket) => ticketActions(ticket, queue.id, false)).join("")}</div>` : ""}
        </aside>
      </div>
    ` : `
      <div class="dashboard-grid dashboard-grid-start">
        <section class="panel">
          <p class="eyebrow">${queue.days.length ? "PROCHAINE JOURNÉE" : "VOTRE PREMIÈRE JOURNÉE"}</p>
          <h2>Préparez le service.</h2><p class="muted">Une fois démarrée, cette journée partagera la même file entre les inscriptions QR et les appareils d’accueil.</p>
          <form data-form="create-day" class="form-stack day-form">
            <div class="two-fields"><label>Date<input name="date" type="date" required value="${new Date().toISOString().slice(0, 10)}"></label><label>Début<input name="startTime" type="time" required value="08:00"></label></div>
            <div class="two-fields"><label>Fin des inscriptions<input name="closingTime" type="time" required value="17:00"></label><label>Nombre maximum <span class="optional">(facultatif)</span><input name="limit" type="number" min="1" placeholder="Sans limite"></label></div>
            <button class="button button-dark" type="submit">Commencer la journée <span>→</span></button>
          </form>
        </section>
        <aside class="panel side-panel"><p class="eyebrow">À PORTÉE DE MAIN</p><h2>Votre QR code permanent.</h2><p class="muted">Affichez-le dans votre espace pour que les visiteurs rejoignent la file active.</p><button class="button button-outline full-width" data-action="show-qr">Afficher mon QR code</button></aside>
      </div>
    `}
    ${queue.days.length ? `
      <section class="panel archive-panel"><div class="section-heading"><div><p class="eyebrow">HISTORIQUE</p><h2>Journées précédentes</h2></div></div>
        <div class="archive-list">${queue.days.filter((item) => item.state === "closed").map((archived) => `
          <details class="archive-day"><summary><span>${escapeHtml(archived.date)}</span><small>${archived.tickets.filter((ticket) => ticket.source !== "carryover").length} nouveaux · ${archived.tickets.filter((ticket) => ticket.source === "carryover").length} reportés · ${archived.tickets.filter((t) => t.status === "served").length} reçus</small><b>+</b></summary>
            <div class="archive-actions"><button class="button button-outline" data-action="print-archive" data-date="${escapeHtml(archived.date)}">Imprimer / PDF</button></div>
            <div class="archive-tickets">${archived.tickets.length ? archived.tickets.map((ticket) => `<span><strong>${String(ticket.number).padStart(3, "0")}</strong> ${escapeHtml(ticket.name)} <small>${escapeHtml(ticket.status)}${ticket.originDate ? ` · reporté du ${escapeHtml(ticket.originDate)}` : ""}</small></span>`).join("") : '<p class="muted">Aucun visiteur inscrit.</p>'}</div>
            <div class="archive-events"><h3>Historique des actions</h3>${(archived.events || []).map((item) => `<span>${escapeHtml(formatTime(item.at))} · ${escapeHtml(item.action.replaceAll("_", " "))}${item.number ? ` · ${escapeHtml(String(item.number).padStart(3, "0"))}` : ""}</span>`).join("") || '<small>Aucune action enregistrée.</small>'}</div>
          </details>
        `).join("") || '<p class="muted">Les journées clôturées apparaîtront ici.</p>'}</div>
      </section>
    ` : ""}
  `);
  state.refreshTimer = active ? setInterval(refreshDashboard, 4000) : null;
}

function showDeviceCode(result) {
  render("device-code", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="dashboard">← Espace professionnel</button>
      <p class="eyebrow">CONNEXION DE LA BORNE</p><h1>Code de cette journée.</h1>
      <p class="muted">Saisissez ce code sur l’appareil d’accueil. Il ne fonctionne que pendant la journée active. Vous pouvez générer un nouveau code à tout moment.</p>
      <div class="device-code">${escapeHtml(result.code)}</div>
      <p class="form-note">Journée du ${escapeHtml(result.date)} · La borne sera déconnectée à la clôture.</p>
      <button class="button button-outline full-width" data-action="connect-device">Générer un nouveau code</button>
    </section>
  `);
}

function showCloseChoices() {
  const pending = state.queue?.days.find((day) => day.state === state.queue.state)?.tickets
    .filter((ticket) => ticket.status === "waiting" || ticket.status === "deferred") || [];
  render("close-day", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="dashboard">← Retour à la journée</button>
      <p class="eyebrow">CLÔTURE DE LA JOURNÉE</p><h1>Que faire des visiteurs restants&nbsp;?</h1>
      <p class="muted">La journée sera archivée en lecture seule et la borne sera déconnectée. ${pending.length} visiteur(s) restent à traiter.</p>
      <div class="close-options">
        <button class="close-option" data-action="confirm-close" data-kind="cancel"><strong>Annuler les visiteurs restants</strong><small>Ils seront inscrits comme annulés dans les archives.</small></button>
        <button class="close-option" data-action="confirm-close" data-kind="transfer"><strong>Reporter à la prochaine journée</strong><small>Ils garderont leur identité et passeront avant les nouvelles inscriptions.</small></button>
      </div>
    </section>
  `);
}

async function refreshDashboard() {
  if (state.screen !== "dashboard" || !state.queueId) return;
  try {
    const queue = await api(`/api/queues/${encodeURIComponent(state.queueId)}`);
    ownerDashboard(queue);
  } catch (error) {
    clearInterval(state.refreshTimer);
    if (error.message.includes("Session")) loginForm();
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
    ownerDashboard(await api(`/api/queues/${encodeURIComponent(state.queueId)}`));
  } catch {
    loginForm();
  }
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia || !("BarcodeDetector" in window)) {
    notify("Le scan caméra n’est pas pris en charge ici. Saisissez plutôt le code du service.");
    return;
  }
  try {
    const video = document.querySelector("#camera");
    const detector = new BarcodeDetector({ formats: ["qr_code"] });
    state.cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    video.srcObject = state.cameraStream;
    await video.play();
    document.querySelector("#camera-hint").classList.add("hidden");
    const scan = async () => {
      if (!state.cameraStream || state.screen !== "scanner") return;
      try {
        const codes = await detector.detect(video);
        if (codes[0]?.rawValue) {
          const value = codes[0].rawValue;
          let queueId = value;
          try {
            queueId = new URL(value).searchParams.get("queue") || value;
          } catch {}
          openVisitor(queueId, "qr");
          return;
        }
      } catch {}
      setTimeout(scan, 250);
    };
    scan();
  } catch {
    notify("Impossible d’accéder à la caméra. Vérifiez les autorisations du navigateur.");
  }
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  try {
    if (action === "home") home();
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
    else if (action === "establishment-login" || action === "owner-login") establishmentLoginForm("owner");
    else if (action === "staff-login") establishmentLoginForm("staff");
    else if (action === "create-account") accountForm();
    else if (action === "login") loginForm();
    else if (action === "track") showTrackedTicket();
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
          const input = document.querySelector('form[data-form="kiosk-visitor"] input[name="name"]');
          if (input) input.value = result.results[0][0].transcript;
        };
        recognition.onerror = () => notify("La reconnaissance vocale n’a pas abouti. Vous pouvez saisir votre nom.");
        recognition.start();
      }
    } else if (action === "connect-device") {
      const result = await api(`/api/queues/${state.queueId}/device-code`, { method: "POST", body: JSON.stringify({}) });
      showDeviceCode(result);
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
    } else if (action === "staff-toggle") {
      await api(`/api/establishments/${state.establishmentId}/staff/${button.dataset.staff}`, { method: "PATCH", body: JSON.stringify({ active: button.dataset.active === "true" }) });
      await refreshEstablishment();
    } else if (action === "staff-revoke") {
      if (!confirm("Retirer définitivement l’accès de ce collaborateur ? Ses archives et les actions déjà enregistrées seront conservées.")) return;
      await api(`/api/establishments/${state.establishmentId}/staff/${button.dataset.staff}`, { method: "DELETE" });
      await refreshEstablishment();
    } else if (action === "owner-open-service") {
      state.queueId = button.dataset.queue;
      localStorage.setItem("nexora_queue_id", state.queueId);
      await loadDashboard();
    } else if (action === "establishment-logout") {
      state.establishment = null; state.establishmentId = null;
      localStorage.removeItem("nexora_establishment_id");
      establishmentLoginForm("owner");
    } else if (action === "show-qr") showQr();
    else if (action === "logout") {
      state.queueId = null;
      state.queue = null;
      localStorage.removeItem("nexora_queue_id");
      loginForm();
    } else if (action === "open-saved-ticket") showTicket(localStorage.getItem("nexora_ticket_id"));
    else if (action === "open-tracked-ticket") showTicket(button.dataset.ticket);
    else if (action === "enable-notifications") {
      const permission = await Notification.requestPermission();
      notify(permission === "granted" ? "Les notifications de suivi sont activées." : "Les notifications ne sont pas autorisées.");
      await refreshTicket();
    } else if (action === "enable-tracked-notifications") {
      const permission = await Notification.requestPermission();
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
    if (form.dataset.form === "identity") {
      state.identity = {
        lastName: String(values.lastName).trim(),
        postName: String(values.postName || "").trim(),
        firstName: String(values.firstName).trim(),
      };
      localStorage.setItem("nexora_identity", JSON.stringify(state.identity));
      if (state.returnTo === "join") await openVisitor(state.queueId, state.source);
      else scanner();
    } else if (form.dataset.form === "join-code") {
      await openVisitor(String(values.queueId).trim(), "qr");
    } else if (form.dataset.form === "kiosk") {
      await connectKiosk(String(values.code).trim());
    } else if (form.dataset.form === "kiosk-visitor") {
      const result = await api(`/api/queues/${encodeURIComponent(state.deviceQueueId)}/visitors`, {
        method: "POST",
        headers: { authorization: `Bearer ${state.deviceToken}` },
        body: JSON.stringify({ name: String(values.name).trim(), source: "kiosk" }),
      });
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
      const session = await api(`/api/device-sessions/${encodeURIComponent(state.deviceToken)}`);
      kioskScreen(session, result);
      if ("vibrate" in navigator) navigator.vibrate(100);
    } else if (form.dataset.form === "create-establishment") {
      const result = await api("/api/establishments", { method: "POST", body: JSON.stringify(values) });
      state.establishmentId = result.establishment.id;
      state.establishment = result.establishment;
      localStorage.setItem("nexora_establishment_id", state.establishmentId);
      establishmentDashboard(result.establishment);
      notify("Établissement créé. Vous pouvez maintenant ajouter votre équipe.");
    } else if (form.dataset.form === "establishment-login") {
      const result = await api("/api/establishment-sessions", { method: "POST", body: JSON.stringify(values) });
      state.establishmentId = result.establishment.id;
      state.establishment = result.establishment;
      localStorage.setItem("nexora_establishment_id", state.establishmentId);
      establishmentDashboard(result.establishment);
    } else if (form.dataset.form === "staff-login") {
      const result = await api("/api/establishment-staff-sessions", { method: "POST", body: JSON.stringify(values) });
      state.queueId = result.queue.id;
      state.queue = result.queue;
      localStorage.setItem("nexora_queue_id", result.queue.id);
      ownerDashboard(result.queue);
    } else if (form.dataset.form === "add-staff") {
      const result = await api(`/api/establishments/${state.establishmentId}/staff`, { method: "POST", body: JSON.stringify(values) });
      establishmentDashboard(result.establishment);
      notify(`Collaborateur ajouté. Identifiant établissement : ${state.establishmentId}`);
    } else if (form.dataset.form === "create-account") {
      const result = await api("/api/professionals", { method: "POST", body: JSON.stringify(values) });
      state.queueId = result.queue.id;
      state.queue = result.queue;
      localStorage.setItem("nexora_queue_id", result.queue.id);
      ownerDashboard(result.queue);
    } else if (form.dataset.form === "login") {
      const result = await api("/api/sessions", { method: "POST", body: JSON.stringify(values) });
      state.queueId = result.queue.id;
      state.queue = result.queue;
      localStorage.setItem("nexora_queue_id", result.queue.id);
      ownerDashboard(result.queue);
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

home();
if (!location.search) {
  if (state.establishmentId) refreshEstablishment().catch(() => {});
  else if (state.queueId) loadDashboard().catch(() => {});
}
