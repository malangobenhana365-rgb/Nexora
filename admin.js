const $ = (selector) => document.querySelector(selector);
const login = $("#login");
const dashboard = $("#dashboard");
const errorBox = $("#error");
let loginMode = "normal";

async function api(url, options = {}) {
  const response = await fetch(url, {
    credentials: "same-origin",
    ...options,
    headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...options.headers },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Erreur serveur");
  return data;
}

function showError(message) { errorBox.textContent = message || ""; }
function setStage(stage) {
  login.hidden = false;
  $("#recovery-form").hidden = stage !== "recovery";
  $("#login-form").hidden = stage === "recovery";
  if (stage === "backup") {
    loginMode = "backup";
    $("#login-title").textContent = "Déverrouillage administrateur";
    $("#login-description").textContent = "Le mot de passe normal est bloqué. Saisissez votre clé de secours.";
    $("#password-label").textContent = "Mot de passe de secours";
    $("#password").placeholder = "Clé de secours";
  } else if (stage === "recovery") {
    loginMode = "recovery";
    $("#login-title").textContent = "Récupération administrateur";
    $("#login-description").textContent = "Saisissez le code à huit chiffres envoyé à votre adresse Gmail.";
  } else {
    loginMode = "normal";
    $("#login-title").textContent = "Administration";
    $("#login-description").textContent = "Accès réservé à l’administrateur.";
    $("#password-label").textContent = "Mot de passe administrateur";
    $("#password").placeholder = "Mot de passe administrateur";
  }
}

function card(label, value) {
  return `<div class="card"><strong>${Number(value || 0).toLocaleString("fr-FR")}</strong><span>${label}</span></div>`;
}
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));
}

async function load() {
  const data = await api("/api/admin/stats");
  $("#cards").innerHTML = card("Utilisateurs / comptes professionnels", data.totals.users)
    + card("Établissements", data.totals.establishments)
    + card("Comptes personnels", data.totals.personalAccounts)
    + card("Agents", data.totals.agents)
    + card("Visiteurs enregistrés", data.totals.visitors)
    + card("Visiteurs servis", data.totals.served);
  $("#orgs").innerHTML = data.establishments.map((org) => `<tr><td><button class="org-name" data-id="${esc(org.id)}">${esc(org.name)}</button><br><small>${esc([org.city, org.commune, org.quarter].filter(Boolean).join(", ") || "Localisation non renseignée")}</small></td><td>${org.agents}</td><td>${org.visitors}</td><td>${org.served}</td><td>${org.waiting}</td></tr>`).join("") || '<tr><td colspan="5">Aucun établissement enregistré.</td></tr>';
}

async function details(id) {
  const data = await api(`/api/admin/establishments/${encodeURIComponent(id)}`);
  $("#details").hidden = false;
  $("#details").innerHTML = `<p class="eyebrow">FICHE STRUCTURE</p><h2>${esc(data.establishment.name)}</h2><p>${esc([data.establishment.city, data.establishment.commune, data.establishment.quarter].filter(Boolean).join(" · ") || "Localisation non renseignée")}</p><div class="detail-grid">${[["Agents", data.totals.agents], ["Services", data.totals.services], ["Visiteurs accueillis", data.totals.visitors], ["Visiteurs servis", data.totals.served], ["En attente", data.totals.waiting], ["Annulés", data.totals.cancelled]].map(([label, value]) => `<div><strong>${value}</strong>${label}</div>`).join("")}</div><h3>Statistiques par service et journée</h3>${data.services.map((service) => `<h4>${esc(service.name)} — ${esc(service.staffName)}</h4>${service.days.map((day) => `<p>${esc(day.date || "Date inconnue")} · ${esc(day.state)} · ${day.total} accueillis · ${day.served} servis · ${day.waiting} en attente · ${day.cancelled} annulés</p>`).join("") || "<p>Aucune journée enregistrée.</p>"}`).join("") || "<p>Aucun service.</p>"}`;
  $("#details").scrollIntoView({ behavior: "smooth", block: "start" });
}

async function initialize() {
  try {
    await api("/api/admin/stats");
    login.hidden = true;
    dashboard.hidden = false;
    await load();
    return;
  } catch {}
  try {
    const status = await api("/api/admin/status");
    if (!status.configured) {
      setStage("normal");
      showError("L'administration n'est pas configurée dans les variables Render.");
    } else if (status.backupBlocked) {
      setStage("recovery");
      if (status.recoveryAvailable) showError("Un code a été envoyé à votre Gmail. Vérifiez votre boîte de réception.");
      else {
        const result = await api("/api/admin/recovery/request", { method: "POST", body: "{}" });
        showError(result.message);
      }
    } else if (status.normalBlocked) {
      setStage("backup");
      showError("Le mot de passe normal est bloqué. Utilisez la clé de secours.");
    } else {
      setStage("normal");
    }
  } catch {
    setStage("normal");
    showError("Impossible de vérifier l'état de sécurité du serveur.");
  }
}

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");
  try {
    await api("/api/admin/login", { method: "POST", body: JSON.stringify({ mode: loginMode, password: $("#password").value }) });
    login.hidden = true;
    dashboard.hidden = false;
    await load();
  } catch (error) {
    showError(error.message);
    if (/clé de secours|mot de passe normal bloqué/i.test(error.message)) setStage("backup");
    if (/accès complètement bloqué/i.test(error.message)) setStage("recovery");
  }
});

$("#request-new-code").addEventListener("click", async () => {
  showError("");
  try {
    const result = await api("/api/admin/recovery/request", { method: "POST", body: "{}" });
    showError(result.message);
  } catch (error) { showError(error.message); }
});

$("#recovery-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");
  try {
    await api("/api/admin/recovery/verify", { method: "POST", body: JSON.stringify({ code: $("#recovery-code").value }) });
    login.hidden = true;
    dashboard.hidden = false;
    await load();
  } catch (error) { showError(error.message); }
});

$("#refresh").addEventListener("click", () => load().catch((error) => showError(error.message)));
$("#logout").addEventListener("click", async () => {
  await api("/api/admin/logout", { method: "POST", body: "{}" }).catch(() => {});
  dashboard.hidden = true;
  setStage("normal");
  $("#password").value = "";
});
$("#orgs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-id]");
  if (button) details(button.dataset.id).catch((error) => showError(error.message));
});
initialize();
