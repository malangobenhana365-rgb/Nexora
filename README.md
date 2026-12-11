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
- Appel vocal, passage au visiteur suivant, annulation et rappel ultérieur.
- Statistiques de journée et consultation en lecture seule des journées clôturées.

Le compte d’établissement de ce MVP gère une seule file. Les comptes collaborateurs, le multi-service, les notifications externes, les exports PDF et le déploiement multi-instance ne sont pas inclus. Le stockage JSON et les sessions en mémoire conviennent à une démonstration ou à un déploiement mono-instance, pas à une exploitation de production à grande échelle.
