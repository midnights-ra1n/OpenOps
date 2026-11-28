# OpenOps

Plateforme perso pour déployer des playbooks Ansible et suivre ce qui a été déployé sur chaque hôte. Interface claire, typo Archivo + JetBrains Mono ; le jaune ne sert qu'au lancement et à ce qui tourne.

```sh
python3 server.py              # http://127.0.0.1:8077  (PORT=… pour changer)
python3 -m unittest test_server
```

Aucune dépendance Python : il faut `git`, `ansible-playbook` (et `sshpass` pour les mots de passe SSH du premier lancement).

## Modèle

- **Source** : un dossier local (ex. `/Volumes/External Data/DEV/playbooks`, relu au démarrage et sur « Relire »), ou un dépôt Git cloné dans `data/repos/` : HTTPS + jeton (GitHub, Forgejo) ou SSH avec ta clé.
- **Projet** : chaque dossier qui contient des playbooks (`playbook.yml`, `bootstrap.yml`…). OpenOps lit son README, ses `group_vars` par défaut, ses tags, les variables d'environnement qu'il lit (`lookup('env', …)`) et son `inventory.ini` (import d'hôtes en un clic).
- **Variables locales** : l'équivalent de `group_vars/all/90-local.yml`, une par projet. Au premier passage, OpenOps reprend ton `90-local.yml` existant, sinon le modèle `all.local.yml.example`.
- **Hôtes** : adresse, port, clé SSH, groupes, variables (`host_vars`). Pas d'`ansible_user` imposé : les playbooks se connectent avec leur `deploy_user`. Le test de connexion lit le système de la machine.
- **Environnement** : `NEXTDNS_ID`, `HLM_*`… enregistrés une fois, passés à `ansible-playbook`. Les valeurs ne sont jamais renvoyées au navigateur.

## Un lancement

1. La source est copiée dans `data/runs/<id>/src` (sans `.git`, `*-local.yml`, `inventory.ini`) : **ton dossier n'est jamais modifié**.
2. Les variables locales sont écrites dans `group_vars/all/90-local.yml` de la copie, l'inventaire est généré à côté, `--limit` cible les hôtes cochés.
3. Options : tags, `--check`, `--diff`, verbosité, `ansible-galaxy install -r requirements.yml`, mots de passe SSH/sudo (fichier `0600` supprimé à la fin, jamais en base).
4. Journal en direct, annulation possible, statut par hôte lu dans le PLAY RECAP. La copie est supprimée à la fin.

## Sécurité

Écoute uniquement sur `127.0.0.1`, sans authentification ; requêtes d'autres sites refusées (contrôle de l'en-tête Host, écritures en JSON seulement). Jetons, secrets et variables sont stockés en clair dans `data/` (droits 700). Accès distant : tunnel SSH (`ssh -L 8077:127.0.0.1:8077 machine`).
# OpenOps
