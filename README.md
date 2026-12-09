# YT-HyperOpt v9.9.1

**Extensions Manifest V3 natives pour Firefox (140+) et Chromium / Brave / Helium (111+)** — optimiseur CPU, RAM et temps de chargement pour YouTube (`www.youtube.com` et `m.youtube.com`), avec **SponsorBlock natif** et **Flash Bang Defender** intégrés.

Architecture **100 % MV3 zéro-latence au boot** : aucun hook global sur `createElement`, `setAttribute`, `textContent` ou `addEventListener`, aucun `MutationObserver` racine, zéro `<style>` injecté en JS, et zéro `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write` (100 % compatible Trusted Types et AdGuard).

## Architecture MV3

- **CSS natif `document_start` (`content.css`)** : toutes les règles visuelles (Flash Bang Defender, `content-visibility: auto`, transitions `0s`, suppression des flous `backdrop-filter`, masquage du mode ambiant, calibrage des menus) sont injectées nativement par le navigateur avant le premier paint et pilotées en $O(1)$ par des attributs sur `<html>` (`data-ytho-fb`, `data-ytho-contain`, `data-ytho-instant`, `data-ytho-notrans`, `data-ytho-noblur`, `data-ytho-noambient`, `data-ytho-cleanmenus`).
- **Filtrage réseau hybride `declarativeNetRequest` + JS** : le ruleset statique `dnr-telemetry.json` bloque au niveau navigateur les endpoints de télémétrie `204` (activé/désactivé dynamiquement via `updateEnabledRulesets`), tandis que `telemetry-silencer.js` gère les réponses JSON `200` et préserve strictement `/generate_204`, `watchtime`, `playback`, `timedtext`, `/youtubei/v1/att/`, `/api/jnn/` et `/api/drm/`.
- **SponsorBlock cross-tab (`background.js` + `bridge.js`)** : requêtes privées par préfixe SHA-256 (4 caractères) sur `sponsor.ajay.app` relayées par le pont synchrone `yt-hyperopt:sb-req/ack/res` vers `background.js`, avec déduplication en vol et cache partagé L1 mémoire + L2 `storage.session` (TTL 10 min, sans attente `DOMContentLoaded`).
- **Synchronisation multi-onglets sans boucle** : handshake `yt-hyperopt:ready` (`data-ytho-ready="1"`), propagation temps réel via `storage.onChanged` vers tous les onglets YouTube ouverts et fusion partielle des modifications in-page sans écraser les autres onglets ni provoquer de double écriture.
- **Iframes allégées** : `core.js` s'exécute uniquement en top-frame (`all_frames: false`) ; un script isolé dédié et léger (`live-chat.js`) gère l'élagage du DOM dans les iframes `/live_chat*`.
- **Mise en veille des onglets à la demande** : l'alarme `autoDiscardBackgroundTabs` n'est planifiée que lorsque l'option est activée, avec suivi d'inactivité et respect de `autoDiscardable`.

## Interface Popup & Raccourcis natifs

- **Onglet Essentiel** (compact, sans scroll vertical) :
  - Interrupteur principal + indicateur d'état, KPIs en direct (Mémoire / DOM, Sponsors sautés, Accélérations / Bouclier).
  - Contrôles rapides : Bouclier anti-blocage, SponsorBlock avec sous-panneau dépliable des **8 catégories** (*Sponsor*, *Auto-promo*, *Interaction*, *Intro*, *Outro*, *Hors-sujet*, *Aperçu*, *Remplissage*), Flash Bang Defender (réglage luminosité/contraste directement via le clic droit sur le bouton lecteur), Menus épurés.
- **Onglet Avancé** :
  - Politique codec (`auto` / `blockAV1` / `forceH264`), groupes repliables (*Vitesse & Navigation*, *Mémoire & Lecteur*, *Confidentialité & Onglets* avec délai `autoDiscardMinutes`), détails techniques rafraîchis en direct et **Réinitialisation complète** des réglages par défaut.
- **Actions rapides (pied de popup)** : **Purger RAM** et **Recharger propre** (conservation du timecode).
- **Badge d'icône** : affiche `OFF` sur fond rouge dès que l'extension est en pause.
- **Raccourcis clavier natifs (`commands`)** :
  - `Alt + Shift + Y` : activer / mettre en pause l'extension.
  - `Alt + Shift + F` : activer / désactiver Flash Bang Defender.
  - Commande **Purger la RAM** (`purge-ram`) assignable librement dans les paramètres de raccourcis d'extensions du navigateur.

## Fonctionnalités principales

1. **Zero-RTT Prefetch (`/get_watch`, `/reel/reel_item_watch`, `/browse` & `/search`)** :
   - Précharge `POST /youtubei/v1/get_watch` (ou `/player` + `/next` en mode split Firefox) et `/youtubei/v1/reel/reel_item_watch` (Shorts) sur intention confirmée (`pointerdown`, `touchstart`, `:focus-visible`, `Shift+N` / fin de lecture) avec `priority: 'high'`, streaming incrémental pull-based (préconnexion `googlevideo.com` dès le Chunk 0), recherche `0 ms` au submit et support des corps gzippés.
   - Précharge `POST /youtubei/v1/browse` sur intention confirmée (`pointerdown` / `touchstart` / `:focus-visible`) et sert un cache d'historique `popstate` isolé par compte.
2. **Démarrage vidéo, Ultra-Fast Seek & Plein écran direct (optionnel)** :
   - Option avancée `fastFullscreen` (désactivée par défaut afin de préserver les panneaux chapitres/commentaires/chat en plein écran) permettant de désactiver `externalFullscreen` dans `WEB_PLAYER_CONTEXT_CONFIGS` pour passer directement `#movie_player` en `:fullscreen`.
   - Reset immédiat du backoff/rate-limiter au seek, rétention du buffer arrière, transitions CSS `0s` sur scrubber/bezel et plein écran, et mise en pause du déchargement d'images pendant un seek ou en plein écran.
   - Feuilles Google Fonts non bloquantes, bypass `ResizeObserver` au boot/SPA et élagage JSON `/next`.
3. **SponsorBlock natif** :
   - Compatible `/watch`, `/shorts/` (`#shorts-player`) et `/live/`, marqueurs colorés sur `.ytp-progress-list`, saut de précision, garde `.ad-showing` (mid-roll inclus) et toast *Annuler* (4 s).
4. **Flash Bang Defender (0 % CPU, CSS pur)** :
   - Gradateur fixe de luminosité (20–95 %) et contraste (80–130 %) sans `<canvas>` ni `setInterval`, compatible `/watch` et Shorts.
   - Bouton intégré dans `.ytp-right-controls` de `#movie_player` (clic gauche = basculer, clic droit = popover de réglages) synchronisé avec la popup et les autres onglets.
5. **Épuration des menus & Récupération RAM / CPU** :
   - Filtre les réponses JSON `/account_menu` et `/guide` avant montage Polymer (`cleanMenus: true`, multi-langue) sans surcoût DOM.
   - Patch `ytcfg` pré-boot, déchargement `IntersectionObserver` des miniatures hors écran (`decoding="async"`), regroupement des `setInterval` en arrière-plan, purge MSE prudente (AV1/VP9 matériel conservé) et reset heap SPA propre.

## Installation

Génère d'abord les paquets dans `dist/` (voir [Développement & Tests](#développement--tests)).

### Firefox (140+ / Firefox Android 142+)
- **Temporaire (développement)** : ouvrir `about:debugging#/runtime/this-firefox` → *Charger un module complémentaire temporaire…* → sélectionner `dist/firefox-extension/manifest.json`.
- **Archive** : `dist/yt-hyperopt-firefox.xpi`.

### Chromium / Brave / Helium (111+)
- **Non empaquetée (développement)** : ouvrir `chrome://extensions` (ou `brave://extensions`) → activer le **Mode développeur** → *Charger l'extension non empaquetée* → sélectionner le dossier `dist/chromium-extension`.
- **Archive** : `dist/yt-hyperopt-chromium.zip`.

## Développement & Tests

```bash
# Vérifier la syntaxe et les invariants MV3
node scripts/lint.mjs

# Construire les extensions Firefox & Chromium + archives .xpi / .zip
node scripts/build.mjs

# Lancer la suite de tests unitaires
node --test tests/*.test.mjs

# Vérifier les logs/SW/télémétrie en E2E Chromium
node tests/e2e/chromium-logs.mjs
```

Voir [docs/firefox-9060xt-tuning.md](docs/firefox-9060xt-tuning.md) pour les réglages Firefox Linux + AMD RX 9060 XT.
