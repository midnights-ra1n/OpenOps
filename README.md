# OpenOps

Plateforme perso pour déployer des playbooks Ansible et suivre ce qui a été déployé sur chaque hôte. Interface claire, typo Archivo + JetBrains Mono ; le jaune ne sert qu'au lancement et à ce qui tourne.

- `server/` : serveur **Rust** (API JSON, exécutions, SQLite), un seul binaire qui embarque l'interface.
- `server/src/openops_events.py` : plugin **Python** pour Ansible, qui remonte chaque étape (play, tâche, résultat par hôte) au serveur.
- `web/` : interface **React + TypeScript** (Vite).
- `packaging/` + `.github/workflows/packages.yml` : paquets `.deb` et `.rpm`, qui installent Ansible d'office.

## Installer sur un serveur

Télécharge le paquet de la [dernière release](../../releases) (ou l'artefact « paquets » d'un run de la CI) :

```sh
sudo apt install ./openops_*.deb        # Debian 12+, Ubuntu 22.04+
sudo dnf install ./openops-*.rpm        # RHEL, AlmaLinux, Rocky 8, 9 et 10
```

Le paquet installe `ansible-core`, `git` et le client SSH, crée l'utilisateur système `openops` (données dans `/var/lib/openops`), lui génère une clé SSH et démarre le service `openops`. Journal : `journalctl -u openops`, ou la page **Activité**.

OpenOps écoute sur `0.0.0.0:8077` : <http://IP-du-serveur:8077>. Le paquet ouvre le port dans firewalld ou ufw s'ils sont actifs, et le referme à la désinstallation. Port et adresse d'écoute se règlent dans `/etc/openops/openops.env` (`OPENOPS_HOST=127.0.0.1` pour revenir à un accès par tunnel SSH : `ssh -L 8077:127.0.0.1:8077 serveur`). L'interface s'ouvre par adresse IP ou `localhost`, pas par nom DNS.

Connexion avec un compte Linux du serveur (identifiant et mot de passe, vérifiés par PAM) : `root` ou membre de `sudo`, `wheel` ou `admin`. La vérification passe par `openops-auth.socket`, un petit service root qui ne fait que ça (le serveur, lui, tourne sous `openops`). Pile PAM : `/etc/pam.d/openops`. Les sessions durent 7 jours et sont perdues au redémarrage du service.

Pour qu'Ansible entre sur tes hôtes, autorise la clé affichée dans **Environnement** (`~/.ssh/authorized_keys` de l'utilisateur de déploiement), ou fais un premier déploiement avec le mot de passe SSH (étape Options). Une source « dossier local » doit être lisible par l'utilisateur `openops`.

## Développer

```sh
cd web && npm ci && npm run build && cd ..          # interface, embarquée à la compilation
cargo run --manifest-path server/Cargo.toml         # http://127.0.0.1:8077, données dans ./data
cd web && npm run dev                               # option : interface à chaud sur :5173, API relayée vers :8077
cargo test --manifest-path server/Cargo.toml        # tests (les lancements réels demandent ansible-playbook)
cd web && npm test                                  # logique des étapes
```

Variables : `OPENOPS_DATA` (dossier des données, `data` par défaut), `OPENOPS_HOST` (adresse d'écoute, `0.0.0.0`), `PORT` (8077). La base SQLite de la première version Python est reprise telle quelle.

Release : chaque push sur la branche `stable` (`git push origin dev:stable`) compile, installe et teste chaque paquet sur Debian 12/13, Ubuntu 22.04/24.04, AlmaLinux 8/9/10 et Rocky 9, puis publie la release `vMAJEUR.MINEUR.N` : `MAJEUR.MINEUR` vient de `server/Cargo.toml`, `N` suit la dernière release (v0.1.0, v0.1.1…). Pour passer à v0.2.0, change la version dans `Cargo.toml`. Les autres branches produisent des paquets de test (`0.1.0~dev.N`, artefact « paquets » du run) ; le lancement manuel du workflow ajoute les tests d'installation.

## Modèle

- **Source** : un dossier local (relu au démarrage et sur « Relire »), ou un dépôt Git cloné dans `data/repos/` : HTTPS + jeton (GitHub, Forgejo) ou SSH avec la clé d'OpenOps.
- **Projet** : chaque dossier qui contient des playbooks (`playbook.yml`, `bootstrap.yml`…). OpenOps lit son README, ses `group_vars` par défaut, ses tags, les variables d'environnement qu'il lit (`lookup('env', …)`) et son `inventory.ini` (import d'hôtes en un clic).
- **Variables locales** : l'équivalent de `group_vars/all/90-local.yml`, une par projet. Au premier passage, OpenOps reprend ton `90-local.yml` existant, sinon le modèle `all.local.yml.example`.
- **Hôtes** : adresse, port, clé SSH, groupes, variables (`host_vars`). Pas d'`ansible_user` imposé : les playbooks se connectent avec leur `deploy_user`. Le test de connexion lit le système de la machine.
- **Environnement** : `NEXTDNS_ID`, `HLM_*`… enregistrés une fois, passés à `ansible-playbook`. Les valeurs ne sont jamais renvoyées au navigateur.

## Un déploiement

Le formulaire avance en 5 étapes : **Playbook → Hôtes → Variables → Options → Vérification** (récapitulatif, avertissements, commande exacte). Ensuite :

1. **Préparation** : la source est copiée dans `data/runs/<id>/src` (sans `.git`, `*-local.yml`, `inventory.ini`) : **ta source n'est jamais modifiée**. Les variables locales vont dans `group_vars/all/90-local.yml` de la copie, l'inventaire est généré à côté, le plugin d'étapes est déposé dans `callback_plugins/` (ton `ansible.cfg` n'est pas touché).
2. **Collections** (option) : `ansible-galaxy install -r requirements.yml`.
3. **Playbook** : suivi en direct, tâche par tâche, avec le résultat de chaque hôte (ok, modifié, échec, ignoré), la tâche en cours et les durées. Annulation possible. Options : tags, `--check`, `--diff`, verbosité, mots de passe SSH/sudo (fichier `0600` supprimé à la fin, jamais en base).
4. **Bilan** : récapitulatif par hôte. La copie est supprimée ; le journal brut (`log.txt`) et les étapes (`events.jsonl`) restent consultables.

## Sécurité

Écoute sur toutes les interfaces, connexion par compte Linux admin (cookie `HttpOnly`, `SameSite=Strict`, une tentative à la fois). Le trafic est en HTTP clair : mot de passe et cookie passent sans chiffrement sur le réseau ; requêtes d'autres sites refusées (contrôle de l'en-tête Host, écritures en JSON seulement). Jetons, secrets et variables sont stockés en clair dans le dossier de données (droits 700). Garde-le sur un réseau de confiance, derrière un proxy HTTPS, ou repasse à `OPENOPS_HOST=127.0.0.1`.
