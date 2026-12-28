# Compte AfriSoft

Un seul compte pour toutes les applications AfriSoft. Téléphone, Google ou Apple : chaque bouton mène au même compte.
Éteint tant que les réglages `COMPTE_AFRISOFT_*` ne sont pas tous remplis. Éteint ou en panne, l'application affiche
l'ancienne connexion (code SMS, Google, Apple). Un SOS ne dépend jamais du service central.

## Allumer

1. Déclarer SafeAlert sur le service central, adresse de retour `https://safealert-api.afri-soft.com/api/auth/afrisoft/retour`.
2. Remplir sur le serveur `COMPTE_AFRISOFT_URL`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_RETOUR_URL`.
3. Suppression : même clé dans `COMPTE_AFRISOFT_SUPPRESSION_CLE` et dans `ESPACE_APPLICATIONS` (service central), adresse
   `https://safealert-api.afri-soft.com/api/auth/afrisoft/suppression`.
4. Publier la version mobile qui contient ces boutons. Les versions plus anciennes gardent l'ancienne connexion.

## Retrouver un ancien compte

| Situation | Résultat |
| --- | --- |
| Même compte Google ou Apple | relié après accord |
| Même numéro, compte utilisé depuis moins de 180 jours | relié après accord |
| Même numéro, compte plus ancien (le numéro a pu changer de main) | ancienne connexion une fois, puis relié |
| Plusieurs comptes SafeAlert pour la même personne | assistance |
| Compte administrateur | refusé, code SMS seulement |

Le numéro, Google et Apple prouvés sont ensuite inscrits sur le compte SafeAlert : l'ancienne connexion mène au même compte.

## Suppression

Refusée, avec la raison, pendant un SOS, un trajet suivi, une vérification prévue ou un paiement en cours (moins de
24 heures), et pour les responsables, agents et administrateurs.

Effacé : profil, SOS, trajets, preuves, contacts, fiche médicale, messages, appareils, copies dans les notifications des autres.
Gardé : les paiements, sans nom ni numéro ; les groupes qui ont d'autres membres, confiés à un administrateur du groupe
ou au plus ancien membre. La suppression depuis l'application suit les mêmes règles d'effacement.

## Tests

`npm run migrate` puis `npm test` avec `DATABASE_URL` sur une base locale : `tests/userDeletion.db.test.js` a besoin d'une vraie base.
