"use strict";

/**
 * Envoie le code de reprise uniquement à ADMIN_EMAIL.
 * Le code en clair n'est jamais journalisé : seul le hachage est conservé par server.js.
 */
async function sendAdminRecoveryEmail(recoveryCode) {
  const user = String(process.env.SMTP_USER || "").trim();
  const pass = String(process.env.SMTP_PASS || "").replace(/\s+/g, "");
  const recipient = String(process.env.ADMIN_EMAIL || "").trim();
  if (!user || !pass || !recipient) {
    throw new Error("Configuration email administrateur incomplète (SMTP_USER, SMTP_PASS, ADMIN_EMAIL).");
  }
  let nodemailer;
  try {
    nodemailer = require("nodemailer");
  } catch {
    throw new Error("Le module nodemailer est absent. Exécutez npm install avant le démarrage.");
  }
  const transporter = nodemailer.createTransport({ service: "gmail", auth: { user, pass } });
  await transporter.sendMail({
    from: user,
    to: recipient,
    subject: "NEXORA Q — Code de récupération administrateur",
    text: [
      "Une procédure de récupération de l'administration NEXORA Q a été déclenchée.",
      "",
      `Votre code de récupération à usage unique est : ${recoveryCode}`,
      "",
      "Ce code expire après 15 minutes et devient inutilisable dès sa première utilisation.",
      "Si vous n'êtes pas à l'origine de cette demande, ne communiquez ce code à personne."
    ].join("\n"),
  });
  return true;
}

module.exports = { sendAdminRecoveryEmail };
