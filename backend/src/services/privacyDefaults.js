/** Fallback privacy policy when app_settings LEGAL_PRIVACY_* are empty. */
const DEFAULT_PRIVACY_TITLE = "Politique de confidentialité — SafeAlert";
const DEFAULT_PRIVACY_VERSION = "1.2";
const DEFAULT_PRIVACY_BODY = `# Politique de confidentialité — SafeAlert

**Dernière mise à jour :** 26 décembre 2026  
**Application :** SafeAlert — sécurité citoyenne (mobile, API, console d'administration)

## 1. Responsable du traitement

SafeAlert est édité par AFRISOFT SARL, 13, avenue Mbutsi, quartier Matonge, commune Mulekera, Beni, Nord-Kivu, RDC. Pour toute question relative à vos données : dev@afri-soft.com.

## 2. Données collectées

- **Compte :** numéro de téléphone, pseudo, rôle (citoyen, leader, etc.), e-mail / identifiants Google ou Apple le cas échéant.
- **Authentification :** codes OTP envoyés par SMS (stockés de façon hashée, durée limitée).
- **Localisation :** position GPS lors d'un SOS, d'un trajet sécurisé, d'un signalement ou de la mise à jour de présence (avec votre autorisation).
- **Niveau de batterie :** pendant un SOS ou un trajet, pour prévenir vos contacts si votre téléphone va s'éteindre.
- **Contenu d'urgence :** incidents SOS, descriptions, photos, contacts de confiance, groupes de voisins et leurs messages.
- **Fiche médicale (facultative) :** groupe sanguin, allergies, maladies, traitements et note d'urgence, si vous la remplissez.
- **Audio (facultatif) :** enregistrement de 60 secondes au déclenchement d'un SOS si vous activez l'option, et messages vocaux envoyés dans un groupe (avec l'autorisation du micro).
- **Notifications :** jeton Firebase Cloud Messaging (FCM) pour les alertes push.
- **Données techniques :** journaux serveur nécessaires au fonctionnement et à la sécurité (ex. adresse IP pour le rate-limiting).

## 3. Finalités

- Créer et sécuriser votre compte (OTP / Google / Apple).
- Déclencher et diffuser des alertes SOS aux contacts / communauté.
- Donner à vos proches les informations médicales utiles pendant un SOS.
- Prévenir vos contacts si un trajet reste sans nouvelles ou si votre batterie est presque vide.
- Envoyer des alertes de fortes pluies et d'inondation.
- Afficher la carte des incidents et l'annuaire d'urgence.
- Améliorer la fiabilité, la sécurité et la prévention des abus.
- Administrer la plateforme (comptes platform_admin uniquement).

## 4. Base légale

Traitement fondé sur votre consentement (localisation, notifications), l'exécution du service que vous demandez (SOS, compte) et l'intérêt légitime de sécuriser la plateforme.

## 5. Partage des données

- Vos alertes peuvent être visibles par vos contacts de confiance, membres de groupes concernés, et opérateurs autorisés.
- Votre fiche médicale n'est visible que par vos contacts de confiance et les opérateurs autorisés, et seulement pendant un SOS en cours.
- L'enregistrement audio d'un SOS n'est accessible qu'à vous, vos contacts de confiance et les opérateurs autorisés. Les messages vocaux d'un groupe ne sont visibles que par ses membres.
- Les alertes de pluie utilisent le service météo Open-Meteo : nous lui envoyons seulement les coordonnées d'une grille fixe de la ville, jamais votre position ni vos données.
- Prestataires techniques : hébergement, base de données, SMS (ex. hub AfriSoft / SerdiPay), Firebase (notifications).
- Nous ne vendons pas vos données personnelles.

## 6. Conservation

Les codes OTP expirent rapidement. Les enregistrements audio et photos d'un SOS sont supprimés après 7 jours. La fiche médicale est conservée jusqu'à ce que vous en effaciez le contenu ou supprimiez votre compte. Les comptes et incidents sont conservés tant que le service est utilisé, ou jusqu'à suppression de compte / demande d'effacement, sous réserve d'obligations légales.

## 7. Sécurité

Communications HTTPS, OTP hashés, contrôle d'accès par rôles, journalisation d'administration. Aucune mesure n'étant absolue, signalez tout incident de sécurité au support.

## 8. Vos droits

Selon la législation applicable, vous pouvez demander l'accès, la rectification, la suppression de votre compte (fonction prévue dans l'app) ou vous opposer à certains traitements (ex. désactiver la localisation ou les notifications dans les paramètres du téléphone).

## 9. Données des mineurs

SafeAlert n'est pas destiné aux enfants. Si vous pensez qu'un mineur a fourni des données, contactez-nous pour suppression.

## 10. Modifications

Cette politique peut être mise à jour. La version et la date seront révisées ; l'usage continu du service après publication vaut prise de connaissance des changements matériels.

## 11. Contact

Pour exercer vos droits ou poser une question : dev@afri-soft.com.
`;

/** Earlier default texts: a database copy equal to one of these was never edited, so it is upgraded. */
const PREVIOUS_DEFAULT_PRIVACY_BODIES = [
  "# Politique de confidentialité — SafeAlert\n\n**Dernière mise à jour :** décembre 2026  \n**Application :** SafeAlert — sécurité citoyenne (mobile, API, console d'administration)\n\n## 1. Responsable du traitement\n\nSafeAlert est opéré par l'éditeur de l'application. Pour toute question relative à vos données : contactez le support via le compte développeur Play Console / App Store ou l'adresse indiquée dans la fiche store.\n\n## 2. Données collectées\n\n- **Compte :** numéro de téléphone, pseudo, rôle (citoyen, leader, etc.), e-mail / identifiants Google ou Apple le cas échéant.\n- **Authentification :** codes OTP envoyés par SMS (stockés de façon hashée, durée limitée).\n- **Localisation :** position GPS lors d'un SOS, d'un trajet sécurisé, d'un signalement ou de la mise à jour de présence (avec votre autorisation).\n- **Niveau de batterie :** pendant un SOS ou un trajet, pour prévenir vos contacts si votre téléphone va s'éteindre.\n- **Contenu d'urgence :** incidents SOS, descriptions, photos, contacts de confiance, groupes de voisins et leurs messages.\n- **Fiche médicale (facultative) :** groupe sanguin, allergies, maladies, traitements et note d'urgence, si vous la remplissez.\n- **Audio (facultatif) :** enregistrement de 60 secondes au déclenchement d'un SOS si vous activez l'option, et messages vocaux envoyés dans un groupe (avec l'autorisation du micro).\n- **Notifications :** jeton Firebase Cloud Messaging (FCM) pour les alertes push.\n- **Données techniques :** journaux serveur nécessaires au fonctionnement et à la sécurité (ex. adresse IP pour le rate-limiting).\n\n## 3. Finalités\n\n- Créer et sécuriser votre compte (OTP / Google / Apple).\n- Déclencher et diffuser des alertes SOS aux contacts / communauté.\n- Donner à vos proches les informations médicales utiles pendant un SOS.\n- Prévenir vos contacts si un trajet reste sans nouvelles ou si votre batterie est presque vide.\n- Envoyer des alertes de fortes pluies et d'inondation.\n- Afficher la carte des incidents et l'annuaire d'urgence.\n- Améliorer la fiabilité, la sécurité et la prévention des abus.\n- Administrer la plateforme (comptes platform_admin uniquement).\n\n## 4. Base légale\n\nTraitement fondé sur votre consentement (localisation, notifications), l'exécution du service que vous demandez (SOS, compte) et l'intérêt légitime de sécuriser la plateforme.\n\n## 5. Partage des données\n\n- Vos alertes peuvent être visibles par vos contacts de confiance, membres de groupes concernés, et opérateurs autorisés.\n- Votre fiche médicale n'est visible que par vos contacts de confiance et les opérateurs autorisés, et seulement pendant un SOS en cours.\n- L'enregistrement audio d'un SOS n'est accessible qu'à vous, vos contacts de confiance et les opérateurs autorisés. Les messages vocaux d'un groupe ne sont visibles que par ses membres.\n- Les alertes de pluie utilisent le service météo Open-Meteo : nous lui envoyons seulement les coordonnées d'une grille fixe de la ville, jamais votre position ni vos données.\n- Prestataires techniques : hébergement, base de données, SMS (ex. hub AfriSoft / SerdiPay), Firebase (notifications).\n- Nous ne vendons pas vos données personnelles.\n\n## 6. Conservation\n\nLes codes OTP expirent rapidement. Les enregistrements audio et photos d'un SOS sont supprimés après 7 jours. La fiche médicale est conservée jusqu'à ce que vous en effaciez le contenu ou supprimiez votre compte. Les comptes et incidents sont conservés tant que le service est utilisé, ou jusqu'à suppression de compte / demande d'effacement, sous réserve d'obligations légales.\n\n## 7. Sécurité\n\nCommunications HTTPS, OTP hashés, contrôle d'accès par rôles, journalisation d'administration. Aucune mesure n'étant absolue, signalez tout incident de sécurité au support.\n\n## 8. Vos droits\n\nSelon la législation applicable, vous pouvez demander l'accès, la rectification, la suppression de votre compte (fonction prévue dans l'app) ou vous opposer à certains traitements (ex. désactiver la localisation ou les notifications dans les paramètres du téléphone).\n\n## 9. Données des mineurs\n\nSafeAlert n'est pas destiné aux enfants. Si vous pensez qu'un mineur a fourni des données, contactez-nous pour suppression.\n\n## 10. Modifications\n\nCette politique peut être mise à jour. La version et la date seront révisées ; l'usage continu du service après publication vaut prise de connaissance des changements matériels.\n\n## 11. Contact\n\nPour exercer vos droits ou poser une question : utilisez le canal de contact de la fiche store « SafeAlert » ou le support indiqué par l'éditeur.\n",
  "# Politique de confidentialité — SafeAlert\n\n**Dernière mise à jour :** août 2026  \n**Application :** SafeAlert — sécurité citoyenne (mobile, API, console d'administration)\n\n## 1. Responsable du traitement\n\nSafeAlert est opéré par l'éditeur de l'application. Pour toute question relative à vos données : contactez le support via le compte développeur Play Console / App Store ou l'adresse indiquée dans la fiche store.\n\n## 2. Données collectées\n\n- **Compte :** numéro de téléphone, pseudo, rôle (citoyen, leader, etc.), e-mail / identifiants Google ou Apple le cas échéant.\n- **Authentification :** codes OTP envoyés par SMS (stockés de façon hashée, durée limitée).\n- **Localisation :** position GPS lors d'un SOS, d'un signalement ou de la mise à jour de présence (avec votre autorisation).\n- **Contenu d'urgence :** incidents SOS, descriptions, contacts de confiance, groupes de voisins.\n- **Notifications :** jeton Firebase Cloud Messaging (FCM) pour les alertes push.\n- **Données techniques :** journaux serveur nécessaires au fonctionnement et à la sécurité (ex. adresse IP pour le rate-limiting).\n\n## 3. Finalités\n\n- Créer et sécuriser votre compte (OTP / Google / Apple).\n- Déclencher et diffuser des alertes SOS aux contacts / communauté.\n- Afficher la carte des incidents et l'annuaire d'urgence.\n- Améliorer la fiabilité, la sécurité et la prévention des abus.\n- Administrer la plateforme (comptes platform_admin uniquement).\n\n## 4. Base légale\n\nTraitement fondé sur votre consentement (localisation, notifications), l'exécution du service que vous demandez (SOS, compte) et l'intérêt légitime de sécuriser la plateforme.\n\n## 5. Partage des données\n\n- Vos alertes peuvent être visibles par vos contacts de confiance, membres de groupes concernés, et opérateurs autorisés.\n- Prestataires techniques : hébergement, base de données, SMS (ex. hub AfriSoft / SerdiPay), Firebase (notifications).\n- Nous ne vendons pas vos données personnelles.\n\n## 6. Conservation\n\nLes codes OTP expirent rapidement. Les comptes et incidents sont conservés tant que le service est utilisé, ou jusqu'à suppression de compte / demande d'effacement, sous réserve d'obligations légales.\n\n## 7. Sécurité\n\nCommunications HTTPS, OTP hashés, contrôle d'accès par rôles, journalisation d'administration. Aucune mesure n'étant absolue, signalez tout incident de sécurité au support.\n\n## 8. Vos droits\n\nSelon la législation applicable, vous pouvez demander l'accès, la rectification, la suppression de votre compte (fonction prévue dans l'app) ou vous opposer à certains traitements (ex. désactiver la localisation ou les notifications dans les paramètres du téléphone).\n\n## 9. Données des mineurs\n\nSafeAlert n'est pas destiné aux enfants. Si vous pensez qu'un mineur a fourni des données, contactez-nous pour suppression.\n\n## 10. Modifications\n\nCette politique peut être mise à jour. La version et la date seront révisées ; l'usage continu du service après publication vaut prise de connaissance des changements matériels.\n\n## 11. Contact\n\nPour exercer vos droits ou poser une question : utilisez le canal de contact de la fiche store « SafeAlert » ou le support indiqué par l'éditeur.\n",
];

module.exports = {
  PREVIOUS_DEFAULT_PRIVACY_BODIES,
  DEFAULT_PRIVACY_TITLE,
  DEFAULT_PRIVACY_VERSION,
  DEFAULT_PRIVACY_BODY,
};
