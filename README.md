# Assistance Laveries

SVI Twilio en français et formulaire mobile de panne/remboursement, servis par Node.js et Express. Les dossiers et événements sont enregistrés en SQLite ; les justificatifs restent dans un dossier privé. Node.js **22.13 ou supérieur** est nécessaire.

## Installation

1. Installer les dépendances : `npm ci`.
2. Copier `.env.example` vers `.env` et renseigner les valeurs (ne jamais publier `.env`).
3. Créer un numéro Twilio compatible Voice et SMS. Indiquer ses identifiants, son numéro au format E.164 et le numéro d'astreinte au format E.164. Activer les autorisations de destination SMS nécessaires chez Twilio.
4. Indiquer l'URL HTTPS publique du serveur, sans chemin ni barre finale, dans `PUBLIC_BASE_URL` et l'URL HTTPS du formulaire dans `FORM_URL`. `DATA_DIR` désigne le répertoire de stockage persistant ; `PORT` est fourni par l'hébergeur ou vaut 3000.
5. Démarrer avec `npm start`. Sur le numéro Twilio, configurer le webhook d'appel entrant en **HTTP POST** sur `https://votre-domaine/webhooks/voice/incoming`. Les URL de collecte et de fin d'enregistrement sont fournies à Twilio automatiquement.

La validation des signatures Twilio est activée par défaut. `TWILIO_VALIDATE_SIGNATURE=false` la désactive **uniquement pour les essais locaux**. L'URL publique doit correspondre exactement à celle appelée par Twilio, y compris le protocole et le port éventuel ; le jeton d'authentification doit correspondre au compte Twilio. Tester avec de vrais appels et SMS avant la mise en service.

Sur Render, Railway ou Fly.io, utiliser `npm ci` puis `npm start`, configurer les variables d'environnement sur la plateforme et monter un **volume persistant** sur `DATA_DIR`. Le système de fichiers éphémère ne conserve pas les dossiers après redéploiement. Utiliser une seule instance et sauvegarder le répertoire complet, SQLite et justificatifs compris.

Le formulaire limite les envois à 20 par adresse IP et par tranche de 15 minutes, en mémoire. Derrière un proxy de confiance, renseigner `TRUST_PROXY_HOPS` avec le nombre exact de proxies maîtrisés (1 à 5) après vérification de la configuration de l'hébergeur ; sinon toutes les requêtes peuvent partager la même limite. Une valeur incorrecte peut permettre de contourner cette protection.

## Fonctionnement

* 1 et 2 envoient le même SMS ; 2 propose aussi un message vocal de 60 secondes. Si le SMS échoue, l'appelant peut laisser un message.
* 3 journalise l'urgence et transfère vers l'astreinte, sans attendre la notification. Les autres touches ou l'absence de réponse répètent le menu une fois, puis ouvrent la messagerie.
* Les messages vocaux restent chez Twilio. La notification contient leur URL Twilio ; activer l'authentification HTTP des médias dans Twilio et utiliser des identifiants autorisés pour les consulter. Les rappels d'enregistrement terminés sont dédupliqués par identifiant.
* Un dossier contient la laverie, la machine, un téléphone ou e-mail, une description, et, facultativement, le montant, la date/heure et un justificatif JPEG, PNG, WebP ou PDF (5 Mo maximum). Un identifiant de suivi est affiché après enregistrement.

Pour recevoir les notifications de nouveau dossier, d'urgence et de message vocal, renseigner `NOTIFICATION_PHONE_NUMBER` (SMS via Twilio) et/ou `NOTIFICATION_WEBHOOK_URL` (POST JSON, par exemple vers un service d'e-mail). Sans ces options, seuls les dossiers et événements sont journalisés. Les échecs de notification sont signalés dans les logs mais ne sont pas automatiquement retentés ; surveiller les logs et le stockage. La réception des SMS, les délais de traitement et le transfert dépendent de Twilio et de l'opérateur. Prévoir une procédure de secours et ne pas considérer ce service comme un numéro d'urgence public.

## Données et exploitation

`DATA_DIR/laveries.sqlite` contient les tables `requests` et `events` avec des dates ISO UTC ; `DATA_DIR/uploads` contient les pièces, nommées par identifiant aléatoire. Ces fichiers ne sont pas servis par HTTP. La base, les sauvegardes et les URL de messages vocaux contiennent des données personnelles : limiter leur accès, chiffrer le volume et les sauvegardes, définir et appliquer une durée de conservation et une procédure de suppression, y compris chez Twilio. Informer les appelants et les utilisateurs conformément à votre politique de confidentialité. L'application ne gère pas d'interface administrateur ni de suppression automatique.

Pour exporter les dossiers avec l'outil `sqlite3` :

```sh
sqlite3 -header -csv "$DATA_DIR/laveries.sqlite" 'SELECT * FROM requests;' > dossiers.csv
```

Le CSV et les justificatifs sont sensibles : les conserver hors du répertoire public. Les enregistrements se consultent séparément chez Twilio.

## Vérification

`npm test` exécute les tests des parcours vocaux, des signatures, des enregistrements et du formulaire. Vérifier également sur un téléphone réel la prononciation, le SMS, l'enregistrement, les notifications et le transfert. Le SMS contient des caractères Unicode et peut être facturé en plusieurs segments.
