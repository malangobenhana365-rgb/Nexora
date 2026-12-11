const app = document.querySelector("#app");
const toast = document.querySelector("#toast");
const state = {
  screen: "home",
  queueId: localStorage.getItem("nexora_queue_id"),
  identity: JSON.parse(localStorage.getItem("nexora_identity") || "null"),
  queue: null,
  ticketId: null,
  source: "qr",
  returnTo: "scanner",
  cameraStream: null,
  refreshTimer: null,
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
  if (!response.ok) throw new Error(result.error || "La requête n’a pas abouti.");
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
        <div class="ticket-art"><span>VOTRE NUMÉRO</span><strong>024</strong><small>La file avance.</small></div>
        <span class="spark spark-one">✦</span><span class="spark spark-two">✳</span>
      </div>
    </section>
    <section class="home-actions" aria-label="Actions principales">
      <button class="action-card action-primary" data-action="scan">
        <span class="action-icon">⌗</span><span><strong>Scanner un QR code</strong><small>Rejoindre une file en quelques secondes</small></span><b>→</b>
      </button>
      <button class="action-card" data-action="establishment">
        <span class="action-icon">⌂</span><span><strong>Créer un établissement</strong><small>Configurer un espace de service</small></span><b>→</b>
      </button>
      <button class="action-card" data-action="create-account">
        <span class="action-icon">＋</span><span><strong>Créer un compte personnel</strong><small>Gérer votre propre file d’attente</small></span><b>→</b>
      </button>
      <button class="action-card" data-action="track">
        <span class="action-icon">◎</span><span><strong>Suivi</strong><small>Retrouver votre ticket et votre position</small></span><b>→</b>
      </button>
      <button class="action-card" data-action="kiosk">
        <span class="action-icon">▣</span><span><strong>Se connecter à un appareil</strong><small>Inscrire un visiteur depuis une borne</small></span><b>→</b>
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
        <label>Postnom <span class="optional">(facultatif)</span><input name="postName" maxlength="60" value="${escapeHtml(state.identity?.postName || "")}"></label>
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
      <button class="button button-outline full-width" type="button" data-action="start-camera">⌗ Activer la caméra</button>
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
      <p class="muted">${establishment ? "Créez un espace de service. Cette première version permet de gérer une file avec un compte propriétaire." : "Configurez votre activité et votre compte professionnel."}</p>
      <form data-form="create-account" class="form-stack">
        <label>${establishment ? "Nom de l’établissement" : "Nom du professionnel ou du service"}<input name="name" required minlength="2" maxlength="100" placeholder="${establishment ? "Ex. Centre Horizon" : "Ex. Cabinet Horizon"}"></label>
        <label>${establishment ? "Ville, commune, quartier" : "Adresse ou lieu d’activité"}<input name="location" maxlength="160" placeholder="Ex. Kinshasa, Gombe"></label>
        <label>Code secret (8 caractères minimum)<input name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></label>
        <button class="button button-dark" type="submit">Créer mon espace <span>→</span></button>
      </form>
      <div class="form-switch"><span>Vous avez déjà un espace&nbsp;?</span><button data-action="login">Se connecter</button></div>
      ${establishment ? '<p class="form-note">La gestion multi-collaborateurs et multi-services sera ajoutée dans une prochaine version.</p>' : ""}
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
      <p class="muted">Saisissez le code affiché à l’accueil pour prendre un numéro sur cet appareil.</p>
      <form data-form="kiosk" class="form-stack">
        <label>Code du service<input name="queueId" required placeholder="Identifiant du service"></label>
        <button class="button button-dark" type="submit">Continuer <span>→</span></button>
      </form>
    </section>
  `);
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
    const canJoin = queue.state === "active" && (queue.limit === null || queue.total < queue.limit);
    const stateMessage = queue.state === "not_started"
      ? "Les inscriptions ne sont pas encore ouvertes. Revenez lorsque le service aura commencé."
      : queue.state === "closed"
        ? "Les inscriptions de cette journée sont clôturées."
        : queue.state === "paused"
          ? `Le service est en pause${queue.pauseUntil ? ` jusqu’à ${new Date(queue.pauseUntil).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : ""}.`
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
    localStorage.setItem("nexora_ticket_id", ticket.id);
    showTicket(ticket.id);
  } catch (error) {
    notify(error.message);
    openVisitor(state.queueId, state.source);
  }
}

async function showTicket(ticketId) {
  state.ticketId = ticketId;
  render("ticket", `<section class="panel narrow-panel"><p class="eyebrow">VOTRE TICKET</p><h1>Chargement de votre suivi…</h1></section>`);
  await refreshTicket();
  state.refreshTimer = setInterval(refreshTicket, 5000);
}

async function refreshTicket() {
  if (state.screen !== "ticket" || !state.ticketId) return;
  try {
    const ticket = await api(`/api/tickets/${encodeURIComponent(state.ticketId)}`);
    const statusClass = ticket.status === "waiting" ? "ticket-waiting" : "ticket-finished";
    const extraMessage = ticket.state === "paused" && ticket.status === "waiting"
      ? `<div class="notice notice-warm">Le service est temporairement en pause${ticket.pauseUntil ? `, reprise estimée à ${new Date(ticket.pauseUntil).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}` : ""}.</div>`
      : "";
    app.innerHTML = `
      <section class="ticket-page">
        <button class="back-link" data-action="home">← Accueil</button>
        <p class="eyebrow">SUIVI DE VOTRE PASSAGE</p><h1>${escapeHtml(ticket.queueName)}</h1>
        <div class="ticket-number-card ${statusClass}"><span>VOTRE NUMÉRO</span><strong>${escapeHtml(ticket.number)}</strong><small>${escapeHtml(ticket.message)}</small></div>
        ${ticket.status === "waiting" ? `<div class="position-card"><span>Personnes avant vous</span><strong>${ticket.ahead}</strong><small>Votre position est actualisée automatiquement.</small></div>` : ""}
        ${extraMessage}
        <button class="button button-outline full-width" data-action="copy-ticket">Copier mon lien de suivi</button>
        <p class="form-note">Gardez cette page ouverte ou enregistrez le lien pour retrouver votre suivi.</p>
      </section>
    `;
  } catch (error) {
    notify(error.message);
  }
}

async function showTrackedTicket() {
  const savedTicket = localStorage.getItem("nexora_ticket_id");
  render("track", `
    <section class="panel narrow-panel">
      <button class="back-link" data-action="home">← Accueil</button>
      <p class="eyebrow">SUIVI</p><h1>Retrouvez votre ticket.</h1>
      ${savedTicket ? `<button class="saved-ticket" data-action="open-saved-ticket"><span>Ticket enregistré</span><strong>Reprendre mon suivi →</strong></button>` : ""}
      <form data-form="track" class="form-stack">
        <label>Code de suivi du ticket<input name="ticketId" required placeholder="Collez votre code de suivi"></label>
        <button class="button button-dark" type="submit">Voir ma position <span>→</span></button>
      </form>
    </section>
  `);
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
    </div>
  `;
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
    ${active ? `
      <div class="day-toolbar"><div><span class="live-pill"><i></i>${queue.state === "paused" ? "En pause" : "Journée active"}</span><span class="toolbar-detail">${escapeHtml(day.date)} · ${escapeHtml(day.startTime)}–${escapeHtml(day.closingTime)}${day.limit ? ` · Limite ${day.limit}` : ""}</span></div>
        <div class="header-actions">
          ${queue.state === "paused" ? '<button class="button button-outline" data-action="resume-day">Reprendre</button>' : '<button class="button button-outline" data-action="pause-day">Mettre en pause</button>'}
          <button class="button button-danger" data-action="close-day">Clôturer</button>
        </div>
      </div>
      <div class="dashboard-grid">
        <section class="panel current-panel">
          <div class="section-heading"><div><p class="eyebrow">EN COURS</p><h2>Prochain visiteur</h2></div><span class="live-pill"><i></i>Synchronisé</span></div>
          ${current ? `
            <div class="current-visitor"><span class="current-label">NUMÉRO</span><strong>${String(current.number).padStart(3, "0")}</strong><h3>${escapeHtml(current.name)}</h3><span class="current-meta">${current.calledAt ? `Dernier appel à ${formatTime(current.calledAt)}` : "En attente d’appel"}</span></div>
            <div class="current-actions">
              <button class="button button-outline" data-action="ticket-action" data-ticket="${escapeHtml(current.id)}" data-kind="call">🔊 Appeler</button>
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
          <details class="archive-day"><summary><span>${escapeHtml(archived.date)}</span><small>${archived.tickets.length} inscrits · ${archived.tickets.filter((t) => t.status === "served").length} reçus</small><b>+</b></summary>
            <div class="archive-tickets">${archived.tickets.length ? archived.tickets.map((ticket) => `<span><strong>${String(ticket.number).padStart(3, "0")}</strong> ${escapeHtml(ticket.name)} <small>${escapeHtml(ticket.status)}</small></span>`).join("") : '<p class="muted">Aucun visiteur inscrit.</p>'}</div>
          </details>
        `).join("") || '<p class="muted">Les journées clôturées apparaîtront ici.</p>'}</div>
      </section>
    ` : ""}
  `);
  state.refreshTimer = active ? setInterval(refreshDashboard, 4000) : null;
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
    else if (action === "create-account") accountForm();
    else if (action === "login") loginForm();
    else if (action === "track") showTrackedTicket();
    else if (action === "kiosk") kioskForm();
    else if (action === "start-camera") startCamera();
    else if (action === "join-queue") joinQueue();
    else if (action === "dashboard") loadDashboard();
    else if (action === "show-qr") showQr();
    else if (action === "logout") {
      state.queueId = null;
      state.queue = null;
      localStorage.removeItem("nexora_queue_id");
      loginForm();
    } else if (action === "open-saved-ticket") showTicket(localStorage.getItem("nexora_ticket_id"));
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
      if (confirm("Clôturer cette journée ? Les inscriptions seront arrêtées et les archives passeront en lecture seule.")) {
        await api(`/api/queues/${state.queueId}/close`, { method: "POST", body: JSON.stringify({}) });
        await loadDashboard();
      }
    } else if (action === "ticket-action") {
      const { ticket, kind } = button.dataset;
      await api(`/api/queues/${state.queueId}/tickets/${ticket}/action`, {
        method: "POST",
        body: JSON.stringify({ action: kind }),
      });
      if (kind === "call") {
        const item = state.queue?.days.flatMap((day) => day.tickets).find((candidate) => candidate.id === ticket);
        const number = String(item?.number || "").padStart(3, "0");
        const announcement = `Numéro ${number}, ${item?.name || ""}, au service ${state.queue?.name || ""}.`;
        if ("speechSynthesis" in window) {
          speechSynthesis.cancel();
          speechSynthesis.speak(new SpeechSynthesisUtterance(announcement));
        }
      }
      await loadDashboard();
    }
  } catch (error) {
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
      await openVisitor(String(values.queueId).trim(), "kiosk");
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
      localStorage.setItem("nexora_ticket_id", String(values.ticketId).trim());
      await showTicket(String(values.ticketId).trim());
    }
  } catch (error) {
    notify(error.message);
  }
});

home();
