# NEXORA

MVP web de gestion centralisée de files d’attente, conçu pour les professionnels et services recevant du public.

## Démarrer

```sh
npm install
npm start
```

Ouvrir ensuite `http://localhost:3000`. Les données sont conservées dans `data/nexora.json`. Pour choisir un autre emplacement, définir `NEXORA_DATA_FILE`.

## Parcours disponibles

- Création d’un espace professionnel ou d’établissement, puis connexion avec un code secret.
- Création, pause, reprise et clôture d’une journée avec une limite facultative d’inscriptions.
- Inscriptions synchronisées par QR code ou depuis un appareil d’accueil, numérotation commune et suivi du ticket.
- Code de connexion propre à chaque journée pour les bornes, session réutilisable jusqu’à la clôture et maintien d’écran sur les navigateurs compatibles.
- Suivi de plusieurs tickets enregistrés sur un appareil, avec numéro appelé, position, identité et état actualisés.
- Appel vocal en français, lingala ou swahili avec sélection d’une voix disponible; notifications de suivi selon les permissions et l’activité du navigateur.
- Clôture avec annulation ou report des visiteurs restants; report prioritaire à la prochaine journée sans comptabilisation comme nouvelle inscription.
- Journal des actions, statistiques et consultation/ impression PDF via le navigateur des journées clôturées en lecture seule.

Le compte d’établissement de ce MVP gère une seule file. Les comptes collaborateurs et leurs rôles, le multi-service, les notifications push hors navigateur, les exports PDF natifs, le fonctionnement hors ligne et le déploiement multi-instance ne sont pas inclus. Les rapports peuvent être imprimés ou enregistrés en PDF depuis le navigateur. Les annonces vocales utilisent la synthèse disponible dans le navigateur et ne garantissent pas la prononciation des noms locaux. Le stockage JSON et les sessions professionnelles en mémoire conviennent à une démonstration ou à un déploiement mono-instance, pas à une exploitation de production à grande échelle.
