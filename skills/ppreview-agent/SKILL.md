---
name: ppreview-agent
description: Operate a ppreview server with `ppreview agent` (npm package ppreview), the agent that runs next to DDEV and Traefik. Covers setup flags, the ppreview-agent systemd service and its logs, upgrade, the weekly automatic upgrade (ppreview-upgrade.timer) and migrations, audit, status (--json, drift between the agent database and DDEV), export (--dir, --since), destroy (--backup, --timeout, --delay, --cancel, --list), start-project, the keys of /etc/ppreview/config.toml (auth, idle timeout, max_running_projects, [backup], [tls]) and the per-project .ddev/config.ppreview.yaml. Use when you install, configure, upgrade, debug or clean up a server that hosts DDEV previews deployed with ppreview, or when you edit its config.toml.
license: MIT
---

# ppreview agent

`ppreview agent` runs on the server that hosts the DDEV previews. It does these jobs:

- Forward authentication for Traefik: IP allowlist, bearer tokens, basic auth, rules per hostname.
- Scale-to-zero: it stops idle projects, and starts a stopped project on its next request behind a waiting page.
- A limit on the number of running projects (`max_running_projects`).
- Project removal, with an optional backup, now or at a scheduled date.

This file can be older or newer than the agent on the server. `ppreview agent skill` prints the copy of this skill that matches the installed version: run it on the server and prefer its content when it differs.

## Users and files

| Item | Value |
|---|---|
| Service | `ppreview-agent.service`, runs `ppreview agent start --config /etc/ppreview/config.toml` as user `ddev` |
| Config | `/etc/ppreview/config.toml`, mode `640`, owner `root:ddev`. Edit it as root |
| Database | `/var/lib/ppreview/db.sqlite` (projects, access logs, scheduled removals), owned by `ddev` |
| Migration state | `/etc/ppreview/.migrations.json` |
| Projects | `/home/ddev/www/<project>` (`projects_dir`) |
| Backups | `/var/backups/ppreview/<project>/<timestamp>/` (`[backup] dir`), owner `ddev`, mode `700` |
| HTTP port | `9876` (`port`), open to the Docker bridge only |

Which user runs which command:

- As root (or with `sudo`): `setup`, `upgrade`, `audit`, edits of `config.toml`, `systemctl`. The `ddev` user has no general sudo.
- As `ddev`: `status`, `export`, `destroy` and `start-project`. They refuse to run as root, because DDEV does not run as root and root could leave files in the database directory that the service cannot write.
- As any user: `upgrade --list`, `version`, `help`, `skill`.

## Service and logs

```bash
sudo systemctl status ppreview-agent
sudo systemctl restart ppreview-agent       # after each edit of config.toml
journalctl -u ppreview-agent -f             # follow the logs
journalctl -u ppreview-agent -n 200 --no-pager
curl -s http://127.0.0.1:9876/__health__  # agent health and version
```

The unit has a systemd sandbox (`ProtectSystem=strict`). The service can write only to `/var/lib/ppreview`, `/home/ddev` and `/var/backups/ppreview`. When the config is not valid, `start` prints `Configuration errors:` with one line per error, exits with code 1, and systemd restarts it every 5 seconds. Read the journal, fix the config, restart.

After a reboot, Docker starts `ddev-router` again (`restart: unless-stopped` in `/home/ddev/.ddev/router-compose.ppreview.yaml`), but not the projects. The agent sets to `stopped` the projects that its database marks `running` and that `ddev list` does not show up. The first request to a project starts it behind the waiting page.

## `ppreview agent setup`

Run as root on a fresh Ubuntu 24.04 server, or remotely with `ppreview setup` from the CLI. It installs Docker, DDEV and Node.js, configures DDEV and Traefik for forward auth, writes `/etc/ppreview/config.toml` (only when it does not exist), creates the systemd service, enables the weekly automatic upgrade (`ppreview-upgrade.timer`) and hardens the server (SSH, UFW, Fail2ban, unattended-upgrades). It also adds `DOCKER-USER` firewall rules: from outside Docker's networks, only the ports Docker publishes with forward auth stay open (the router ports 80 and 443, and DDEV's tool ports for Mailpit and xhgui); add-on ports are closed. It asks no questions. A second run is safe: each step is skipped when the server is already in the target state.

```bash
sudo ppreview agent setup --tld=previews.example.com --email=admin@example.com
```

| Flag | Use |
|---|---|
| `--tld` | Domain of the previews. Required on the first run. A second run reads `tld` from the config |
| `--email` | Let's Encrypt email. Without it, projects use a mkcert certificate |
| `--dns-provider <lego name>` | One wildcard `*.<tld>` certificate through DNS-01. Requires `--email`, also on a second run that reads it from the config |
| `--dns-env KEY=VALUE` | Credential of the DNS provider, repeatable |
| `--ssh-users <list>` | Users that SSH allows, comma-separated. Default `ddev` |
| `--trusted-proxy-hops <n>` | `2` when a CDN or load balancer is in front of Traefik. Written to a new config only |
| `--no-hardening`, `--no-root-ssh`, `--no-docker`, `--no-ddev` | Skip or change these steps. With `--no-root-ssh`, only the rescue mode of the provider can recover root access |
| `--dry-run` | Show what setup would do |

Setup does not create the wildcard DNS record (`*.<tld>` to the server IP) and does not add SSH keys. Add CI keys to `/home/ddev/.ssh/authorized_keys`.

A second run applies the flags you give it, not the flags of the first run. Pass the same `--email`, `--ssh-users`, `--no-root-ssh` and `--no-*` flags again: without `--email`, it turns Let's Encrypt off and deletes the issued certificates; without `--ssh-users`, SSH allows only `ddev`, root and the user who ran `sudo`. It reads only `tld` and `[tls]` from the config.

When the config exists, setup does not change it. With a new `--dns-provider`, it prints the `[tls]` section to add by hand.

## `ppreview agent cloud connect` / `disconnect`

Connect the agent to a control plane, as root. `connect` checks the values like the config check, writes or replaces `[cloud]` in `/etc/ppreview/config.toml` (atomic, owner and mode kept, other lines and comments kept), then restarts `ppreview-agent`. It keeps the current mode and interval unless `--mode` is given. `disconnect` removes `[cloud]` and restarts.

```bash
sudo ppreview agent cloud connect --url https://cloud.example.com --server server-a --token-stdin   # paste the token
sudo ppreview agent cloud connect --url https://cloud.example.com --server server-a --token-stdin --mode execute
sudo ppreview agent cloud disconnect
```

The token comes from `--token-stdin` (first line of stdin), `--token` (stays in the shell history) or `PPREVIEW_CLOUD_TOKEN`. `-c/--config` picks another config, `--no-restart` skips the restart. A fresh server: install Node.js 24, `sudo npm install -g ppreview`, `sudo ppreview agent setup --tld=...`, then `connect`.

## `ppreview agent upgrade`

`update` is an alias.

```bash
ppreview agent upgrade --list        # migrations and their status, no change
sudo ppreview agent upgrade --dry-run
sudo ppreview agent upgrade
sudo ppreview agent upgrade --auto --dry-run   # versions that the weekly timer would install
```

Steps: install the selected `ppreview` version from npm (`npm install -g ppreview@<version>`), run the pending migrations, apply a changed `[tls] domains` list (at each run), install the selected `ddev` apt version (`apt-get install -y ddev=<version>`), restart the running DDEV projects when the DDEV version changed, restart the `ppreview-agent` service. An npm or apt failure is only a warning: the upgrade skips that part and continues.

- Version selection: only stable `MAJOR.MINOR.PATCH` versions, never a prerelease. Without `--auto`: the highest newer version. With `--auto`: the highest newer version with the same major (1.x and later), or with the same minor (0.x, where a breaking change gives a minor bump). `0.2.3` goes to `0.2.5`, never to `0.3.0`; DDEV `1.24.3` goes to the highest `1.x.y`, never to `2.0.0`. ppreview versions come from `npm view ppreview versions --json`, DDEV versions from `apt-cache madison ddev`.
- Lock: one upgrade at a time, with `flock` on `/run/ppreview-upgrade.lock`. When another upgrade holds it, `--auto` exits with code 0 and a manual upgrade exits with code 1; neither changes anything.
- Automatic upgrade: `ppreview-upgrade.timer` (weekly, random delay up to 24h, `Persistent=true`) starts `ppreview-upgrade.service`, which runs `ppreview agent upgrade --auto` as root. Logs: `journalctl -u ppreview-upgrade`. Next run: `systemctl list-timers ppreview-upgrade.timer`. Disable: `sudo systemctl disable --now ppreview-upgrade.timer`. Migration `0026__upgrade_timer` adds it to older servers. Install a new major (or a new minor on 0.x) by hand with `sudo ppreview agent upgrade`.

- Upgrade the agent **before** you raise the CLI version in CI. `ppreview deploy` and `ppreview destroy` call `ppreview agent destroy` on the server, and an older agent does not know the new options.
- Migrations fix the state of existing servers. They run once per server, in order, and the state file records each one after it succeeds. A fresh `setup` marks all of them as applied.
- DDEV is upgraded only here, never by unattended-upgrades: the upgrade selects its version and restarts the running projects after it.
- A running project keeps its old containers (for example the old PHP of `ddev-webserver`) until it restarts. When the DDEV version changed, the upgrade downloads the new images with `ddev utility download-images`, then runs `ddev restart` on each running project, one at a time. Stopped and paused projects get the new images at their next start. During its restart, a project has the status `starting`, so the idle sweep does not stop it. A failed restart does not stop the upgrade: it lists the failures at the end, restarts the service, then exits with code 1 (systemd shows the `ppreview-upgrade` run as failed). `--dry-run` shows the selected versions and the projects it would restart.
- The first restart after a DDEV version change can recreate `ddev-router`, so all previews can stop for a few seconds, one time.
- A server on `@studiometa/trafic-agent` (the old name, 0.1.64 and earlier) moves once with `sudo npm install -g ppreview && sudo ppreview agent upgrade`, then `sudo npm rm -g @studiometa/trafic-agent`. Migration `0024__rename_from_trafic` runs first: it moves `/etc/trafic`, `/var/lib/trafic` and `/var/backups/trafic` to their `ppreview` paths, replaces the `trafic-agent` service with `ppreview-agent`, renames the Traefik files, middlewares and routers, and recreates `ddev-router` (all previews stop for a few seconds). It stops when an old directory and its new one both exist: merge them, then run the upgrade again.

## `ppreview agent audit`

```bash
sudo ppreview agent audit
```

Run it as root. `ufw status` and the files under `/var/lib/docker` need root, so as another user the firewall and wildcard certificate checks fail. It checks SSH, the firewall, Fail2ban, automatic updates, the agent service, Docker, disk usage, the threads of the `ddev` user against its `nproc` limit (`ddev threads`: warn above 75%, fail above 90%), the permissions of the config, the owner of the projects directory and, with a `[tls]` section, the wildcard certificate and the permissions of its credentials. It exits with code 1 when a check fails, and each failed check prints a fix.

The `Update run` check runs `unattended-upgrade --dry-run --verbose`, which downloads the pending updates but installs nothing. It fails when the run cannot parse `/etc/apt/apt.conf.d/50unattended-upgrades` or stops with a Python traceback. As another user than root, it only warns.

Setup writes that file: Ubuntu's release, security, updates and ESM pockets in `Allowed-Origins` (`origin:archive` pairs only), Docker Engine and Node.js from NodeSource in `Origins-Pattern`. DDEV is not in it.

## `ppreview agent status`

Run it as `ddev`. It shows each project of the agent database, of `ddev list` and of the scheduled removals, sorted by name.

```bash
ppreview agent status          # table: NAME, DB, DDEV, LAST ACCESS, REMOVAL, DRIFT
ppreview agent status --json   # the same state as JSON
```

- It opens the database read-only and changes nothing. A missing database is an error (`<db_path> does not exist`). A failed `ddev list` is an error too.
- `drift` is `true` when the database and DDEV disagree: `running` in the database and not up in DDEV, `stopped` in the database and up in DDEV, a row for a project that DDEV does not list, or no row for a project that DDEV shows up. `starting` and `destroying` have drift only when they are stale: the process that set them is gone (`stale: true`, `stale` in the DRIFT column). The service sets a stale status back to `running` at its next idle check. Up means `running`, `starting` or `unhealthy`.
- Drift can be transient: the command reads `ddev list` and the database at different times. Run it again before you act on a drift.
- Use the JSON output in scripts, not the SQLite database: the JSON format is a public contract (fields are added, never renamed or removed before a major version), the database schema is not.

JSON shape: `{ "generatedAt": ISO date, "projects": [{ "name", "dbStatus" (or null), "ddevStatus" (or null), "lastAccess" (ISO date of the last request, or of the first record of the project, or null), "destroyAt" (ISO date or null), "drift" (boolean), "stale" (boolean) }] }`. See "Status JSON format" in `docs/agent.md`.

## `ppreview agent export`

Run it as `ddev`. It writes the full state as files, to read all of it at once.

```bash
ppreview agent export --dir /var/lib/ppreview/export             # access logs of the last 7 days
ppreview agent export --dir /var/lib/ppreview/export --since 30d # all logs: the agent keeps 30 days, the maximum
```

- `projects.json`: the output of `status --json`.
- `scheduled-destroys.json`: `{ "generatedAt", "scheduledDestroys": [{ "name", "destroyAt" (ISO date), "backup", "timeoutMs" (or null), "removing" }] }`, soonest first.
- `access-logs.ndjson`: one `{ "project", "timestamp" (ISO date), "ip", "userAgent", "path" }` on each line, oldest first, from `--since` (default `7d`, `30d` at most; days, hours, minutes, seconds in this order: `7d`, `1d12h`, `90m`).
- Files have mode `600`, a new directory mode `700`: the logs hold IP addresses. The command writes temporary files first and renames them when all are written, so a failed export keeps the earlier files. It refuses a `--dir` that is a symbolic link, belongs to another user, or is writable by the group or others (`chmod go-w`). There is no HTTP endpoint for the export.
- These formats are a public contract, like the status JSON.

## `ppreview agent destroy`

Run it as `ddev`. `ppreview destroy` from the CLI runs the same command over SSH.

```bash
ppreview agent destroy preview-42--my-app
ppreview agent destroy preview-42--my-app --backup
ppreview agent destroy preview-42--my-app --backup --timeout 1h
ppreview agent destroy preview-42--my-app --delay 48h --backup
ppreview agent destroy preview-42--my-app --cancel
ppreview agent destroy --list
```

Steps: backup (with `--backup`; if it fails, nothing is removed), `ddev delete -Oy` (a failure is only a warning), removal of the project directory, removal of the project's rows in the agent database.

| Flag | Use |
|---|---|
| `-c`, `--config` | Config file. Default: first of `/etc/ppreview/config.toml`, `./config.toml`, `./ppreview.toml` |
| `--backup` | Dump the database (`db.sql.gz`) and archive the upload directories (`files.tar.gz`) to `<backup dir>/<project>/<timestamp>/` first. The agent starts a stopped project for the backup and stops it again |
| `--timeout <duration>` | Time limit of the dump and the archive together. Default `40m`. `10m`, `90s`, `1h`; a bare number is minutes |
| `--delay <duration>` | Remove nothing now. Record a removal at now plus the delay. Hours, minutes and seconds, in that order, no spaces: `48h`, `1h30m`, `90m` |
| `--cancel` | Cancel the scheduled removal of the project |
| `--list` | List the scheduled removals, soonest first. `in progress` marks a removal that has started |

Safety rules of the command:

- It refuses a project directory outside `projects_dir`, also after it follows symbolic links, and a project directory that is a symbolic link. It refuses an empty name, `.`, `..` and names with `/`.
- When the directory does not exist, it only deletes the database rows. So you can run it again after a failed removal.
- The service deletes by itself the rows of projects that DDEV no longer lists, when it starts and at each idle sweep. A project removed with `ddev delete` by hand needs no `destroy`.
- It checks the config as `start` does, and stops before any change when the config is not valid.

Scheduled removals:

- The service checks them every `idle_check_interval`, and removes each project whose date is past with the same steps.
- A failed scheduled removal is logged in the journal and tried again at the next check. A removal that fails after its backup does not back up again.
- While the agent starts the project (status `starting`), its removal waits for the next check.
- `ppreview deploy` cancels the scheduled removal of the project it deploys. After the backup, the agent marks the removal as started, just before `ddev delete`. From then on, `--cancel` and a deploy fail with `the removal of <project> is in progress`.
- The service makes the backup of a scheduled removal inside its sandbox. If `[backup] dir` is outside `/var/backups/ppreview`, `/home/ddev` and `/var/lib/ppreview`, each scheduled backup fails with `Cannot write to the backup directory` and the project is never removed.

Restore a backup:

```bash
cd <project directory>
ddev import-db --file=/var/backups/ppreview/<project>/<timestamp>/db.sql.gz
tar -xzf /var/backups/ppreview/<project>/<timestamp>/files.tar.gz -C <project directory>
```

## `ppreview agent start-project`

Run it as `ddev`. `ppreview deploy` runs it over SSH in step 3, instead of `ddev start`.

```bash
ppreview agent start-project preview-42--my-app
```

- It sets the status `starting`: the idle sweep and `max_running_projects` do not stop the project, the waiting page does not start it again, and a scheduled removal waits.
- When another process is starting the project, it waits for that start, 10 minutes at most. It fails with `<project> is being removed` during a `destroy`.
- Over `max_running_projects`, it stops the projects with the oldest access first, then runs `ddev start` in the project directory, unless DDEV shows the project running and `ddev-router` healthy. A running project without a healthy router (for example after `docker rm -f ddev-router`) gets `ddev start`, which creates the router again.
- It sets the status `running` and a last access of now. After a failed `ddev start`, the status is `stopped` and the exit code is 1.
- The directory comes from DDEV's project list, else `<projects_dir>/<name>`. Error `... does not exist. Set projects_dir ...`: `projects_dir` differs from `ppreview deploy --projects-dir`.

## `config.toml`

Edit `/etc/ppreview/config.toml` as root, then `sudo systemctl restart ppreview-agent`. Values not in the file take their default.

| Key | Default | Use |
|---|---|---|
| `tld` | none, required | Domain of the previews |
| `port` | `9876` | Agent HTTP port |
| `db_path` | `/var/lib/ppreview/db.sqlite` | Agent database |
| `project_list_path` | `/home/ddev/.ddev/project_list.yaml` | DDEV project list, watched for changes |
| `projects_dir` | `/home/ddev/www` | Must be the same as `ppreview deploy --projects-dir` (default `~/www`). `destroy` never removes a directory outside it |
| `idle_timeout` | `30m` (setup writes `4h`) | Stop a project after this time without requests |
| `idle_check_interval` | `5m` | Interval of the idle sweep, the running limit and the scheduled removals |
| `max_running_projects` | `0` (no limit) | Most projects that run at the same time. See below |
| `[backup] dir` | `/var/backups/ppreview` | Absolute path. Must not be `projects_dir`, be inside it or contain it (so not `/home/ddev`) |
| `[backup] retain_days` | `14` | The service removes older backups once an hour. Whole number, 1 or more |
| `[auth] default_policy` | `basic` | `allow`, `deny`, `basic` or `token`. `basic` also accepts the tokens |
| `[auth] trusted_proxy_hops` | `1` | Proxies in front of the agent. `2` with a CDN. Set it before `allowed_ips` |
| `[auth] allowed_ips` | `[]` | IPs or CIDR ranges that skip authentication |
| `[auth] tokens` | `[]` | Bearer tokens, sent as `Authorization: Bearer <token>` |
| `[auth] basic_auth` | `[]` | `"user:password"` strings, or `{ username, password }` tables |
| `[[auth.rules]]` | none | `match` (hostname glob), `policy`, optional `tokens` and `allowed_ips`. First match wins, after the global `allowed_ips` |
| `[tls] dns_provider`, `ca_server`, `[tls.dns_env]` | none | Wildcard certificate through DNS-01. A restart does not apply a change: migration `0016__wildcard_dns_challenge` applies a first `[tls]` on a server set up before it (`sudo ppreview agent upgrade`); otherwise run `sudo ppreview agent setup` again with the flags of the first run |
| `[cloud] url`, `token`, `server` | none | Report to a control plane: base URL (https, or http on localhost), token of the server, name of the server in the control plane. Without `[cloud]`, no report |
| `[cloud] interval` | `10` | Seconds between reports, 5 or more. The control plane can ask for another one |
| `[cloud] mode` | `dry-run` | Cap for the commands of the control plane: `read-only` (refuse), `dry-run` (log, report done) or `execute` (run as `ddev`). The stricter of this and the mode of the control plane wins |
| `[tls] domains` | none | Other domains of the projects (a `project_tld`, `additional_fqdns`), for example `["example.org"]`. Each adds `<domain>` and `*.<domain>` to the certificate of `<tld>` (one ACME order for all names). Without `*.`. Needs `dns_provider`. Apply a change with `sudo ppreview agent upgrade`: it writes the TLS store and runs `ddev start` on one running project |

Example:

```toml
tld = "previews.example.com"
projects_dir = "/home/ddev/www"
idle_timeout = "4h"
idle_check_interval = "5m"
max_running_projects = 8

[backup]
dir = "/var/backups/ppreview"
retain_days = 14

[auth]
default_policy = "basic"
trusted_proxy_hops = 1
allowed_ips = ["203.0.113.0/24"]
tokens = ["ci-token"]
basic_auth = ["preview:change-me"]

[[auth.rules]]
match = "*.public.*"
policy = "allow"
```

Validation errors that stop `start` and `destroy`: `tld is required`, `port must be between 1 and 65535`, `max_running_projects must be a whole number, 0 or more`, `auth.default_policy must be ...`, `backup.dir must be an absolute path`, `backup.dir must not be projects_dir, be inside it or contain it`, `backup.retain_days must be a whole number of 1 or more`, errors on `tls.dns_env` keys, errors on `[cloud]` (`cloud.url must use https (http only for localhost)`, `cloud.token is required`, `cloud.server is required ...`, `cloud.interval must be ...`, `cloud.mode must be one of ...`), and errors on `tls.domains` (`tls.domains needs tls.dns_provider ...`, `tls.domains: write "example.org" instead of "*.example.org" ...`, `tls.domains: "..." is not a lower-case domain name`).

## `max_running_projects`

- Before the waiting page starts a stopped project, the agent counts the running projects and the projects it is starting. Over the limit, it stops the projects with the oldest access first.
- `ppreview deploy` starts the project with `ppreview agent start-project`, which applies the same rule before `ddev start`.
- The idle sweep stops the projects with the oldest access until the server is under the limit, for projects started outside the agent (`ddev start` by hand).
- At each idle sweep, a project that `ddev list` shows up while the database says `stopped` (or has no row) gets the status `running` and a last access of now (log: `Set <name> to running`). The sweep then stops it after `idle_timeout`, also without `max_running_projects`. A project that the agent is starting or removing keeps its status.
- Projects with `idle_timeout: never` are never stopped by this rule. If no other project can stop, the agent starts the project anyway and logs a warning.
- A project that `destroy` is removing is never stopped by this rule or by the idle sweep.

## Per-project config: `.ddev/config.ppreview.yaml`

Committed in the project repository. Flat `key: value` lines only.

```yaml
auth_policy: allow   # allow, deny, basic or token
idle_timeout: never  # or a duration such as 2h
```

- `idle_timeout` replaces the global value for this project, shorter or longer. The idle sweep reads it at each check.
- `auth_policy` replaces only `default_policy`. The global `allowed_ips` and a matching `[[auth.rules]]` still apply first. The agent reads it again when the file changes (a deploy, for example); no restart is necessary.

## Project hostnames

Forward auth, the access log and the waiting page find the project from the hostname. The agent reads `.ddev/config.yaml`, then each `.ddev/config.*.yaml` in lexicographic order, like DDEV: `name`, `project_tld`, `additional_hostnames`, `additional_fqdns`. A later file adds its list items; a file with `override_config: true` replaces the lists it sets.

- Hostnames: `<name>.<tld>`, `<h>.<tld>` for each additional hostname, each FQDN as it is. `<tld>` is `project_tld`, else the global `tld`.
- `*.demo` matches one label: `a.demo.<tld>`, not `demo.<tld>` or `a.b.demo.<tld>`. An exact hostname comes first.
- A deploy that changes the DDEV config applies in about 2 seconds, without a restart.
- HTTPS for a project TLD or an FQDN: add its domain to `[tls] domains`.

## Troubleshooting

| Symptom | Check and fix |
|---|---|
| Service restarts in a loop | `journalctl -u ppreview-agent -n 50`. Fix the `Configuration errors:` lines, then restart |
| Preview asks for a password | `default_policy = "basic"`. Add the client IP to `allowed_ips`, a rule, or `auth_policy: allow` in the project |
| `allowed_ips` does not match | `trusted_proxy_hops` is wrong. Use `2` behind a CDN |
| Every preview is down after a reboot, even the waiting page | `docker ps -a --filter name=ddev-router`. An older server has no restart policy on the router: run `ddev start` on one project, then `sudo ppreview agent upgrade` (migration `0023__router_restart_policy`). Then `docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' ddev-router` prints `unless-stopped` |
| `ddev start` waits about 60 seconds for the router, or fails with `ddev-router failed to become ready` | `docker exec ddev-router grep -c ppreview /healthcheck.sh` must print a number above 0. If it prints `0`, run `sudo ppreview agent upgrade` (migration `0027__router_healthcheck`). `docker exec ddev-router cat /tmp/ddev-traefik-errors.txt` shows `Router count mismatch` when the check still waits |
| Preview stays on the waiting page | `ddev list`, then `ddev start` in the project directory to see the DDEV error. Check `max_running_projects` and the journal |
| A deploy fails in `git fetch` with `getaddrinfo() thread failed to start`, or in `mkcert` with `failed to create new OS thread` | The `ddev` user is at its `nproc` limit (`/etc/security/limits.d/ppreview.conf`). Run `sudo ppreview agent audit` (`ddev threads` check) and `ddev list`. Stop projects, or set `max_running_projects` |
| The control plane shows the server as silent, or its commands fail | `journalctl -u ppreview-agent | grep cloud`: `report refused: 401` is a wrong `[cloud] token`, `400 Token belongs to ...` a wrong `server`. Commands log as `[cloud] [execute] …` or `[cloud] [dry-run] …`; a command refused in `read-only` or `dry-run` follows `[cloud] mode`. A server with the former `ppreview-reporter.service`: `sudo ppreview agent upgrade` (migration `0028__cloud_reporter_to_agent`) moves its settings to `[cloud]` |
| Project stops too soon | Raise `idle_timeout`, or set `idle_timeout: never` in the project |
| `cannot read ... (EACCES): connect as the ddev user` | Run `destroy`, `status` and `export` as `ddev`, not as another user |
| `Refusing to remove ...: it is not inside the projects directory` | Set `projects_dir` to the directory that `ppreview deploy` uses |
| `The backup timed out ...` | Run again with a larger `--timeout`, for example `1h` |
| `Cannot write to the backup directory` | Put `[backup] dir` in `/var/backups/ppreview`, `/home/ddev` (not `projects_dir`) or `/var/lib/ppreview`, owned by `ddev` |
| Certificate warning on previews | `sudo ppreview agent audit`. Without `--email` at setup, projects use mkcert. Per-host certificates are limited to 50 new ones per domain per week; use `[tls]` for one wildcard |
| A project with its own TLD, a wildcard hostname or an FQDN asks for a password, or shows "Project not found" | The host is not in the project's `.ddev/config*.yaml` (`project_tld`, `additional_hostnames`, `additional_fqdns`). A wildcard matches one label only. For a certificate warning on such a host, add its domain to `[tls] domains`, run `sudo ppreview agent upgrade`, then `sudo ppreview agent audit` (`Certificate for <domain>`) |
| `Unable to parse Unattended-Upgrade::Allowed-Origins` in `/var/log/unattended-upgrades/unattended-upgrades.log` | No update is installed. Servers set up or upgraded with 0.1.43 to 0.1.52 have this error: run `sudo ppreview agent upgrade` (migration `0021__fix_unattended_upgrades_origins`), then `sudo ppreview agent audit` |
| An add-on port answers from outside (for example Elasticsearch on 9200) | An older server closes only the tool ports. Run `sudo ppreview agent upgrade` (migration `0022__docker_user_default_deny`). Then `sudo iptables -S PPREVIEW-DOCKER-USER` shows a `DROP` rule after the allowed ports, and `sudo systemctl status ppreview-docker-firewall` is active. Reach an add-on port with an SSH tunnel to `127.0.0.1:<port>` |
| Mailpit or xhgui answers from outside | Expected since migration `0022__docker_user_default_deny`: the tool ports are open, behind forward auth (allowed IP, basic auth or token). From an IP that is not allowed, without credentials or token, the answer is 401. If it is 200, check `default_policy` and `allowed_ips` |

## CI side

For the CI jobs that call this server (`ppreview deploy`, `ppreview destroy`), use the `ppreview-cli` skill, or run `ppreview skill` with the CLI version that CI uses.
