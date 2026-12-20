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
  $("#login-form").hidden = false;
  if (stage === "backup") {
    loginMode = "backup";
    $("#login-title").textContent = "Déverrouillage administrateur";
    $("#login-description").textContent = "Le code d’accès principal est bloqué. Saisissez le code de secours.";
    $("#password-label").textContent = "Code de secours";
    $("#password").placeholder = "Code de secours";
  } else {
    loginMode = "normal";
    $("#login-title").textContent = "Administration";
    $("#login-description").textContent = "Accès réservé à l’administrateur.";
    $("#password-label").textContent = "Code d’accès administrateur";
    $("#password").placeholder = "Code d’accès administrateur";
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
  $("#orgs").innerHTML = data.establishments.map((org) => `<tr><td><button class="org-name" data-id="${esc(org.id)}">${esc(org.name)}</button><br><small>${esc([org.city, org.commune, org.quarter].filter(Boolean).join(", ") || "Localisation non renseignée")}</small></td><td>${org.agents}</td><td>${org.visitors}</td><td>${org.served}</td><td>${org.waiting}</td></tr>`).join("") || '<tr><td colspan="5">Aucune structure enregistrée.</td></tr>';
  $("#personal-accounts").innerHTML = (data.personalAccounts || []).map(account => `<tr><td>${esc(account.name)}</td><td><code>${esc(account.id)}</code></td><td><button class="secondary" data-delete-personal="${esc(account.id)}">Supprimer le compte</button></td></tr>`).join("") || '<tr><td colspan="3">Aucun compte personnel.</td></tr>';
}

async function details(id) {
  const data = await api(`/api/admin/establishments/${encodeURIComponent(id)}`);
  $("#details").hidden = false;
  $("#details").innerHTML = `<p class="eyebrow">FICHE STRUCTURE</p><h2>${esc(data.establishment.name)}</h2><p>${esc([data.establishment.city, data.establishment.commune, data.establishment.quarter].filter(Boolean).join(" · ") || "Localisation non renseignée")}</p><div class="detail-grid">${[["Agents", data.totals.agents], ["Services", data.totals.services], ["Visiteurs accueillis", data.totals.visitors], ["Visiteurs servis", data.totals.served], ["En attente", data.totals.waiting], ["Annulés", data.totals.cancelled]].map(([label, value]) => `<div><strong>${value}</strong>${label}</div>`).join("")}</div><h3>Comptes agents</h3>${(data.agents || []).map(agent => `<p>${esc(agent.name)} · ${agent.active ? "Actif" : "Suspendu"} <button class="secondary" data-delete-staff-org="${esc(id)}" data-delete-staff="${esc(agent.id)}">Supprimer l’agent</button></p>`).join("") || "<p>Aucun agent.</p>"}<div class="admin-detail-actions"><button class="button button-danger" data-delete-establishment="${esc(id)}">Supprimer cette structure et ses comptes agents</button></div><h3>Statistiques par service et journée</h3>${data.services.map((service) => `<h4>${esc(service.name)} — ${esc(service.staffName)}</h4>${service.days.map((day) => `<p>${esc(day.date || "Date inconnue")} · ${esc(day.state)} · ${day.total} accueillis · ${day.served} servis · ${day.waiting} en attente · ${day.cancelled} annulés</p>`).join("") || "<p>Aucune journée enregistrée.</p>"}`).join("") || "<p>Aucun service.</p>"}`;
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
    } else if (status.normalBlocked) {
      setStage("backup");
      showError("Le code d’accès principal est bloqué. Utilisez le code de secours.");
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
    if (/code de secours|code d’accès principal est bloqué/i.test(error.message)) setStage("backup");
  }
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
$("#details").addEventListener("click", async (event) => {
  const deleteOrg = event.target.closest("[data-delete-establishment]");
  const deleteStaff = event.target.closest("[data-delete-staff]");
  if (deleteOrg) {
    if (!confirm("Supprimer cette structure, tous ses services et tous ses comptes agents ? Cette action est irréversible.")) return;
    try { await api(`/api/admin/establishments/${encodeURIComponent(deleteOrg.dataset.deleteEstablishment)}`, { method: "DELETE" }); $("#details").hidden = true; await load(); showError("Structure et comptes associés supprimés."); }
    catch (error) { showError(error.message); }
  } else if (deleteStaff) {
    if (!confirm("Supprimer définitivement le compte de cet agent ?")) return;
    try { await api(`/api/admin/establishments/${encodeURIComponent(deleteStaff.dataset.deleteStaffOrg)}/staff/${encodeURIComponent(deleteStaff.dataset.deleteStaff)}`, { method: "DELETE" }); await details(deleteStaff.dataset.deleteStaffOrg); await load(); }
    catch (error) { showError(error.message); }
  }
});
$("#personal-accounts").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-delete-personal]"); if (!button) return;
  if (!confirm("Supprimer définitivement ce compte personnel et son service ?")) return;
  try { await api("/api/admin/personal-accounts", { method: "DELETE", body: JSON.stringify({ queueId: button.dataset.deletePersonal }) }); await load(); showError("Compte personnel supprimé."); }
  catch (error) { showError(error.message); }
});
initialize();
