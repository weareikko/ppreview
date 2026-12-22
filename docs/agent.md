# ppreview agent

The server side of [ppreview](https://github.com/weareikko/ppreview): auth, scale-to-zero, auto-start, scheduled removals and backups for DDEV preview environments. The `ppreview` package holds the CLI and the agent: the agent commands are `ppreview agent <command>`, and the `ppreview-agent` systemd service runs `ppreview agent start`.

## Features

- **Forward auth** — Traefik middleware for IP whitelist, basic auth, and token auth
- **Scale-to-zero** — Automatically stop idle DDEV projects to save RAM
- **Auto-start** — Show a waiting page and restart stopped projects on request
- **Per-project config** — Override auth and idle timeout per project
- **Project hostnames** — Reads each project's DDEV config: its own `project_tld`, `additional_hostnames` and `additional_fqdns`, wildcards included
- **Backups on removal** — Dump the database and archive the upload directories before a project is removed
- **Scheduled removal** — Remove a project after a delay; a new deploy cancels it
- **Running limit** — `max_running_projects` stops the least recently used projects
- **Control plane** — With a `[cloud]` section, report the state of the server to a control plane and run the start, stop and restart commands it sends back, over outgoing HTTPS only
- **State as JSON** — `ppreview agent status --json` shows each project in the agent database and in DDEV, and the difference between the two. `ppreview agent export` writes the full state as files

## Installation

```bash
npm install -g ppreview
```

## Commands

### `ppreview agent start`

Start the agent server. Setup installs a systemd service that runs this command.

```bash
ppreview agent start
# or with custom config
ppreview agent start --config /etc/ppreview/config.toml
# or on another port than the one in the config
ppreview agent start --port 9877
```

| Option | Description | Default |
|--------|-------------|---------|
| `-c`, `--config` | Path to the config file | first of `/etc/ppreview/config.toml`, `./config.toml`, `./ppreview.toml` |
| `-p`, `--port` | Port of the agent HTTP server. Replaces `port` from the config | `port` from the config |

**After a reboot.** Docker starts `ddev-router` again: the router compose override (`/home/ddev/.ddev/router-compose.ppreview.yaml`) gives it `restart: unless-stopped`, over the `restart: "no"` of DDEV's template. The project containers stay down. When the agent starts, it sets to `stopped` each project that its database marks `running` but that `ddev list` does not show up, so the idle sweep and `max_running_projects` count only the projects that run. The first request to a project then shows the waiting page and starts it. Servers set up before this change get the policy from migration `0023__router_restart_policy`.

### `ppreview agent setup`

Server setup, run as root. It installs Docker, DDEV and Node.js, configures DDEV and Traefik for forward auth, writes `/etc/ppreview/config.toml`, installs the agent as a systemd service, enables the [weekly automatic upgrade](#automatic-upgrade) and hardens the server. You configure the wildcard DNS yourself. Setup takes its options from flags only: it asks no questions.

```bash
sudo ppreview agent setup --tld=previews.example.com
```

`ppreview setup` runs this command over SSH. See the [CLI README](../packages/ppreview/README.md#ppreview-setup).

| Option | Description | Default |
|--------|-------------|---------|
| `--tld` | TLD for DDEV projects. Required on the first run; a re-run reuses `tld` from the config | `tld` from the config |
| `--email` | Email for Let's Encrypt certificates. Without it, projects use a mkcert certificate | - |
| `--dns-provider` | DNS-01 provider (lego name, e.g. `cloudflare`), for one wildcard `*.<tld>` certificate. Requires `--email`. A re-run reuses `[tls] dns_provider` from the config, and then `--email` is required again. See [TLS](#tls) | `[tls] dns_provider` from the config |
| `--dns-env` | Credential for that provider as `KEY=VALUE`, repeatable | `[tls.dns_env]` from the config |
| `--ssh-users` | SSH users to allow, comma-separated | `ddev` |
| `--trusted-proxy-hops` | Proxies in front of the agent (`2` behind a CDN). Written to a new config only; ignored when the config exists | `1` |
| `--no-hardening` | Skip server hardening | `false` |
| `--no-root-ssh` | Disable root SSH login (recovery via rescue mode only) | `false` |
| `--no-docker` | Skip Docker installation | `false` |
| `--no-ddev` | Skip DDEV installation | `false` |
| `--dry-run` | Show what would be done without making changes | `false` |

**Requirements:**
- Ubuntu 24.04 LTS
- Root access (for initial setup)
- Wildcard DNS pointing to the server

**Automatic security updates.** Setup installs `unattended-upgrades` and writes `/etc/apt/apt.conf.d/50unattended-upgrades`. Its `Allowed-Origins` list allows Ubuntu's release, security, updates and ESM pockets. Its `Origins-Pattern` list allows Docker Engine (`origin=Docker`, from `download.docker.com`) and Node.js (`site=deb.nodesource.com`). Each day, the server installs these updates. Node.js stays on the major version that setup installed; the agent uses a new Node.js release after its service restarts. A Docker Engine update restarts the daemon and stops the running preview containers; the waiting page starts a project again on its next request. DDEV is not in the lists on purpose: `ppreview agent upgrade` updates it. The server never reboots on its own (`Unattended-Upgrade::Automatic-Reboot "false"`).

From 0.1.43 to 0.1.52, setup and migration `0014__unattended_upgrades_docker_origin` put the Docker entry in `Allowed-Origins`, which only accepts `origin:archive` pairs. Because of this, each run of `unattended-upgrades` stopped with `Unable to parse Unattended-Upgrade::Allowed-Origins` and installed no update. Migration `0021__fix_unattended_upgrades_origins` writes the correct file: run `sudo ppreview agent upgrade`.

### `ppreview agent audit`

Check the security state of the server: SSH, firewall, Fail2ban, automatic updates, a simulated `unattended-upgrade` run, the agent service, Docker, disk usage, the threads of the `ddev` user against its `nproc` limit, the permissions of the config, the owner of the projects directory and, with a `[tls]` section, the wildcard certificate and the permissions of its credentials. The command exits with code 1 when a check fails. Run it as root: `ufw status`, `unattended-upgrade` and the files under `/var/lib/docker` need root.

The containers of all projects run as the `ddev` user, so their threads count against one `nproc` limit (setup writes `4096` in `/etc/security/limits.d/ppreview.conf`). At the limit, a deploy fails in `git fetch` (`getaddrinfo() thread failed to start`) or in `mkcert` (`failed to create new OS thread`). The `ddev threads` check warns above 75% of the limit and fails above 90%.

The simulated run is `unattended-upgrade --dry-run --verbose`. It downloads the pending updates but installs nothing. The check fails when the run cannot parse its config or stops with a Python traceback.

```bash
sudo ppreview agent audit
```

### `ppreview agent status`

Show the state of each project: its status in the agent database, its status in DDEV, its last access and its scheduled removal. Run it as the `ddev` user. The command refuses to run as root, because DDEV does not run as root.

```bash
ppreview agent status
# or with custom config
ppreview agent status --config /etc/ppreview/config.toml
# the same state as JSON
ppreview agent status --json
```

| Option | Description | Default |
|--------|-------------|---------|
| `-c`, `--config` | Path to the config file | first of `/etc/ppreview/config.toml`, `./config.toml`, `./ppreview.toml` |
| `--json` | Print the state as JSON. See [Status JSON format](#status-json-format) | `false` |

The command shows the projects of the agent database, of `ddev list` and of the scheduled removals, sorted by name. It opens the database read-only and does not change it. It does not create a missing database: it exits with the error `<db_path> does not exist`. It also exits with an error when `ddev list` fails, because it cannot compare the two statuses without DDEV.

The agent database and DDEV can disagree. For example, `ppreview deploy` starts a project with `ddev start` without the agent, and the agent database can keep the status `stopped`. The `DRIFT` column (`drift` in JSON) shows these projects. A project has drift when:

| Database status | DDEV status | Drift |
|---|---|---|
| `running` | not `running`, `starting` or `unhealthy`, or DDEV does not list the project | yes |
| `stopped` | `running`, `starting` or `unhealthy`, or DDEV does not list the project | yes |
| no row | `running`, `starting` or `unhealthy` | yes |
| `starting` or `destroying` | any | no while the process that set the status lives. Yes when this process is gone: the status is stale |

A project that has never had a request has no row in the database. When DDEV shows it stopped, it has no drift.

A `starting` or `destroying` status is stale when the process that set it is gone, for example after a cancelled CI job. The `DRIFT` column then shows `stale`, and in JSON `stale` and `drift` are `true`. The service sets a stale status back to `running` at its next idle check. The command does not.

Drift can be transient. The command reads `ddev list` first and the database after, so a start or a stop between the two reads can show drift for a moment. Run the command again before you act on one drift result.

#### Status JSON format

`ppreview agent status --json` prints one JSON object. This format is a public contract: a new version can add fields, but it does not rename or remove a field before the next major version. Ignore the fields that you do not know.

```json
{
  "generatedAt": "2026-12-01T10:00:00.000Z",
  "projects": [
    {
      "name": "preview-42--my-app",
      "dbStatus": "stopped",
      "ddevStatus": "running",
      "lastAccess": "2026-12-01T09:12:44.000Z",
      "destroyAt": null,
      "drift": true,
      "stale": false
    }
  ]
}
```

| Field | Type | Description |
|---|---|---|
| `generatedAt` | string | Date of the read, ISO 8601 in UTC |
| `projects` | array | One object for each project, sorted by `name` |
| `projects[].name` | string | DDEV project name |
| `projects[].dbStatus` | string or `null` | Status in the agent database: `running`, `stopped`, `starting` or `destroying`. `null` when the database has no row for the project |
| `projects[].ddevStatus` | string or `null` | Status from `ddev list`, for example `running`, `stopped`, `paused` or `unhealthy`. `null` when DDEV does not list the project |
| `projects[].lastAccess` | string or `null` | Date of the last request through the agent, or the time the agent first recorded the project, ISO 8601 in UTC. `null` when the database has no row for the project |
| `projects[].destroyAt` | string or `null` | Date of the scheduled removal, ISO 8601 in UTC. `null` when no removal is scheduled |
| `projects[].drift` | boolean | `true` when the database status and the DDEV status disagree, or when `stale` is `true`. See the table above. Can be transient |
| `projects[].stale` | boolean | `true` when `dbStatus` is `starting` or `destroying` and the process that set it is gone |

### `ppreview agent export`

Write the state of the agent as files, for a script or an AI agent that reads all of it. Run it as the `ddev` user. The command refuses to run as root, because DDEV does not run as root. It is a command only: the agent has no HTTP endpoint for the export.

```bash
ppreview agent export --dir /var/lib/ppreview/export
# the access logs of the last 30 days (the agent keeps them 30 days)
ppreview agent export --dir /var/lib/ppreview/export --since 30d
```

| Option | Description | Default |
|--------|-------------|---------|
| `-c`, `--config` | Path to the config file | first of `/etc/ppreview/config.toml`, `./config.toml`, `./ppreview.toml` |
| `--dir` | Directory of the files. Required. The command creates it when it does not exist. See the rules below | - |
| `--since` | Export the access logs of this last period. Days, hours, minutes and seconds, in this order and without spaces: `7d`, `1d12h`, `90m`. `30d` at most: the agent keeps the access logs 30 days | `7d` |

The command writes these files to `--dir`. It replaces the files of an earlier export only when it has written all of them:

| File | Content |
|---|---|
| `projects.json` | The output of `ppreview agent status --json`. See [Status JSON format](#status-json-format) |
| `scheduled-destroys.json` | The scheduled removals, soonest first |
| `access-logs.ndjson` | The access logs from `--since`, oldest first, one JSON object on each line. An empty file when there is no log |

The access logs contain IP addresses. The command writes each file to a new temporary file with the mode `600` in `--dir`. When all files are written, it renames them to their names. Before each rename, a hard link keeps the file of the earlier export at a backup name. When a write or a rename fails, it puts back the files of the earlier export and removes the new files. After a success, it removes the backups. A file of an earlier export, or a symbolic link with its name, is replaced and not followed.

The command gives the mode `700` to a directory that it creates. It does not change the mode of a directory that exists. It refuses a `--dir` that is a symbolic link, that belongs to another user, or that the group or others can write to.

The command opens the database read-only and does not change it. It exits with an error and writes no file when the database does not exist or when `ddev list` fails. It reads the scheduled removals one time, so `projects.json` and `scheduled-destroys.json` show the same list.

These formats are a public contract, as the [Status JSON format](#status-json-format) is: a new version can add fields, but it does not rename or remove a field before the next major version.

`scheduled-destroys.json`:

```json
{
  "generatedAt": "2026-12-01T10:00:00.000Z",
  "scheduledDestroys": [
    {
      "name": "preview-42--my-app",
      "destroyAt": "2026-12-03T10:00:00.000Z",
      "backup": true,
      "timeoutMs": null,
      "removing": false
    }
  ]
}
```

| Field | Type | Description |
|---|---|---|
| `generatedAt` | string | Date of the read, ISO 8601 in UTC |
| `scheduledDestroys[].name` | string | DDEV project name |
| `scheduledDestroys[].destroyAt` | string | Date of the removal, ISO 8601 in UTC |
| `scheduledDestroys[].backup` | boolean | `true` when the removal backs up the project first (`--backup`) |
| `scheduledDestroys[].timeoutMs` | number or `null` | Time limit of the backup in milliseconds (`--timeout`). `null` for the default |
| `scheduledDestroys[].removing` | boolean | `true` when the removal has started. A cancel is then too late |

A line of `access-logs.ndjson`:

```json
{"project":"preview-42--my-app","timestamp":"2026-12-01T09:12:44.000Z","ip":"203.0.113.7","userAgent":"Mozilla/5.0","path":"/"}
```

| Field | Type | Description |
|---|---|---|
| `project` | string | DDEV project name |
| `timestamp` | string | Date of the request, ISO 8601 in UTC |
| `ip` | string | Client IP address, as the agent found it (see `trusted_proxy_hops`) |
| `userAgent` | string | `User-Agent` header of the request |
| `path` | string | Path of the request |

### `ppreview agent version` / `ppreview agent help`

`ppreview agent version` (also `-v`, `--version`) prints the version. `ppreview agent help` (also `-h`, `--help`) prints the help with every option.

### `ppreview agent skill`

Print the [`ppreview-agent` skill](../skills/ppreview-agent/SKILL.md) of this version to stdout. A coding agent reads it to operate the server. To install the skill from the repository instead, run `npx skills add weareikko/ppreview` or `gh skill install weareikko/ppreview`.

```bash
ppreview agent skill
```

### `ppreview agent destroy`

Remove a project from the server. Run it as the `ddev` user, the user the service runs as. The command refuses to run as root: DDEV does not run as root, and root could leave files in the database directory that the service cannot write to.

```bash
ppreview agent destroy preview-42--my-app
# or with custom config
ppreview agent destroy preview-42--my-app --config /etc/ppreview/config.toml
# back up the project first
ppreview agent destroy preview-42--my-app --backup
# give the backup up to one hour
ppreview agent destroy preview-42--my-app --backup --timeout 1h
# remove the project in 48 hours, after a backup
ppreview agent destroy preview-42--my-app --delay 48h --backup
# cancel that removal
ppreview agent destroy preview-42--my-app --cancel
# list the scheduled removals
ppreview agent destroy --list
```

Steps:
1. **Backup** (with `--backup` only) — see [Backups](#backups). If the backup fails, the command removes nothing and exits with an error
2. **DDEV** — runs `ddev delete -Oy` in the project directory (containers and volumes, no snapshot). A failure is reported as a warning and does not stop the removal
3. **Directory** — removes the project directory
4. **Database** — deletes the project's rows from the agent database (`projects`, `access_logs` and `scheduled_destroys`)

The project directory is the `approot` from DDEV's `project_list.yaml`, or `<projects_dir>/<name>` when DDEV no longer knows the project. When the directory does not exist, the command does not run DDEV and only deletes the project's rows from the agent database, so a retry after a failed run cleans them up. Its warning says whether it deleted rows.

The agent service also deletes the rows of projects that DDEV no longer lists (removed with `ddev delete` by hand, for example) when it starts and at each idle sweep. It keeps the rows of a project that a running `ppreview agent destroy` is removing, and of a project with a scheduled removal (the scheduled removal still removes its directory). It keeps all rows when `project_list.yaml` is missing or empty. The command refuses a directory that is not inside `projects_dir`, also after it follows symbolic links, and refuses a project directory that is a symbolic link. It also refuses an empty name, `.`, `..` or a name with a `/`.

The command checks the config as `start` does, and exits with an error before it changes anything when the config is not valid (for example a relative `[backup] dir`).

`ppreview destroy` runs this command over SSH.

### Scheduled removals

`ppreview agent destroy <name> --delay <duration>` removes nothing. It records the removal date (now plus the delay) in the agent database and exits. The delay uses hours, minutes and seconds, in this order and without spaces: `48h`, `1h30m`, `90m`. The command refuses any other delay, for example `2d`, `1h30` or `48h 30m`. With `--backup`, the agent backs up the project before the scheduled removal, and keeps `--timeout` as the time limit of that backup. A new `--delay` for the same project replaces the date, the backup choice and the timeout, unless the removal has started.

The agent service checks the scheduled removals every `idle_check_interval` (default `5m`). It removes each project whose date is past with the same steps as `ppreview agent destroy`. When a removal fails (for example, the backup fails), the agent logs the error, keeps the removal scheduled and tries again on the next check. A removal that fails after its backup (for example, the service stops during `ddev delete`) does not back up again on the next check: the backup is already made. A failure on one project does not stop the removal of the others. While the agent starts a project (status `starting`, for example during [`ppreview agent start-project`](#ppreview-agent-start-project)), its removal waits for the next check.

The service makes the backup of a scheduled removal itself, inside its systemd sandbox (`ProtectSystem=strict`). The sandbox lets it write to `/var/backups/ppreview`, `/home/ddev` and `/var/lib/ppreview` only. When `[backup] dir` is another directory, each scheduled backup fails with a `Cannot write to the backup directory` error that names the sandbox, and the project is never removed. Keep `[backup] dir` inside one of these directories.

`ppreview deploy` cancels the scheduled removal of the project it deploys. To cancel it by hand, run `ppreview agent destroy <name> --cancel`. A cancel stops a removal that is due but not started, or that is still in its backup. After the backup, the agent marks the removal as started, just before `ddev delete`. From then on, `--cancel` fails with `the removal of <name> is in progress` and the project is removed, so a `ppreview deploy` fails at its first step instead of deploying a project that is about to go. `ppreview agent destroy --list` shows the scheduled removals, soonest first, and marks a started removal as `in progress`.

The date is kept in the agent database, not in `.ddev/config.ppreview.yaml`: the agent finds it even when DDEV no longer knows the project, and a deploy cancels it with one command.

### Backups

`ppreview agent destroy --backup` writes a backup to `<backup.dir>/<project>/<timestamp>/`, for example `/var/backups/ppreview/preview-42--my-app/2026-10-14T07-40-24Z/`:

- `db.sql.gz` — the `ddev export-db` dump. Skipped when the project has no database (`omit_containers: [db]`)
- `files.tar.gz` — the upload directories, with paths relative to the project directory. Skipped when the project has none

The upload directories are the ones DDEV uses: `upload_dirs` from the project's `.ddev/config.yaml`, or the default of the project type (for example `wp-content/uploads` for WordPress). The agent reads them from `DDEV_FILES_DIRS` in the web container. Both steps need the project to run, so the agent starts a stopped project and stops it again after the backup. While it removes a project, the idle sweep and [`max_running_projects`](#running-project-limit) do not stop it, and the waiting page does not start it again (it shows an error page): the project has the status `destroying` in the agent database. When the removal is killed (for example, the CI job is cancelled or the SSH connection drops), the agent sets the status back to `running` once the `ppreview agent destroy` process is gone, at the next idle sweep or request. The idle sweep then stops the project when it is idle.

The backup has one time limit for the dump and the archive together: 40 minutes by default. `--timeout` sets it, as a duration such as `90s`, `10m` or `1h` (a bare number is minutes). The start and the stop of the project are not part of it. A backup that takes longer fails, and nothing is removed. `ppreview destroy --backup` passes its own `--timeout` (default `10m`). A file that changes while the agent archives it (the project runs during the backup) does not fail the backup: the archive has the file as `tar` read it, and the agent prints a warning.

The agent service removes backups older than `retain_days` once an hour. It can only write to `/var/backups/ppreview`, `/home/ddev` and `/var/lib/ppreview`: if you set `dir` to another path, remove old backups yourself, and do not use `--delay` with `--backup` (see [Scheduled removals](#scheduled-removals)). `dir` must not be `projects_dir`, be inside it or contain it (so not `/home/ddev` itself, with the default `projects_dir`), because the removal of a project would remove its backup: the agent refuses such a config. Setup creates `/var/backups/ppreview`, owned by `ddev` with mode `700`.

To restore a backup into a project:

```bash
ddev import-db --file=/var/backups/ppreview/<project>/<timestamp>/db.sql.gz
tar -xzf /var/backups/ppreview/<project>/<timestamp>/files.tar.gz -C <project directory>
```

### `ppreview agent start-project`

Start a project the way the waiting page starts one. `ppreview deploy` runs it over SSH in its step 3, instead of `ddev start`. Run it as the `ddev` user: the command refuses to run as root.

```bash
ppreview agent start-project preview-42--my-app
```

1. The project gets the status `starting` in the agent database. While it has this status, the idle sweep and [`max_running_projects`](#running-project-limit) do not stop it, the waiting page does not start it again, and a [scheduled removal](#scheduled-removals) waits for the next check. When another process is starting the project (the waiting page, `ppreview agent upgrade`), the command waits until that start ends, for 10 minutes at most. It fails when `ppreview agent destroy` is removing the project.
2. When DDEV shows the project running and `ddev-router` healthy (`router_status` in `ddev describe -j`), the command does not start it again. When the router does not exist or is not healthy, the project is not reachable even though its containers run: the command runs `ddev start`, which creates the router again.
3. Else, over `max_running_projects`, it stops the running projects with the oldest access first. A project that DDEV does not list yet (its first deploy) counts too. Then it runs `ddev start` in the project directory and shows its output.
4. The project gets the status `running` and a last access of now, so the idle sweep stops it after its idle timeout. When `ddev start` fails, the project gets the status `stopped` and the command exits with code 1.

The command finds the project directory in DDEV's project list, else at `<projects_dir>/<name>`. It fails when that directory does not exist: set `projects_dir` to the directory that `ppreview deploy --projects-dir` uses. When the command is killed (for example, the CI job is cancelled), the agent sets the status back to `running` once the process is gone, and the idle sweep checks the project against DDEV. Option: `-c, --config <path>`, as for `destroy`.

### `ppreview agent cloud connect` / `ppreview agent cloud disconnect`

Connect the agent to a control plane, or disconnect it. Run as root. `connect` checks the values as the agent does, writes or replaces the `[cloud]` section of `/etc/ppreview/config.toml` (the rest of the file stays as it is, comments included), then restarts `ppreview-agent`. `disconnect` removes the section, then restarts the agent. The file is replaced at once (a temporary file renamed over it), with its owner and mode, and never readable by others: it holds the token.

```bash
# Paste the token when asked: it stays out of the shell history
sudo ppreview agent cloud connect --url https://cloud.example.com --server server-a --token-stdin

# or from a file or a secret manager
sudo ppreview agent cloud connect --url https://cloud.example.com --server server-a --token-stdin < token.txt

# Run the commands of the control plane, not only log them
sudo ppreview agent cloud connect --url https://cloud.example.com --server server-a --token-stdin --mode execute

# Stop reporting
sudo ppreview agent cloud disconnect
```

| Option | Description | Default |
|--------|-------------|---------|
| `--url` | Base URL of the control plane: https, or http on localhost only | - |
| `--server` | Name of this server in the control plane | - |
| `--token-stdin` | Read the token from the first line of stdin (asks for it on a terminal) | - |
| `--token` | The token. It stays in the shell history: prefer `--token-stdin`, or the `PPREVIEW_CLOUD_TOKEN` variable (`sudo --preserve-env=PPREVIEW_CLOUD_TOKEN`) | `PPREVIEW_CLOUD_TOKEN` |
| `--mode` | `read-only`, `dry-run` or `execute` (see [Control plane](#control-plane-cloud)) | the mode of the current `[cloud]`, else `dry-run` |
| `-c`, `--config` | Config to change | `/etc/ppreview/config.toml` |
| `--no-restart` | Change the config, do not restart the agent | `false` |

A new `connect` replaces the URL, the server and the token, and keeps the mode and the interval unless `--mode` is given. A bad value prints the error of the config check (`cloud.url must use https ...`, `cloud.token is required`, ...) and changes nothing.

### `ppreview agent upgrade` / `ppreview agent update`

Upgrade `ppreview` and DDEV on the server in one command. `update` is an alias for `upgrade`.

Steps:
1. **Check for updates** — reads all the published versions with `npm view ppreview versions --json` and selects the highest stable version that is newer than the installed one
2. **Install** — runs `npm install -g ppreview@<version>` with the selected version, then runs the new binary for the next steps. A failure is reported as a warning and does not stop the upgrade
3. **Migrations** — runs any pending server migrations (forward-only, idempotent). Then it applies a changed `[tls] domains` list (see [More domains](#more-domains-tls-domains)), at each run
4. **DDEV** — reads the versions of the `ddev` package with `apt-cache madison ddev`, selects the highest stable version that is newer than the installed one, and installs it with `apt-get install -y ddev=<version>`. Skipped when DDEV is not installed; a failure is reported as a warning and does not stop the upgrade
5. **Running projects** — restarts the running DDEV projects when the DDEV version changed (see below)
6. **Restart** — restarts the `ppreview-agent` systemd service

The upgrade selects only stable `MAJOR.MINOR.PATCH` versions. It ignores prereleases and other versions. For DDEV, it compares the apt version without its epoch (`1:1.24.3` is `1.24.3`).

With `--auto`, the upgrade selects only the versions without breaking changes:

- On 1.x and later, the highest newer version with the same major number. `1.24.3` can go to `1.26.0`, never to `2.0.0`.
- On 0.x, the highest newer version with the same minor number. `0.2.3` can go to `0.2.5`, never to `0.3.0`: on 0.x, a breaking change gives a minor bump.

The same rule applies to `ppreview` and to DDEV. All other steps stay the same.

Only one upgrade runs at a time. The upgrade takes an exclusive lock (`flock`) on `/run/ppreview-upgrade.lock`, and the kernel releases it when the upgrade process stops. When another upgrade holds the lock, `--auto` changes nothing and exits with code 0, and a manual upgrade changes nothing and exits with code 1. `--dry-run` does not take the lock.

DDEV is updated here rather than by `unattended-upgrades` on purpose: the upgrade selects its version with the rule above, and restarts the running projects after it.

A running project keeps its old containers after a DDEV upgrade. For example, it keeps the old `ddev-webserver` image and its PHP version. To apply the new DDEV at once, step 5 does these operations:

- It finds the running projects with `ddev list`. It does not start stopped or paused projects. They get the new images at their next start.
- It downloads the new images with `ddev utility download-images` while the projects still run. If the download fails, it shows a warning and continues.
- It restarts the projects with `ddev restart`, one at a time. Only one project is down at a time.
- During its restart, a project has the status `starting` in the agent database. The idle sweep and `max_running_projects` do not stop it, and the waiting page does not start it again. If a project is already `starting` or `destroying`, the step skips it.
- If a restart fails, the step shows a warning and continues with the next project. At the end, it lists the projects that failed. The upgrade restarts the service, then exits with code 1.

The step does nothing when the DDEV version did not change or when the apt install failed. With `--dry-run`, it shows the selected versions and the projects that it would restart, and changes nothing. A dry run reads the apt lists but does not refresh them.

The first restart after a DDEV version change can also recreate the `ddev-router` container. All previews can then stop for a few seconds, one time.

Fresh servers set up with `ppreview agent setup` have all migrations automatically marked as applied, so migrations only run when needed on existing deployments.

```bash
# Upgrade to the latest version (recommended)
sudo ppreview agent upgrade

# Preview what would be done without making changes
sudo ppreview agent upgrade --dry-run

# Show the versions that the weekly timer would install, without changes
sudo ppreview agent upgrade --auto --dry-run

# List all migrations and their status (no install or restart)
ppreview agent upgrade --list
```

Example `--list` output:

```
✓ 0001__ddev_apt_repo     Migrate DDEV from manual tarball to apt repository   (applied)
✓ 0002__mkcert_ddev_user  Install mkcert CA in the ddev user trust store       (applied)
```

Migration state is stored in `/etc/ppreview/.migrations.json` and updated after each individual migration, so a partial failure leaves the state consistent.

#### Automatic upgrade

Setup enables the `ppreview-upgrade.timer` systemd timer. Each week, at a random time in a 24-hour window, it starts the `ppreview-upgrade` service, which runs `ppreview agent upgrade --auto` as root. When the server was off at the planned time, the timer starts the service at the next boot. Migration `0026__upgrade_timer` adds the timer to a server set up before it.

The automatic upgrade never installs a version with breaking changes: a new major version, or a new minor version on 0.x. Install these versions with `sudo ppreview agent upgrade`, when you can watch the result.

```bash
# Show the result of each run
journalctl -u ppreview-upgrade

# Show the next run
systemctl list-timers ppreview-upgrade.timer

# Disable the automatic upgrade
sudo systemctl disable --now ppreview-upgrade.timer
```

When a project does not restart, the run exits with code 1, and systemd shows the `ppreview-upgrade` service as failed.

### Migrate from Trafic

ppreview was called Trafic up to version 0.1.64, with two packages: `@studiometa/trafic-cli` and `@studiometa/trafic-agent`. To move a server that runs `@studiometa/trafic-agent`, run these commands once, as a user with sudo:

```bash
sudo npm install -g ppreview
sudo ppreview agent upgrade
sudo npm rm -g @studiometa/trafic-agent
```

`ppreview agent upgrade` reads the migration state at its old path, `/etc/trafic/.migrations.json`, and runs the migration `0024__rename_from_trafic` first. This migration:

1. Stops and removes the `trafic-agent` service.
2. Moves `/etc/trafic` to `/etc/ppreview`, `/var/lib/trafic` to `/var/lib/ppreview` and `/var/backups/trafic` to `/var/backups/ppreview`, and changes these paths in `config.toml` (`db_path`, `[backup] dir`). Other values stay as they are.
3. Installs and starts the `ppreview-agent` service.
4. Writes the Traefik files with the new names (`static_config.ppreview.yaml`, `custom-global-config/ppreview.yaml`, `custom-global-config/0-ppreview-tls.yaml`, `router-compose.ppreview.yaml`), with the middlewares and routers `ppreview-*`, and removes the old files. Then it recreates `ddev-router` through the start of a running project: all previews stop for a few seconds, one time.
5. Installs the Docker firewall as `ppreview-docker-firewall.service` with the chain `PPREVIEW-DOCKER-USER`, then removes the old unit, script and chain.
6. Renames the other files that setup wrote: `/etc/ssh/sshd_config.d/ppreview.conf`, `/etc/security/limits.d/ppreview.conf`, `/etc/dnsmasq.d/ppreview.conf`, `/etc/sudoers.d/ppreview-ddev` and `/etc/cron.d/ppreview-docker-prune`.

If `/etc/ppreview`, `/var/lib/ppreview` or `/var/backups/ppreview` already exists next to its old directory, the migration stops and changes nothing more: merge the two directories, then run `sudo ppreview agent upgrade` again. A tool that reads the agent database must use the new path, `/var/lib/ppreview/db.sqlite`.

In the projects, rename `.ddev/config.trafic.yaml` to `.ddev/config.ppreview.yaml`, and replace `npx @studiometa/trafic-cli` with `npx ppreview` in the CI jobs.

## Configuration

Setup writes `/etc/ppreview/config.toml`. Edit it, then run `sudo systemctl restart ppreview-agent`. See [examples/config.toml](../examples/config.toml) for every key.

Without `--config`, the agent reads the first file it finds of `/etc/ppreview/config.toml`, `./config.toml` and `./ppreview.toml`. When there is none, it uses the defaults.

```toml
# Required: TLD for DDEV projects
tld = "previews.example.com"

# Agent HTTP server port (default: 9876)
port = 9876

# Must match ppreview deploy --projects-dir (default: /home/ddev/www)
projects_dir = "/home/ddev/www"

# Scale-to-zero: stop idle projects after this duration (default: 30m; setup writes 4h)
idle_timeout = "4h"

# Idle, running-limit and scheduled-removal sweeps (default: 5m)
idle_check_interval = "5m"

# Most projects running at the same time (default: 0, no limit)
max_running_projects = 8

# Backups made by `ppreview agent destroy --backup`
[backup]
dir = "/var/backups/ppreview"  # default
retain_days = 14             # default; older backups are removed

# Authentication
[auth]
default_policy = "basic"  # allow, deny, basic, or token; basic also accepts the tokens

# Proxies in front of the agent (default: 1 = ddev-router/Traefik alone).
# Raise by one for each extra proxy: a CDN or load balancer ahead of
# Traefik makes it 2. Set this before using allowed_ips — it decides which
# X-Forwarded-For entry is treated as the client address.
trusted_proxy_hops = 1

# IP whitelist (bypasses auth)
allowed_ips = ["192.168.1.0/24", "10.0.0.0/8"]

# Bearer tokens for CI/API access
tokens = ["your-ci-token"]

# Basic auth credentials, as "user:password" or { username, password } tables
basic_auth = ["user:password"]

# Per-hostname rules (first match wins, after the global allowed_ips)
[[auth.rules]]
match = "*.public.*"
policy = "allow"

[[auth.rules]]
match = "admin.*"
policy = "basic"
allowed_ips = ["203.0.113.0/24"]  # optional: these IPs skip basic auth

# Optional: one wildcard certificate instead of one per preview.
# See the TLS section below.
[tls]
dns_provider = "cloudflare"
# Optional: other domains of the projects, each with its wildcard
domains = ["example.org"]

[tls.dns_env]
CF_DNS_API_TOKEN = "..."

# Optional: report to a control plane. See the Control plane section below.
[cloud]
url = "https://cloud.example.com"
token = "..."
server = "server-a"
```

## Per-project configuration

Create `.ddev/config.ppreview.yaml` in your project:

```yaml
# Override auth policy for this project
auth_policy: allow  # allow, deny, basic, or token

# Override idle timeout (or disable with "never")
idle_timeout: never
```

- `idle_timeout` replaces the global `idle_timeout` for this project, shorter or longer. The idle sweep reads it at each check.
- `auth_policy` replaces only `default_policy`. The global `allowed_ips` and a matching `[[auth.rules]]` still apply first.
- The agent reads `auth_policy` again when the file changes, for example after a deploy. You do not need to restart the agent.

## Scale-to-zero

Every `idle_check_interval`, the idle sweep stops each running project that had no request for its `idle_timeout`. At each sweep, the agent also compares `ddev list` with its database. A project that DDEV shows up (`running`, `starting` or `unhealthy`) while the database says `stopped`, or has no row for it, started outside the agent, for example with `ddev start` by hand. The agent sets it to `running` with a last access of now, and logs `Set <name> to running`. A later sweep stops it after its idle timeout, also when `max_running_projects` is `0`. A project that the database says runs while DDEV shows it down gets the status `stopped`. A project that the agent is starting or removing keeps its status. Servers deployed before this change need no migration: the next sweep corrects their database.

## Running project limit

`max_running_projects` limits how many projects run at the same time, so that a burst of traffic on many previews does not use all the memory of the server. Unset or `0` means no limit.

- Before the waiting page starts a stopped project, the agent counts the running projects: the projects that `ddev list` shows up, and the projects the agent is starting. The project to start is one of them. Over the limit, it stops the running projects with the oldest access first. When many previews start at the same time, each start frees its own slot.
- `ppreview deploy` starts the project with [`ppreview agent start-project`](#ppreview-agent-start-project), which applies the same rule before `ddev start`.
- A project started outside the agent (`ddev start` by hand, or a deploy with an older CLI) is not checked before it starts. The idle sweep (every `idle_check_interval`) stops the projects with the oldest access until the server is back under the limit. Such a project counts as accessed when the sweep first sees it (see [Scale-to-zero](#scale-to-zero)), so it is not the first one stopped.
- Projects with `idle_timeout: never` are never stopped by this rule. When no other project can be stopped, the agent starts the project anyway and logs a warning.
- A project that `ppreview agent destroy` is removing (also from a scheduled removal) is never stopped by this rule or by the idle sweep: its backup starts the project, and a stop would fail the backup. It still counts as running.
- A start that the agent service did not finish (the service restarted during `ddev start`) does not keep its slot: when the service starts again, it sets the project back to `running`, and the idle sweep checks it against DDEV.

## Project hostnames

The agent finds the project of a request from its hostname: for forward auth (the project's `auth_policy`), for the access log and the last access, and for the waiting page. It reads the DDEV config of each project in DDEV's project list:

1. `.ddev/config.yaml`
2. Each `.ddev/config.*.yaml` (and `.yml`), in lexicographic order, like DDEV

The keys are `name`, `project_tld`, `additional_hostnames` and `additional_fqdns`. A later file replaces `name` and `project_tld`, and adds its items to the two lists. A file with `override_config: true` replaces the lists that it sets. The keys that it does not set keep their values. So the `config.local.yaml` that `ppreview deploy` writes (`name` and `override_config: true`) keeps the hostnames of `config.yaml`.

A project has these hostnames:

| Hostname | From |
|---|---|
| `<name>.<tld>` | `name` |
| `<h>.<tld>` | each `additional_hostnames` entry `h` |
| `<fqdn>` | each `additional_fqdns` entry, as it is |

`<tld>` is the project's `project_tld`, else the global `tld`. Example:

```yaml
# .ddev/config.yaml
name: acme
project_tld: example.org
additional_hostnames: ["www", "*.demo"]
additional_fqdns:
  - acme.example.net
```

This project has `acme.example.org`, `www.example.org`, `*.demo.example.org` and `acme.example.net`.

- An entry that starts with `*.` is a wildcard. The `*` matches one label, like the `HostRegexp` rule that DDEV gives Traefik: `shop.demo.example.org` matches, `demo.example.org` and `a.b.demo.example.org` do not.
- An exact hostname comes before a wildcard. A longer wildcard comes before a shorter one. When two projects have the same hostname, the first project in DDEV's project list gets it.
- The reader reads only these top-level keys: scalars, flow lists (`[a, "b"]`) and block lists (`- a`). It is not a full YAML parser. It ignores an entry that is not a hostname.
- The agent reads the config again when DDEV's `project_list.yaml` changes. It also checks the modification time and size of the config files at most every 2 seconds, and reads again the files of a project that changed. So a deploy that changes `.ddev/config*.yaml` applies without an agent restart.
- `[[auth.rules]]` match the hostname of the request, not the project. A rule for `*.example.org` applies to all the hosts under it.
- For HTTPS on a project TLD or an FQDN, see [More domains](#more-domains-tls-domains). Without it, Traefik asks Let's Encrypt for one certificate per hostname, and it cannot get one for a wildcard hostname.

## How it works

```
HTTPS request
     │
     ▼
Traefik (DDEV router)
     │
     ├─► forwardAuth → ppreview agent
     │        │
     │        ├─► 200 OK → DDEV project
     │        └─► 401 → Basic auth prompt
     │
     └─► 502 error → errors middleware → ppreview agent
                          │
                          ├─► known project → Waiting page + auto-start
                          ├─► project being removed → Error page (503)
                          └─► unknown → Error page
```

The agent:
1. Handles forward auth requests from Traefik
2. Checks IP whitelist, tokens, or basic auth
3. Tracks project activity for scale-to-zero
4. Starts stopped projects when requested
5. Shows a waiting page while projects start
6. Removes projects whose [scheduled removal](#scheduled-removals) is due

## Control plane (`[cloud]`)

With a `[cloud]` section, the agent reports the state of the server to a control plane, and runs the commands that the control plane sends back. Without it, the agent does not report.

```toml
[cloud]
# Base URL of the control plane: https, or http on localhost only
url = "https://cloud.example.com"
# Token of this server, given by the control plane. Keep the config at mode 640
token = "..."
# Name of this server in the control plane
server = "server-a"
# Seconds between two reports (default: 10, at least 5). The control plane can
# ask for another interval in each response
interval = 10
# What the agent does with the commands: "read-only" (refuse them), "dry-run"
# (log them and report them done; the default) or "execute" (run them)
mode = "dry-run"
```

The agent opens every connection: the server needs no inbound port. Every `interval`, it POSTs a report to `<url>/api/agent/report` with `Authorization: Bearer <token>`: the agent version, the `tld`, its mode, its projects and scheduled removals (from its database), the disk of `projects_dir`, the memory and the load. The response carries the commands to run and the next interval. The commands run one at a time, in the background; the reports go on meanwhile, and the next report carries each result (the end of the output, at most 4,000 characters). A report that fails is logged and retried at the next interval: the previews do not depend on the control plane.

The control plane also has a mode, and the stricter of the two wins: a control plane cannot make an agent run commands that its config does not allow. A control plane that sends no mode counts as a dry run. The agent accepts only these commands, on a project that its database knows:

| Command | What the agent runs, as `ddev` |
|---|---|
| `start` | `ppreview agent start-project <project>` (within `max_running_projects`, as a deploy does) |
| `stop` | `ddev stop <project>`, then sets the project to `stopped` |
| `restart` | the stop, then the start |
| `restart-router` | `ddev start` on the most recently accessed running project (or the most recently accessed one), so that DDEV rebuilds `ddev-router` |

A stop or a restart of a project that the agent is starting or removing is refused. The types of the protocol are in the [`@ppreview/protocol`](../packages/protocol/) package, with no dependency, for the control plane.

Write the section with [`ppreview agent cloud connect`](#ppreview-agent-cloud-connect--ppreview-agent-cloud-disconnect), or edit it by hand and apply it with `sudo systemctl restart ppreview-agent`.

#### Connect a new server

On a fresh Ubuntu 24.04 server with the wildcard DNS of its TLD, as a user with sudo: install Node.js 24, install ppreview, set the server up, then connect it. Only the npm package is needed.

```bash
# Node.js 24 from NodeSource (setup keeps it updated with unattended-upgrades)
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs

# The CLI and the agent, then the server setup (Docker, DDEV, service, hardening)
sudo npm install -g ppreview
sudo ppreview agent setup --tld=previews.example.com --email=admin@example.com

# Report to the control plane: paste the token of the server when asked
sudo ppreview agent cloud connect --url https://cloud.example.com --server server-a --token-stdin
```

A server set up already only needs the last command. `ppreview setup --host` sets a server up over SSH instead (see the [CLI README](../packages/ppreview/README.md#ppreview-setup)); then run the last command on the server. The commands show in `journalctl -u ppreview-agent` as `[cloud] [execute] …` or `[cloud] [dry-run] …`.

A server that ran the former separate reporter service (`ppreview-reporter.service`, with `CLOUD_URL`, `CLOUD_TOKEN`, `SERVER_NAME` and `REPORTER_MODE` in its environment file) moves to `[cloud]` with `sudo ppreview agent upgrade`: migration `0028__cloud_reporter_to_agent` writes these settings as a `[cloud]` section, then stops and removes the service, its drop-ins and its directory. When a value is missing or not valid, it changes nothing and says why.

## Endpoints

All internal endpoints are prefixed with `__` so they cannot collide with a
project's own paths. Everything else is treated as a request for a project.

| Endpoint | Description |
|----------|-------------|
| `GET /__auth__` | Forward auth for Traefik. `200` allows, `401` prompts for basic auth |
| `GET /__status__?project=<name>` | Project status as JSON, for the waiting page to poll |
| `GET /__health__` | Agent health and version |
| anything else | Waiting page for a known project, error page otherwise |

## TLS

Traefik obtains the certificates, and `setup --email` is what turns that on:

```bash
ppreview setup --host server.example.com --tld previews.example.com \
  --email admin@example.com
```

Without an email, projects are served with a locally trusted mkcert
certificate, which is fine behind a proxy that terminates TLS itself but shows
a browser warning if used directly.

There are two modes.

### Per-host certificates (default)

DDEV puts `certResolver: acme-tlsChallenge` on every project router, so
Traefik asks Let's Encrypt for one certificate per project hostname on first
use — previews included.

Let's Encrypt allows **50 new certificates per registered domain per 7 days**.
Each preview hostname is a new certificate, so an environment that churns fast
hits the ceiling, and every host that misses out is served with Traefik's
self-signed default certificate until the window clears. Renewals do not count
against the limit.

### Wildcard certificate (DNS-01)

One `*.<tld>` certificate covers every preview, so the per-hostname quota
stops being a factor. It needs a DNS-01 challenge, which needs an API token
for the DNS zone.

```toml
[tls]
# Provider name from the Traefik/lego DNS provider list
dns_provider = "cloudflare"

# Optional: use the Let's Encrypt staging CA for a first test
# ca_server = "https://acme-staging-v02.api.letsencrypt.org/directory"

[tls.dns_env]
CF_DNS_API_TOKEN = "..."
```

`setup` can write that section for you:

```bash
ppreview setup --host server.example.com --tld previews.example.com \
  --email admin@example.com \
  --dns-provider cloudflare --dns-env CF_DNS_API_TOKEN=...
```

`--email` is required with `--dns-provider`: Let's Encrypt refuses an ACME
account without one. The credentials land in
`/home/ddev/.ddev/router-compose.ppreview.yaml` (mode 600), which is what puts
them in the router container's environment where lego reads them.

**Rollout on an existing server:**

1. Add the `[tls]` section to `/etc/ppreview/config.toml`
2. Run `sudo ppreview agent upgrade`

Migration `0016__wildcard_dns_challenge` writes the Traefik files, removes the
router container and starts one running project. DDEV regenerates the static
config on any project start, but reads `router-compose.*.yaml` only when it
recreates the router, so the removal is what gets the credentials into the
container. The router is back within seconds. With no project running, the
next deploy applies it. `sudo ppreview agent audit` reports whether the certificate
was issued.

The first order takes about a minute after the router starts: lego waits for
the challenge record to propagate before Let's Encrypt looks for it.

**What the agent writes:**

| File | Purpose |
|------|---------|
| `~/.ddev/traefik/static_config.ppreview.yaml` | The `acme-dns` resolver, its storage and the DNS challenge settings |
| `~/.ddev/traefik/custom-global-config/0-ppreview-tls.yaml` | The default TLS store asking for `<tld>` and `*.<tld>`, and each `[tls] domains` entry with its wildcard |
| `~/.ddev/router-compose.ppreview.yaml` | The provider credentials on the router container. The file exists on every server: it also gives the router `restart: unless-stopped`, and mounts `router-healthcheck.ppreview.sh` over `/healthcheck.sh` |
| `~/.ddev/router-healthcheck.ppreview.sh` | ppreview's copy of DDEV's router health check (from `ddev-traefik-router` v1.25.6). DDEV's script counts the routers that Traefik loaded, and Traefik loads one copy of DDEV's fallback routers per entry point with ppreview's middlewares, so the count never matched and each `ddev start` waited 60 seconds. This copy counts each router definition once. Servers set up before get it from migration `0027__router_healthcheck` |

The `0-` prefix is load-bearing. Traefik's file provider keeps the **first**
`tls.stores.default` it reads in directory order and logs "TLS store default
already configured, skipping" for every later file — and DDEV writes an empty
one in `default_config.yaml`.

`use_letsencrypt` stays on, and DDEV keeps writing a certificate resolver on
every project router. That costs nothing: Traefik skips a per-host ACME
request once the default store already holds a certificate matching the host,
wildcards included. So the quota use stops on its own as soon as the wildcard
is issued.

**Token scope, and the spare-zone pattern.** For Cloudflare the token needs
`Zone:DNS:Edit` on the zone holding the TXT record. That is a token that can
rewrite DNS for a production zone, sitting on a preview server. lego follows
CNAMEs when it looks for `_acme-challenge`, so the challenge can be delegated
to a zone nothing else uses:

```
_acme-challenge.previews.example.com.  CNAME  _acme-challenge.example-acme.net.
```

Scope the token to `example-acme.net` alone. A leak then costs a throwaway
zone rather than the production one.

**`*.<tld>` covers one label only.** `*.previews.example.com` matches
`my-app.previews.example.com` but not `a.b.previews.example.com`. A preview
name with a dot in it falls back to per-host issuance.

**A first test should use staging.** Set `ca_server` to
`https://acme-staging-v02.api.letsencrypt.org/directory`, run the rollout and
check the router log. Staging certificates are not trusted by browsers — that
is the point: a wrong token or an unreachable zone costs nothing in quota.
Switching to production afterwards is the case below.

**Changing `[tls]` later.** Editing `ca_server` or the DNS provider only
changes the config file. The Traefik files carry the old values until they are
rewritten, which today means re-running `setup` — the migration runs once per
server and does nothing on a second `upgrade`. A change of `domains` is
different: `sudo ppreview agent upgrade` applies it (see below). A staging certificate also has
to be discarded before the switch to production: Traefik keeps it in
`acme-dns.json` in the `ddev-global-cache` volume and serves it until renewal,
so delete that file as well.

### More domains (`[tls] domains`)

A project can have its own TLD (`project_tld`) or FQDNs (`additional_fqdns`), see [Project hostnames](#project-hostnames). The wildcard `*.<tld>` does not cover them. List their domains in `[tls] domains`:

```toml
[tls]
dns_provider = "cloudflare"
domains = ["example.org", "demo.example.net"]
```

Each entry adds `<domain>` and `*.<domain>` to the certificate of the default TLS store, next to `<tld>` and `*.<tld>`:

- Write the domain without `*.`: the agent adds the wildcard. A wildcard covers one label. For `*.demo` in `additional_hostnames` with `project_tld: example.org`, the hosts are `<x>.demo.example.org`: list `demo.example.org`.
- `domains` needs `dns_provider`. The DNS provider token must be able to write the TXT records of each domain (or of the zone that its `_acme-challenge` CNAME points to).
- `ppreview agent start` and `destroy` stop with an error when an entry is not a lower-case domain name or starts with `*.`, or when `dns_provider` is missing.

Why one certificate: a Traefik TLS store has one `defaultGeneratedCert`, with one `domain` (one `main` and its `sans`). So the domains are more names (SANs) of the same certificate. Traefik asks for all the names in one ACME order. If the provider cannot write the TXT record of one name, the order fails for all the names. Traefik then keeps the certificate it had before in `acme-dns.json`, and serves it until it expires. Test a new domain with the staging CA first. Let's Encrypt accepts up to 100 names in one certificate.

**Apply a changed list:**

1. Edit `domains` in `/etc/ppreview/config.toml`
2. Run `sudo ppreview agent upgrade`

At each run, after the migrations, the upgrade compares the TLS store with the config. When they are different, it writes the store, then runs `ddev start` on one running project: DDEV copies `custom-global-config/` into the router at each start. The router is not recreated, because the credentials did not change. With no project running, the next project start applies it. The weekly automatic upgrade does the same. A `setup` run also writes the store, and the next project start applies it. A restart of the agent does not apply it: the agent only logs a warning when the store does not ask for a listed domain. `sudo ppreview agent audit` shows one `Certificate for <domain>` check for each entry.

### Turning Let's Encrypt off

Disabling it does not discard certificates already issued. Traefik keeps them
in `acme.json` in the `ddev-global-cache` volume and serves them again after a
restart, so `configureDdev` deletes that storage when Let's Encrypt is
disabled.

## Network exposure

**`ufw default deny incoming` does not cover the ports Docker publishes.**
Docker adds its rules to `nat/PREROUTING` and the `DOCKER` chain of `FORWARD`,
both of which are evaluated before UFW's chains. So the ports ddev-router
publishes are reachable from the internet whatever UFW says about them, and
`ufw status` will not tell you otherwise.

`setup` opens 22, 80 and 443, and 9876 for the agent from the Docker bridge only. Those rules are accurate. What they do **not** do is close the other ports that ddev-router publishes:

| Port | Service | From outside |
|------|---------|--------------|
| 8025, 8026 | Mailpit | Open, behind forward auth |
| 8142, 8143 | xhgui | Open, behind forward auth |
| any | A DDEV add-on with `HTTP_EXPOSE` or `HTTPS_EXPOSE`: Elasticsearch (9200, 9201), Tika (9998, 9999), Solr, OpenSearch, Adminer… | Closed |

The tool ports are DDEV's defaults; `setup` reads the actual ones from `ddev config global`. An add-on port gets its own Traefik entry point, which DDEV creates when the add-on starts. That entry point has no forward auth, so without the rules below the port answers anyone who can reach it.

Two layers apply:

1. **`DOCKER-USER` rules**, installed by `setup`. That is the chain Docker jumps to first in `FORWARD` and never flushes, so it is the only host-level hook that can filter a published port. The rules close every port Docker publishes to traffic from outside Docker's networks, except the ports that have forward auth: the router's HTTP and HTTPS ports (`router-http-port` and `router-https-port`, 80 and 443 by default) and DDEV's tool ports (Mailpit, xhgui). A new add-on port is closed without any change to ppreview.

   - A tool port is allowed only when its entry point carries `ppreview-auth@file` in the Traefik static config that ppreview writes (`/home/ddev/.ddev/traefik/static_config.ppreview.yaml`). The firewall reads the ports from that file, so it cannot open a port that has no forward auth.
   - They drop only packets that Docker has DNAT'd (`--ctstate DNAT`), in the original direction. Traffic between containers, outbound traffic from containers and the replies of an allowed connection pass.
   - They match on the *original* destination port (`-m conntrack --ctorigdstport`), because by `FORWARD` the destination has already been rewritten to the container.
   - They apply to every published port, not only to the router: the router's container address changes each time DDEV recreates it. On a ppreview server only ddev-router publishes on 0.0.0.0. A project with `bind_all_interfaces: true` also publishes its web and db ports on 0.0.0.0. The rules close these ports too, which is correct: they skip forward auth.
   - The ports are written into the script. After a change of a router or tool port in `ddev config global`, run `setup` again. When DDEV moves the router to a substitute port (30000-32000) because 80 or 443 is busy, that port is closed.

   The rules live in the `PPREVIEW-DOCKER-USER` chain, with one jump at the top of `DOCKER-USER`. `/usr/local/sbin/ppreview-docker-firewall` rebuilds the chain each time it runs. `ppreview-docker-firewall.service` runs it at boot and after any Docker restart — Docker recreates `DOCKER-USER` empty and nothing else would restore the jump. **They will not appear in `ufw status`.** Inspect them with `iptables -S PPREVIEW-DOCKER-USER` and `ip6tables -S PPREVIEW-DOCKER-USER`.

   Earlier versions dropped a fixed list of ports (the tool ports) instead: Mailpit and xhgui were closed from outside, and add-on ports stayed open. Migration `0022__docker_user_default_deny` replaces that script and removes its per-port rules, including the ports an operator added to `PORTS` by hand. After it, Mailpit and xhgui answer from outside, behind forward auth.

2. **Forward auth**, attached to the router's web entry points and to DDEV's tool entry points. A request to them needs what the project's policy asks for: an allowed IP, basic auth or a token. An earlier version attached it only to 80 and 443, which left xhgui answering from the internet with no authentication at all. Forward auth does not cover add-on entry points: the `DOCKER-USER` rules are what closes them.

Access from the host itself is unaffected: a port bound to 127.0.0.1, or a connection from the host to a published port, does not go through `FORWARD`. So an SSH tunnel to an add-on port still works:

```bash
ssh -L 9200:127.0.0.1:9200 ddev@server.example.com
# then open http://localhost:9200
```

Containers keep their access too: the web container reaches `elasticsearch:9200` over the Docker network.

### A provider firewall is not a substitute

Recommended as an extra layer, but do not rely on it alone. Measured on an OVH
dedicated server with the Edge Firewall enabled and a correct rule denying
these ports: a connection from **another host inside OVH** still completed in
113ms, while a port with nothing listening was dropped and timed out at 12s.
The deny applies to traffic crossing the provider's edge; traffic that never
crosses it is not filtered.

Anyone able to rent a VM from the same provider is inside that blind spot,
which for a large host is a very low bar. That is why the `DOCKER-USER` rules
above exist: they apply to every packet regardless of origin.

On OVH the setting is the Network Firewall in the control panel. Two things to
know: it is *stateless*, so `permit tcp established` is required or return
traffic for outbound connections is dropped, and it is IPv4-only. `setup` does
not configure it — it can neither create nor verify it.

Binding ddev-router to loopback only (`router-bind-all-interfaces=false`)
closes everything at once, but then nothing serves the public and you need a
host proxy in front. That is a reasonable setup; it is just a different one
from what `setup` builds.

## License

MIT — see [LICENSE](https://github.com/weareikko/ppreview/blob/main/LICENSE)
