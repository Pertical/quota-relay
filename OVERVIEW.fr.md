# Quota Relay

Lorsqu'un agent Claude, Codex, Antigravity ou autre s'arrête sur une limite d'utilisation, Quota Relay relance le même agent après la réinitialisation. Cela fonctionne dès l'installation.

Si vous avez un autre compte ou fournisseur avec du quota disponible, la tâche peut y être transférée au lieu d'attendre. Lorsque le premier compte retrouve du quota, l'agent d'origine peut relire le travail.

## Ce que vous pouvez faire

- **Laisser tourner les tâches longues.** L'heure de réinitialisation est lue dans le message du fournisseur, et l'agent reçoit l'ordre de continuer une fois qu'elle est passée.
- **Voir ce qui attend.** L'écran Quota Relay affiche chaque agent en attente avec son compte à rebours et l'heure de reprise sur ordinateur et mobile, avec **Reprendre**, **Ouvrir** et **Annuler**. Les espaces de travail affichent un badge de statut dans la barre latérale, mis à jour en temps réel.
- **Passer à un autre compte.** Choisissez les fournisseurs, modèles et l'ordre, ou ajoutez un compte prêt en un geste depuis l'écran Quota Relay. Vous pouvez aussi lancer `/handoff` (ou `/handoff provider/model`) dans une session inactive ou depuis la palette de commandes. Un nouvel agent démarre dans le même espace de travail avec un bref résumé de l'objectif initial et des dernières instructions utiles.
- **Les neuf langues de Paseo.** Libellés, paramètres, badges, erreurs, détails d'historique et commandes suivent la langue de Paseo en anglais, chinois simplifié, japonais, coréen, espagnol, français, portugais brésilien, russe et arabe (avec mise en page de droite à gauche).
- **Revenir à la session d'origine.** L'agent d'origine relit les modifications, puis le relais est archivé.
- **Reprendre après une coupure réseau.** Option pour relancer un agent dont le tour a échoué à cause d'une coupure.

## Configuration

La reprise après limite ne nécessite aucun réglage. Tout le reste est désactivé jusqu'à activation dans les paramètres du plugin. Nécessite Paseo 0.17 ou plus récent.

Pour changer de compte, activez **Changer de compte plutôt qu'attendre** et ajoutez vos comptes dans l'ordre souhaité. Ils doivent déjà être configurés dans Paseo. Une fois ajoutés, vous pouvez activer ou désactiver **Transferts automatiques** directement depuis l'écran Quota Relay. Le transfert consomme le quota de l'autre compte.

Sur téléphone, Quota Relay apparaît dans la barre latérale sous **Plugins**. Paseo vous demandera d'autoriser le code du plugin sur chaque appareil.

## Paramètres

- **Reprise automatique** : interrupteur principal. Activé par défaut.
- **Reprendre aussi après une coupure réseau** : réessaie le même agent après environ 1, 3, 10 puis 30 minutes, sans jamais changer de compte.
- **Changer de compte plutôt qu'attendre** (**Transferts automatiques** sur l'écran Quota Relay) : déplace la tâche vers le compte suivant encore disponible.
- **Comptes** : ordre, modèle, niveau de réflexion et mode de l'agent. Un compte épuisé ou sous 5 % est ignoré ; sans données d'usage, il est supposé disponible.
- **Mode de l'agent** (par compte) : mode d'autorisation du nouvel agent, comme Bypass ou Auto, pour qu'un transfert continue sans attendre de confirmation. Sans choix, le mode par défaut du fournisseur s'applique.
- **Privilégier le compte avec le plus de quota** : utilise les données d'usage de Paseo au lieu de l'ordre de la liste.
- **Transferts maximum par tâche** : un par défaut.
- **Revenir à la session d'origine après réinitialisation** : envoie automatiquement une demande de relecture à l'agent d'origine. Le bouton **Retour** permet aussi de le faire manuellement.
- **Laisser le nouvel agent lire l'ancienne conversation**, **Inclure le dernier message de l'agent arrêté** et **Instructions supplémentaires** : ajoutent du contexte au résumé.

## Quand il agit

- Envoie une invite de reprise dans la minute qui suit la réinitialisation indiquée, jusqu'à trois essais par arrêt.
- Si le quota revient plus tôt (réinitialisation anticipée), il reprend immédiatement. Il le détecte via les données d'usage de Paseo ou lorsqu'un autre agent termine un tour sur le même compte et modèle. L'usage Antigravity ne se met à jour que lorsque vous cliquez sur **Actualiser** dans Utilisation.
- Une courte limitation sans heure de réinitialisation attend deux minutes sur le même agent sans transfert.
- Les erreurs de facturation, de crédit et de fenêtre de contexte sont ignorées.
- Si une limite n'apparaît que dans le texte de l'agent, il demande votre confirmation avant d'agir.
- Les agents d'arrière-plan sont ignorés. Les sous-agents sont repris mais jamais remplacés.
- Si tous les comptes sont épuisés ou si la réinitialisation est dans moins de 15 minutes, la tâche attend.

## Ce qu'il lit et envoie

- Ne lit aucun identifiant, n'effectue aucun appel réseau et ne lance aucun processus externe. Il utilise uniquement les données déjà présentes dans Paseo.
- Le résumé de transfert est envoyé au fournisseur choisi avec l'ID Paseo de l'agent arrêté, vos demandes récentes, vos réponses à ses questions (avec la dernière phrase de chaque question), le dossier et les chemins des fichiers modifiés. Les motifs de clés et jetons sont masqués.
- La sortie de l'agent arrêté n'est envoyée que si vous activez l'un des deux paramètres dédiés. Avec **Laisser le nouvel agent lire l'ancienne conversation**, toute la conversation est accessible sans masquage.
- Le résumé de retour est envoyé au fournisseur d'origine avec le fournisseur et l'ID du relais, le dossier et les fichiers modifiés, ainsi que le dernier message ou l'accès à la conversation selon vos réglages.
- Les planifications, réinitialisations, transferts (jusqu'à deux semaines) et l'historique sur 24 heures sont stockés sur le daemon, lisibles uniquement par votre utilisateur. Les demandes masquées sont aussi conservées dans les métadonnées Paseo du nouvel agent pour un transfert ultérieur.

## Limites

- Le quota ne peut pas être vérifié à l'avance : une reprise peut partir trop tôt et compter comme un essai.
- Un transfert démarre un nouvel agent à partir d'un résumé et utilise le mode choisi pour ce compte ou le mode de permissions par défaut du nouveau fournisseur.
- Après un redémarrage du daemon, les reprises en attente démarrent dès qu'une app Paseo s'y connecte.
- Couvre uniquement le daemon où il est installé. Installez-le sur chaque hôte concerné ; l'écran affichera un sélecteur d'hôte.
