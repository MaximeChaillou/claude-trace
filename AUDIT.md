# Audit de claude-trace — 6 décembre 2026

Document de passation : il décrit ce qui a été vérifié, ce qui est faux aujourd'hui, et les changements à faire, dans l'ordre. Il est écrit pour être lu sans le contexte de la session d'audit.

## Verdict

La lecture mécanique d'une session est fiable. Les deux analyses par modèle (juge, liens) ne le sont pas encore, et plusieurs libellés affirment plus que ce que l'outil peut prouver.

## Méthode

- Lecture complète de `src/` (server, attribution, judge, flow, raw, stats) et des parties utiles de `index.html`.
- Parseur du dépôt exécuté sur les données réelles : 1 159 sessions Claude Code (2.1.309 à 2.1.337), 1 420 corps de requêtes sur 17 sessions, 16 sessions Desktop.
- Caches d'analyse existants : 22 réponses jugées (319 phrases, Haiku), 151 verdicts de liens et 147 liens (Opus).
- Documentation officielle lue le 6 décembre 2026 (code.claude.com/docs, platform.claude.com/docs, changelog).
- Deux contre-expertises indépendantes, chargées de réfuter les constats : 7 constats sur 23 retirés ou nuancés, 16 ajoutés.
- `node tools/verify.js` passe : 100 256 passages vérifiés sur 1 177 sessions.

Les scripts de mesure sont dans `tools/audit/` (voir son README) : ils servent de référence pour remesurer un chiffre après un correctif, et `model-analyses/t-*.js` sont à transformer en tests de non-régression.

Non audité : le graphe 3D, le rendu de la page, l'import claude.ai (aucun export sur la machine), la compaction disque sur données réelles (aucun dossier `raw-compact`).

## Notes

| Mécanisme | Note | Raison |
|---|---|---|
| Appariement requêtes ↔ boucles, threads | 8 | 1 152 requêtes sur 1 152 appariées, chaînes complètes |
| Lecture du transcript, découpage en tours | 7 | Usage exact (701/701 identiques aux réponses) ; lignes hors contexte mal classées |
| Modèle « une boucle = une requête » | 7 | Juste ; requêtes annexes invisibles sans corps de requêtes |
| Attribution exacte | 6 | Mécanique saine ; fausse après compaction |
| Isolation de l'appel modèle | 6 | Outils et MCP coupés ; style de sortie et plugins chargés |
| Caches | 5 | Pas de hash de contenu, index de source instable |
| Tailles et tokens estimés | 5 | Médiane juste (0,99), 20 % des requêtes gonflées par les images |
| Dashboard | 5 | Requêtes annexes absentes, deux définitions du « retry » |
| Compaction disque des corps | 5 | Non vérifiée sur données ; pertes à la lecture du code |
| Desktop, import claude.ai | 5 | 16/16 sessions Desktop lues ; import non testé |
| Liens : résumé envoyé au modèle | 4 | 44 % des résultats tronqués, réflexion absente |
| Liens : prompt et schéma | 4 | Verdict contrefactuel, contexte jugé par citation |
| Résistance aux évolutions | 4 | Format interne non documenté, aucune couche d'adaptation |
| Liens : post-traitement | 3 | 0 verdict corrigé sur 151 ; citations validées sur l'habillage |
| Juge : sélection des extraits | 2 | Lexicale ; échoue sur la traduction |
| Juge : vérification | 2 | 230 citations sur 233 passent ; ne prouve que l'existence |
| Évaluation des analyses | 1 | Aucun jeu étiqueté |

## Faits établis sur Claude Code (à connaître avant de coder)

Sources : documentation officielle, sauf mention « observé ».

- **Format du transcript** : interne et instable (« scripts that parse these files directly can break on any release »). Voie supportée : Agent SDK `listSessions`, `getSessionMessages`, `listSubagents`, `getSubagentMessages`. `getSessionMessages` renvoie la chaîne après compaction.
- **Requêtes dans le transcript** : depuis la 2.1.300, le transcript enregistre le prompt système, les outils et les paramètres de chaque requête. Observé :
  - `api-request` : `id`, `querySource`, `params`, `thread`, `cacheControl`, `shapeHash`, `base`, `keep`, `tail`, `requestDigest`.
  - `api-request-shape` : `shape.system` (blocs) et `shape.tools` (définitions complètes), par `shapeHash`.
  - `api-request-blob` : un message par `hash` (sha256 du JSON à clés triées).
  - Chaque ligne `assistant` porte `requestRef` = `api-request.id` (22 422 sur 22 422 résolues, fil principal et sous-agents).
  - Messages logiques d'une requête = `base[:keep] + tail`. `base` est l'`id` de la requête précédente. Un hash de `tail` sans blob correspond à une ligne `user`/`assistant` du transcript lui-même (61 % via blobs, 37 % via lignes, 1,3 % non résolus).
  - `shape.tools` identique au corps de requête 84/84 ; `shape.system` identique 75/84 après retrait du bloc d'en-tête de facturation et de `cache_control`. *(Contredit par la mesure de l'étape 3 sur 1 815 requêtes : outils identiques 1 168/1 815, voir « Constats ajoutés ».)*
  - Limites : 840 requêtes sur 873 ont un `tail` entièrement résolu, 451 sur 873 une chaîne entière. Aucune ligne pour les requêtes annexes (`compact`, `away_summary`, `prompt_suggestion`, `agent_summary`, `web_fetch_apply`). Aucune dans les sessions Desktop (versions ≤ 2.1.219).
- **Threads** (bêta `message-threads-2026-08-12`, documentée) : `thread: {type: "create"}` puis `{type: "continue", previous_message_id}` ; une continuation n'envoie que les nouveaux messages, sans `system` ni `tools`. Après `thread_not_found`, un rejeu complet apparaît.
- **Messages `system` en cours de conversation** (documentés) : blocs `text`, `tool_addition`, `tool_removal`. L'ensemble d'outils effectif = outils initiaux + ces blocs.
- **Outils différés** : envoyés dans `tools` avec `defer_loading`, absents du contexte tant qu'un `tool_addition` ne les fait pas apparaître. Observé : 1,3 % des octets d'outils, sans effet mesurable sur l'estimation.
- **Réflexion** : `display: "omitted"` par défaut sur les modèles actuels (texte vide, signature seule) ; facturée et gardée dans le contexte des tours suivants. Mesure : `usage.output_tokens_details.thinking_tokens`. Observé : réflexion vide dans environ 90 % des étapes.
- **Usage** : taille du contexte = `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`. `cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens` distinguent les écritures. `iterations[]` est à sommer quand il a plusieurs entrées (toujours 1 ici).
- **Cache dans Claude Code** : 1 h pour le fil principal sur abonnement, 5 min pour sous-agents, compaction et titres. Invalidé par changement de modèle, d'effort (selon modèle), compaction, changement d'outils sans recherche d'outils.
- **Compaction** : ligne `system` / `compact_boundary` avec `compactMetadata {trigger, preTokens}`. Les messages d'origine restent dans le fichier. Observé : les tours d'avant la frontière ont `parentUuid: null` et `logicalParentUuid` renseigné. Seuil par défaut autour de 400k tokens sur les modèles 1M. Après compaction, Claude Code réinjecte CLAUDE.md, mémoire, liste des skills et jusqu'à cinq fichiers récents : ce ne sont pas des lectures demandées par le modèle.
- **Édition de contexte côté serveur** : `context_management.edits` ; la réponse donne `context_management.applied_edits`. Observé : `clear_thinking` en `keep: "all"`, rien n'est effacé aujourd'hui.
- **Gros résultats d'outils** : déversés dans `<session>/tool-results/` avec un aperçu ; le modèle n'a vu que l'aperçu.
- **Sous-agents** : `subagents/agent-<id>.jsonl` et `agent-<id>.meta.json` (`agentType`, `description`, `toolUseId`, `model`, `spawnDepth`, `finished`). Avec `SubagentHandback`, le rapport est l'argument de cet outil, pas le dernier texte.
- **`claude -p`** :
  - `--bare` coupe hooks, skills, MCP, mémoire et CLAUDE.md, mais ne lit jamais les identifiants OAuth : inutilisable avec le compte connecté.
  - `--safe-mode` désactive les personnalisations (CLAUDE.md, skills, plugins, hooks, MCP, styles de sortie) et reste compatible avec le compte connecté.
  - `--max-turns` n'apparaît plus dans `claude --help` (2.1.337).
  - `--json-schema` passe par un outil `StructuredOutput` ; `subtype: success` ne garantit pas la présence de `structured_output`.
  - `--tools ""` n'affecte pas les outils MCP.
- **Desktop** : les sessions de l'onglet Code sont des sessions CLI dans `~/.claude/projects`. `local-agent-mode-sessions/` n'est documenté que pour les déploiements tiers. Le schéma de l'export claude.ai n'est pas publié.
- **Recommandations d'Anthropic pour un juge** : citation d'abord, sortie « Unknown » possible, modèle différent de celui évalué, calibration sur étiquettes humaines, cohérence sur plusieurs exécutions. Ne pas mettre de champ de raisonnement dans le schéma.

### Sources

Pages lues le 6 décembre 2026. Bases : `code.claude.com/docs/en/` (CC), `platform.claude.com/docs/en/` (P).

| Sujet | Page |
|---|---|
| `OTEL_LOG_RAW_API_BODIES`, `index.jsonl`, événements et attributs OTel | CC `monitoring-usage` |
| Emplacement et statut du transcript, `/rewind`, reprise après compaction | CC `sessions`, `checkpointing`, `claude-directory` |
| Lecture supportée des sessions | CC `agent-sdk/typescript`, `agent-sdk/sessions` |
| Hooks (`InstructionsLoaded`, `PreCompact`, `PostCompact`, `SubagentStop`) | CC `hooks` |
| Chargement du contexte, seuils de compaction, ce qui survit | CC `context-window`, `memory`, `skills`, `mcp` |
| Cache dans Claude Code (durées, invalidations) | CC `prompt-caching`, `costs` |
| `claude -p`, `--bare`, `--json-schema`, JSON de résultat | CC `headless`, `cli-reference` |
| Sous-agents, équipes, sessions d'arrière-plan | CC `sub-agents` |
| Desktop, onglet Code | CC `desktop` |
| Objet `usage`, cache, comptage de tokens | P `api/messages/create`, `build-with-claude/prompt-caching` |
| Réflexion (`display`, signature, facturation) | P `build-with-claude/thinking` |
| Threads | P `build-with-claude/message-threads` |
| Messages `system` en cours de conversation, `tool_addition`, `tool_removal` | P `build-with-claude/mid-conversation-system-messages` |
| Conception d'un juge | P `test-and-evaluate/develop-tests`, `test-and-evaluate/strengthen-guardrails/reduce-hallucinations`, `build-with-claude/citations`, `build-with-claude/structured-outputs` |
| Changements de version | `github.com/anthropics/claude-code` `CHANGELOG.md` (2.1.274, 2.1.286, 2.1.300, 2.1.307, 2.1.333) |
| Cowork, stockage local (déploiements tiers) | `claude.com/docs/cowork/3p/data-storage` |

Non documenté, donc observé seulement : `parentUuid`, `logicalParentUuid`, `leafUuid`, `isCompactSummary`, les lignes `api-request*` au-delà de leur mention au changelog, `agent-*.meta.json`, le chemin `local-agent-mode-sessions` de l'application grand public, le schéma de l'export claude.ai.

## Défauts confirmés

Chaque défaut porte un identifiant repris dans le plan.

### Lecture et attribution

- **D1 — Lignes `system` hors contexte traitées comme contexte.** `server.js:526-532` transforme toute ligne `system` en étape de contexte. Elles deviennent des sources (`attribution.js:257`), des extraits du juge (`judge.js:74` ne les exclut pas, `attachmentType` est nul) et des étapes avec verdict (`flow.js:191`). La page les affiche sous « System context ». Mesure : 172 lignes sur 200 sessions (101 `turn_duration`, 45 `away_summary`, 24 `api_error`). Le texte d'`away_summary` n'apparaît dans aucune des 32 requêtes suivantes. `local_command` : non tranché (5 lignes, aucune avec corps de requêtes).
- **D2 — Compaction non modélisée.** `attribution.js` (`usable` : `S.order < T.order`), `judge.js` (`selectChunks` : `S.line < step.line`) et `flow.js` (`priorItems`) gardent les sources d'avant la frontière. Mesure sur la seule session compactée : 24 passages d'arguments sur 71 pointent vers des sources absentes des 10 requêtes suivantes ; 54 éléments sur 57 de `priorItems` viennent d'avant la frontière. Les réponses ne sont pas touchées (0 sur 7).
- **D3 — Le résumé de compaction perd contre les sources disparues.** Il est `static`, donc classé derrière les résultats plus anciens (`attribution.js:124`, `257`). Pour 16 des 24 passages, le fragment est dans le résumé.
- **D4 — Étiquettes fausses.** `task-notification` → « Local command output » (`server.js:270`, `466`) ; messages `origin.kind: "peer"` → « System reminder » (`server.js:461-466`) ; « [Request interrupted by user] » devient une entrée (`server.js:271`, 2 cas sur 278).
- **D5 — Réponse d'erreur jugeable.** Un texte `isApiErrorMessage` ou `<synthetic>` après le dernier appel d'outil est marqué `final` (`server.js:485`, `551`). Aucun cas dans 200 sessions.

### Tailles (corps de requêtes)

- **D6 — Images comptées comme du texte.** Les blocs image et document en base64 sont estimés à 3 octets par token (`raw.js:63`, `198-218` ; `index.html:602`). 280 requêtes sur 1 429 dépassent 5 octets par token ; au 90ᵉ centile l'estimation vaut 7,2 fois le réel.
- **D7 — En-tête de facturation cumulé.** Chaque continuation porte un `system` réduit à l'en-tête (environ 259 octets) ; `effectiveOf` l'ajoute au « System prompt » à chaque maillon (`raw.js:280`).
- **D8 — Outils comptés deux fois.** Quand une continuation renvoie `tools`, `sizes.tools` additionne la base et l'envoi alors que `toolSizes` remplace (`raw.js:280-282`). 9 requêtes.
- **D9 — `tool_removal` non traité** dans `computeParts`, `contextChain`, `sentContentOf`.

### Juge

- **D10 — Sélection lexicale.** `selectChunks` score le recouvrement de mots entre la réponse entière et chaque extrait, et écarte les scores nuls (`judge.js:100`). Une réponse française tirée d'une source anglaise reçoit 0 extrait et ressort `origin: "model"`, confiance haute. 21 appels sur 22 saturent le budget de 60 000 caractères ; 0 phrase sur 319 a la relation « translation ».
- **D11 — « Vérifié » ne prouve que l'existence.** `locate` accepte une citation de 2 jetons (`judge.js:173`) : « of the » valide une phrase qui contredit sa source. 22 citations sur 233 font moins de 5 jetons ; 230 sur 233 passent.
- **D12 — Pas d'abstention.** Origine binaire `context|model` (`judge.js:125-129`), un seul extrait par phrase même pour « summary ». Haiku utilise « low » comme abstention (41 des 86 passages `model`), mais la page les range en « connaissance propre ».
- **D13 — Identifiant d'extrait inventé → « connaissance propre ».** `judge.js:276`, `286` : `origin: "context"` avec un extrait inconnu donne `src = -1` à la confiance du juge.
- **D14 — Le cache stocke un index de source.** `sp.src` est l'index dans le registre, et la clé ignore le registre (`judge.js:242`). Avec une entrée de plus, un passage glisse de « Tool description · Bash » vers « User entry 2 ».
- **D15 — Le seuil de 0,6 masque des affirmations.** `judge.js:263` : dans « `long/path.ts` est obsolète et dangereux », le chemin couvre 60 %, la phrase n'est jamais jugée et paraît sourcée.
- **D16 — Extraits sans chevauchement.** Une citation à cheval sur la limite de 1 200 caractères ne peut pas être vérifiée.
- **D17 — Troncature silencieuse.** `MAX_SENTENCES = 60` : `judged` ne distingue pas la troncature du saut par couverture.

### Liens

- **D18 — « unused » sur du contexte.** Le prompt demande un verdict pour chaque élément de contexte (`flow.js:164`, `191`), tronqué à 500 caractères. Les 83 verdicts « unused » en cache portent tous sur du contexte (style de sortie 25, outils différés 21). Une consigne suivie sans être citée est déclarée inutilisée.
- **D19 — Citations validées sur l'habillage.** `resolve` cherche la citation dans `src.body`, qui contient `arguments: …` et `result (N characters):` (`flow.js:185`, `287`). 18 liens d'outil « vérifiés » sur 70 ont leur citation dans les arguments ou l'en-tête. Un tel lien fait passer `no_effect` à `served`.
- **D20 — Appel frère accepté comme source.** `resolve` ne contrôle que la position dans la liste (`flow.js:286`) : un appel peut dépendre du résultat d'un appel du même message. 1 lien sur 29 en cache.
- **D21 — Déduplication sur la première citation.** `flow.js:289` : première non vérifiée, seconde vérifiée → lien « low ».
- **D22 — Liens manqués dans les gros résultats.** Résultats tronqués à 400–2 500 caractères, 75 % début, 25 % fin (`flow.js:43-48`, `178`). 17 résultats sur 39 tronqués. Le modèle ne cite que ce qu'il voit : le défaut est invisible (liens absents), pas « unproven ».
- **D23 — Le post-traitement ne corrige rien.** 0 verdict réécrit sur 151 : les règles mesurent la cohérence du modèle avec lui-même. `crossResolve` écrit « quote verified » pour une correspondance partielle (`flow.js:344`).
- **D24 — `no_effect` est un contrefactuel** (`flow.js:160`, `164`) qu'un transcript ne peut pas établir.
- **D25 — `served` conservé sur de simples mots partagés** (`flow.js:309`). 1 verdict sur 41.

### Caches

- **D26 — Clé de liens sans hash de contenu.** `flow.js:249-251` : `[chatKey, turn.index, model, VERSION]`. Les identifiants d'étape sont des numéros de séquence de session (`attribution.js:255`) ; des lignes de métadonnées Desktop en tête (`server.js:700`, `729`) ou un réimport claude.ai les décalent, et les verdicts tombent sur d'autres étapes.
- **D27 — Clés sur l'alias du modèle** (« haiku », « opus »), versions de prompt incrémentées à la main.
- **D28 — Empreintes incomplètes.** L'empreinte de session ignore les fichiers de sous-agents et les métadonnées Desktop (`server.js:712`, `stats.js:156`) ; `rawMemo` n'utilise que l'empreinte du transcript (`stats.js:397`). 1 session sur 5 avec sous-agents a un fichier de sous-agent plus récent que son transcript.

### Dashboard

- **D29 — Deux définitions du « retry »** : `flow.js:93` (même outil dans les 3 appels suivants du tour) et `stats.js:236` (appel suivant). 32 contre 30.
- **D30 — Requêtes annexes absentes des totaux.** 10 % des tokens de contexte et 32 % des tokens de sortie.
- **D31 — Relecture après compaction comptée comme gaspillage** (`stats.js:226-234`).

### Compaction disque

- **D32 — Valeurs perdues.** `safeguards`, `diagnostics`, `fallbacks` ne sont pas dans `SETTING_KEYS` (`raw.js:59`) ; seuls leurs noms sont gardés (`raw.js:526`) et `verifyCompacted` ne le voit pas (`raw.js:548-555`).
- **D33 — Historique des racines de thread perdu.** `keepAll` ne vaut que pour `continue` (`raw.js:514`) : une requête `thread.type: "create"` ne garde que son dernier message, y compris la racine d'après compaction qui porte le résumé. Lecture du code seulement.

### Champs ignorés et documentation

- **D34 — Champs disponibles et non lus** : `message.stop_reason`, `usage.output_tokens_details.thinking_tokens`, `usage.cache_creation.*`, `requestedModel`, `effort`, `perTurnEffort`, `thinkingDisplay`, lignes `cost-state`, `agent-*.meta.json`, dossier `tool-results/`, `diagnostics.cache_miss_reason`, `context_management.applied_edits`, `stop_details` des réponses.
- **D35 — README et bandeau périmés.** « The transcript contains neither the exact system prompt nor the tool descriptions » est faux depuis la 2.1.300. « 58 steps out of 60 » est un accord entre deux exécutions.
- **D36 — `claude-code-sessions/`** (métadonnées de l'onglet Code de Desktop) n'est pas lu (`server.js:79`).

## Constats retirés

- **Branches abandonnées** : 0 sur 1 159 sessions. Tous les nœuds à plusieurs enfants sont des appels parallèles. Tout futur détecteur doit suivre `logicalParentUuid` et traiter les résultats frères comme vivants.
- **Poids des outils différés** : négligeable (voir plus haut).
- **`prompt_snapshot`** : bien lu via `systemPrompt[]`, à 49–57 caractères du prompt réel.
- **Lignes `isMeta`** : aucune n'est un corps de skill.
- **Biais vers « unproven »** des résultats tronqués : non observé (56 liens vérifiés, 0 non vérifié vers des sources tronquées).

## Constats ajoutés pendant les correctifs

- **Compaction : segment préservé** (mesuré le 6 décembre sur la seule session compactée, ligne 1 575 sur 1 701). `compactMetadata` porte `preservedSegment {headUuid, anchorUuid, tailUuid}` et `preservedMessages {anchorUuid, uuids, allUuids}` : 5 messages d'avant la frontière (lignes 1 553 à 1 557) restent dans le contexte après le résumé. Une source d'avant la frontière reste donc éligible si sa ligne est préservée. Contrat : `liveTo` (server.js, `build`) et `eligible` (attribution.js).
- **Compaction : contexte réenregistré.** Après la frontière, Claude Code réécrit dans le transcript les pièces jointes permanentes (`instructions`, `skill_listing`, `mcp_instructions_delta`, `deferred_tools_delta`, `agent_listing_delta`, `environment`, `output_style_instructions`, `prompt_snapshot`…) et les fichiers réinjectés (`compact_file_reference`, `file`). L'exception « contexte permanent réinjecté » du changement 2 n'est donc nécessaire que pour les métadonnées Desktop (ligne 0), marquées `permanent`.
- **Nuance sur « les tours d'avant la frontière ont `parentUuid: null` »** : mesuré, c'est la ligne `compact_boundary` elle-même qui a `parentUuid: null` et `logicalParentUuid` renseigné ; 1 seule ligne sur 1 574 avant la frontière a `parentUuid: null`.
- **Sous-types `system` sur toutes les sessions présentes** (962 fichiers) : `turn_duration` 457, `away_summary` 166, `api_error` 116, `local_command` 7, `informational` 1, `bridge_status` 1, `compact_boundary` 1. Aucun sous-type inconnu aujourd'hui ; un sous-type inconnu devient une étape de journal marquée `unknown` et comptée.

- **D4 précisé** (toutes les sessions présentes) : les lignes `user` d'un autre agent sont `isMeta` et tombent dans la branche hors entrée : `origin.kind` `peer` 54, `coordinator` 11 et `task-notification` 58 sont affichées « System reminder » ; 110 `task-notification` non méta sont affichées « Local command output ».
- **D25 tranché** : une reprise exacte d'identifiant ou de phrase (chemin recopié) est un vrai lien et conserve `served` ; un seul mot partagé (attribution `token`) ne suffit pas.
- **D10 plus étroit que décrit** : sur le code initial, la saturation du budget n'écarte la vraie source que si le budget est rempli exactement par des extraits mieux notés (`selectChunks` fait `continue`, pas `break`). L'échec sur la traduction (0 extrait) est, lui, reproduit tel quel.

- **Essai réel du changement 15** (6 décembre, un appel sur Haiku, accord de l'utilisateur) : `claude -p --model haiku --output-format json --safe-mode --tools "" --disallowedTools "mcp__*" --json-schema …` renvoie `subtype: success`, `structured_output` présent, `num_turns: 2`. Le modèle résolu est la clé de `modelUsage` (`claude-haiku-5-5`).

- **Relecture de l'étape 1** (sous-agent indépendant) :
  - Corrigé : les sources issues des corps de requêtes (prompt système exact, descriptions d'outils) étaient dédoublonnées sur toute la session et devenaient inéligibles après une compaction. Elles le sont maintenant par époque, et la première requête de chaque époque d'une entrée est lue.
  - Corrigé : une compaction en milieu d'entrée (cas de la seule session compactée, frontière dans l'entrée 16) laissait citer des éléments d'entrées antérieures disparus. Test RV-01.
  - Corrigé : des corps compactés avant ce changement (format de parts v1, historique tronqué) auraient été recalculés à tort. Ils sont gardés tels quels et marqués `legacy`, médias non mesurés.
  - D25 resserré : seule une reprise d'identifiant ou une phrase longue (confiance haute) garde `served`.
  - **D27 partiel, assumé** : les clés de cache gardent l'alias (`haiku`, `opus`), car la lecture doit trouver le fichier avant tout appel et seule la réponse donne le modèle résolu. Le modèle résolu est stocké dans l'entrée et peut être affiché. Une bascule d'alias vers un nouveau modèle réutilise donc les anciens avis, signalés par leur modèle résolu.
  - Non corrigé, noté : un chemin seul (`foo/bar/baz.ts:12`) fait 5 jetons et 3 mots de contenu, donc il passe la règle de citation du juge ; le résumé de compaction passe devant un résultat identique produit après la frontière dans la même entrée ; `tools/verify.js` contrôle l'éligibilité avec la même fonction `eligible` que le code ; un avis du juge est perdu dès que les extraits qui précèdent la réponse changent (pas de repli).

- **D22 surévalué** (mesure de l'étape 2 sur la session encore en cache) : sur les « 17 résultats sur 39 tronqués », seuls 6 résultats sont réellement coupés. Les 11 autres sont des appels dont les **arguments** longs (Write/Edit, coupés à 800 caractères) portent le marqueur que `m-flow3.js` prenait pour une troncature du résultat. Le défaut est réel : sur les 6, 10 identifiants repris par une étape suivante manquaient au résumé (3 résultats), 0 après le changement 12.

- **Changement 15, reste non vérifié** : l'essai réel n'a pas combiné `--safe-mode` avec les autres options que `spawnModel` passe (`--system-prompt`, `--strict-mcp-config`, `--mcp-config`, `--disable-slash-commands`, `--no-session-persistence`). Si l'une est incompatible, l'appel échoue franchement (pas de `structured_output` → erreur), il ne produit pas d'avis faux. *Vérifié ensuite (appel réel approuvé, 2026-12-06) : un appel par `spawnModel` lui-même, options inchangées, modèle `haiku` : `subtype` success, `structured_output` conforme au schéma, modèle résolu `claude-haiku-5-5`.*

- **Relecture de l'étape 2** (sous-agent indépendant) :
  - Corrigé : la sélection du juge dédoublonnait les extraits en ignorant tous les nombres ; deux sorties de tests ne différant que par leurs compteurs n'étaient envoyées qu'une fois. Seule la marge de numéros de ligne d'une lecture de fichier est maintenant ignorée. Test RV2-01.
  - Corrigé (outil d'évaluation) : en-tête `Host` contrôlé ; les cas plantés ne se disent plus « vrais par construction » ; les verdicts remplis par calcul sont exclus de la justesse du modèle.
  - Noté, non corrigé : si l'appel d'implication échoue, la réponse d'attribution déjà payée n'est pas mise en cache ; dans un « summary », un identifiant d'extrait inventé à côté d'identifiants valides est ignoré sans trace, et `verified` est gardé quand une source secondaire disparaît ; `redundant` calculé peut viser un appel d'une entrée précédente que le modèle n'a pas vu ; les nombres de 3 chiffres comptent comme identifiants pour l'extrait des résultats.
  - Nouveaux schémas (`chunks` en tableau, schéma d'implication) exécutés seulement sur le stub.

- **Requêtes du transcript contre corps de requêtes** (étape 3, 1 815 requêtes ayant les deux) : prompt système identique 1 815/1 815 ; **outils identiques 1 168/1 815 seulement**, ce qui contredit « `shape.tools` identique au corps de requête 84/84 » ci-dessus. Pour 1 118 définitions d'outils MCP ajoutés en cours de conversation, le journal des corps remplace le sous-schéma `items` par `"[account memory text not recorded]"` ; le transcript a le schéma complet. 111 outils manquent aussi aux chaînes de corps (ajoutés avant le début de la journalisation). Le transcript est donc préféré quand les deux existent, **à condition que sa chaîne de messages soit entière** (relecture de l'étape 3 : une chaîne cassée ou un hash non résolu peut cacher un `tool_addition`). Sinon le corps, s'il existe, reste la source, et la requête n'est pas dite exacte.

- **Relecture de l'étape 3** (sous-agent indépendant) :
  - Corrigé : une requête sans ligne `api-request-shape` était marquée enregistrée, et sa source issue du corps était jetée sans remplaçant. Elle reste maintenant servie par son corps et comptée `shapeMissing`. Test RV3-06.
  - Corrigé : transcript préféré même avec une chaîne incomplète (voir ci-dessus). Test RV3-05.
  - Corrigé : les lignes parsées du transcript et des sous-agents restaient en mémoire, tenues par le cache de 4 sessions. Seuls les hashes des messages sont gardés. Le prompt système et la table des outils ne sont plus construits pour chaque appel, seulement pour les requêtes qui donnent des sources. Test RV3-07.
  - Corrigé : `/api/request` servi depuis le transcript recopiait `params` tel quel ; `metadata` est exclu. Test RV3-09.
  - Corrigé : un corps non rattaché du fil principal ou d'un sous-agent (`repl_main_thread`, `agent:*`) n'est plus compté comme requête annexe (`unmatchedMain`). Test RV3-08. Aucun cas de ce genre dans les données actuelles.
  - Corrigé : `appliedEdits` vide n'est plus stocké.
  - À la charge de la page : ouvrir une source `via: 'transcript'` depuis le transcript (`/api/request?req=…&id=…`), même quand un corps existe, puisque ses positions portent sur le texte du transcript ; et corriger D35 dans le README et le bandeau.
  - Noté, non corrigé : un titre Desktop remplace un `custom-title` posé dans le CLI ; `transcriptUnavailable` ignore les fichiers de métadonnées sans UUID ; `keep === 0` avec un `base` absent compte comme chaîne cassée ; un sous-agent rattaché par `meta.toolUseId` peut l'être une seconde fois par un `agentId` explicite (sans effet sur les totaux, les stats dédoublonnent).
- **Couverture des requêtes du transcript** (913 sessions) : fil principal 5 140/5 356 requêtes avec prompt système et outils exacts sans corps (les 216 restantes : Desktop et versions < 2.1.300), sous-agents 4 692/4 692 ; `tail` entièrement résolu 4 661/5 140 ; chaîne entière 2 028/5 140 (un hash non résolu se propage). Aucun type de ligne ou de bloc inconnu. 97 résultats déversés dans `tool-results/` ; 75/75 sous-agents ont leur `meta.json`.
- **Changement 17, contrôle croisé Agent SDK non ajouté** (ce serait une dépendance) : il faudrait `@anthropic-ai/claude-agent-sdk` (`getSessionMessages`, `listSubagents`, `getSubagentMessages`) dans un script lancé à la main, hors de `src/`, SDK installé hors du dépôt, comparant par version de Claude Code les uuids et l'ordre des messages, l'appariement `tool_use`/`tool_result`, la chaîne après compaction contre `liveTo`, et la liste des sous-agents ; sortie en compteurs d'écarts.
- **Changement 19, coût** : garder les valeurs hors `SETTING_KEYS` et tout l'historique des requêtes `create` porte la taille estimée après compaction de 73 à 168 Mo sur 351 Mo de corps (D33 : environ 73 Mo, 95 requêtes `create` portant 5 425 messages).
- **Changement 20** : une seule définition du retry (fenêtre de 3 appels, celle des liens) ; le dashboard en compte 38 au lieu de 32 sur les 200 sessions récentes. Requêtes annexes : 14,4 % du contexte et 42,8 % de la sortie des sessions qui ont des corps ; 185 sessions sur 200 n'en ont pas, et le dashboard le dit. `claude-code-sessions/` : 1 fichier, non rattachable (`transcriptUnavailable`).

## Plan de changements

### Étape 1 — Corriger ce qui est faux

1. **(D1)** Classer les lignes `system` : `turn_duration`, `api_error`, `away_summary`, `informational`, `bridge_status`, `compact_boundary` deviennent des étapes de journal, hors sources, hors juge, hors verdicts. Laisser `local_command` en contexte tant que ce n'est pas tranché.
2. **(D2, D3, D31)** Modéliser la compaction : repérer `compact_boundary` ; une source d'avant la frontière n'est plus éligible pour une cible d'après, sauf le contexte permanent réinjecté ; le résumé devient la source prioritaire ; `priorItems` s'arrête à la frontière ; une relecture après compaction n'est pas un gaspillage.
3. **(D18, D24)** Retirer les éléments de contexte de l'ensemble des verdicts ; afficher « non évaluable ». Renommer `no_effect` en « pas d'usage observé ensuite ».
4. **(D19, D20, D21, D25)** Dans `resolve` : vérifier la citation contre le résultat complet seul ; refuser une source dont `resultLine` n'est pas antérieure à la ligne de l'étape ; garder la meilleure citation par source ; ne plus conserver `served` sur de simples mots partagés.
5. **(D11, D12, D13, D15, D17)** Dans le juge : origine `unknown` au schéma ; citation d'au moins 5 jetons dont 3 mots de contenu ; extrait inconnu → `unknown` ; ne sauter une phrase que si son reste non couvert a moins de 2 mots de contenu ; signaler la troncature.
6. **(D6, D7, D8, D9)** Dans `raw.js` : compter images et documents à part (pas d'estimation en tokens à partir du base64) ; ignorer l'en-tête de facturation dans le cumul ; remplacer et non additionner les outils renvoyés ; traiter `tool_removal`.
7. **(D14, D26, D27, D28)** Caches : stocker l'identifiant de source (`sid`, `part`) et non l'index ; clés avec hash du contenu de l'entrée, hash du prompt et du schéma, modèle résolu ; empreintes incluant sous-agents et métadonnées Desktop.
8. **(D4, D5)** Étiquettes : `task-notification` et messages d'un autre agent sous leur vrai nom ; « [Request interrupted by user] » n'ouvre pas d'entrée ; un texte d'erreur d'API n'est pas une réponse finale.
9. **(D23, D35)** Libellés :
   - « Model's own knowledge or synthesis » → « aucune source parmi les N extraits montrés au juge (sur M candidats) » ;
   - « verified » → « citation présente dans l'extrait cité » ;
   - « cited later…, quote verified » → ajouter « (partial match) » quand la confiance est moyenne ;
   - README : « 58 sur 60 » → « accord entre deux exécutions ; justesse non mesurée ».

### Étape 2 — Rendre les analyses par modèle dignes de confiance

10. **(D10, D16)** Réécrire `selectChunks` : sélection par phrase (k meilleurs extraits chacune, places garanties, puis remplissage) ; score sur des jetons indépendants de la langue (nombres, identifiants, chemins, 4-grammes de caractères) ; résultats d'outils du tour toujours inclus ; chevauchement de 200 caractères ; retour `{candidates, sent}` pour afficher la couverture.
11. **(D11)** Seconde passe d'implication sur (phrase, extrait cité) : `supports | partially | contradicts | unrelated`. « Vérifié » = citation localisée et `supports`. Autoriser jusqu'à 3 extraits pour « summary ».
12. **(D22)** Résumé des liens : remplacer la coupe début/fin par le début plus les lignes qui partagent des identifiants avec les étapes suivantes.
13. **(D23)** Calculer sans modèle : impasse candidate (`isError`, résultat vide), redondant (hash), action (outils d'édition).
14. Jeu étiqueté à la main, en aveugle : environ 150 phrases et 100 étapes tirées de sessions réelles, avec traductions, citations contredites et dépendances en milieu de résultat plantées. Mesures : rappel de la sélection au budget, précision et rappel par origine, justesse de l'implication, taux d'abstention, kappa avec l'humain, cohérence sur 3 exécutions. Un second modèle sert de signal de désaccord, pas de vérité.
15. Appel modèle (`judge.js` `spawnModel`) : ajouter `--safe-mode` ; retirer `--max-turns` ; exiger `structured_output` même en `success` ; ajouter `--disallowedTools "mcp__*"`. Vérifier par un essai que `--tools ""` n'empêche pas `--json-schema`.

### Étape 3 — Tenir dans la durée

16. **(D35)** Lire `api-request`, `api-request-shape`, `api-request-blob` et `requestRef` : prompt système exact et définitions d'outils disponibles sans `OTEL_LOG_RAW_API_BODIES` pour le fil principal et les sous-agents. Les corps de requêtes restent nécessaires pour les requêtes annexes et les sessions Desktop. Corriger README et bandeau orange.
17. Isoler la lecture du format dans une couche versionnée : registre des types de lignes et de blocs connus, inconnus comptés par version de Claude Code et affichés ; contrôle croisé optionnel avec `getSessionMessages` de l'Agent SDK.
18. **(D34)** Lire `stop_reason`, `thinking_tokens`, écritures de cache 5 min / 1 h, `requestedModel`, `effort`, `agent-*.meta.json`, `diagnostics.cache_miss_reason`, `applied_edits`. Signaler un résultat déversé dans `tool-results/`.
19. **(D32, D33)** Compaction disque : conserver les valeurs de `safeguards`, `diagnostics`, `fallbacks` ; garder tous les messages d'une requête `thread.type: "create"` ; étendre `verifyCompacted` aux clés hors `SETTING_KEYS`.
20. **(D29, D30, D36)** Une seule définition du « retry » ; requêtes annexes dans les totaux quand les corps existent, sinon le dire ; lire `claude-code-sessions/`.

## Conventions du projet à respecter

- Après tout changement dans `src/` : `node build.js`, puis `node tools/verify.js`.
- Tout changement de prompt, de schéma ou de format de cache : incrémenter la version du cache concerné, sans migration.
- Interface en anglais, sans texte explicatif superflu ni montants en dollars ; couleurs = catégories existantes.
- Aucune dépendance.

## Hors audit

Le dépôt contenait un dossier `undefined/` avec quatre profils Chrome (cookies, identifiants enregistrés), créé le 2 décembre par un script dont le chemin de profil valait `undefined`. Il a été supprimé le 6 décembre ; le script fautif n'a pas été identifié et peut le recréer.
