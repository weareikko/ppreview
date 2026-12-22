# Changelog

All notable changes to this project will be documented in this file. Each pull request adds a fragment in `.changelog/`; the Release workflow folds them in here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.3.5 - 2026-12-22

### Added

- **Agent**: Report the state of the server to a control plane and run the `start`, `stop`, `restart` and `restart-router` commands it sends back, with a new `[cloud]` section (`url`, `token`, `server`, `interval`, `mode`). Outgoing HTTPS only; `mode` caps the commands at `read-only`, `dry-run` (default) or `execute` ([#140])
- **Agent**: `ppreview agent cloud connect --url <url> --server <name> --token-stdin` writes or replaces the `[cloud]` section (atomic, other lines kept) and restarts the agent; `ppreview agent cloud disconnect` removes it. The token can also come from `--token` or `PPREVIEW_CLOUD_TOKEN` ([#140])
- **Agent**: Migration `0028__cloud_reporter_to_agent` moves the settings of a separate `ppreview-reporter` service to `[cloud]`, then removes that service ([#140])
- **Protocol**: New `@ppreview/protocol` package with the types of the protocol between the agent and a control plane, without dependency ([#140])

[#140]: https://github.com/weareikko/ppreview/pull/140

## 0.3.4 - 2026-12-22

### Fixed

- **Agent**: `ppreview agent audit` no longer reports a running agent as not running. The check asked systemd for the wrong service name. ([#139])

[#139]: https://github.com/weareikko/ppreview/pull/139

## 0.3.3 - 2026-12-17

### Added

- **Agent**: The agent reads the hostnames of each project from its DDEV config: `.ddev/config.yaml`, then each `.ddev/config.*.yaml` in DDEV's order, with `override_config`. A project gets `<name>.<tld>` and `<h>.<tld>` for each `additional_hostnames` entry, with its own `project_tld` or the global `tld`, and each `additional_fqdns` entry. Forward auth (the project's `auth_policy`), the access log and the waiting page apply to these hostnames. ([#137])
- **Agent**: Wildcard hostnames such as `*.demo` match one label, like the Traefik rule of DDEV. An exact hostname comes before a wildcard. ([#137])
- **Agent**: A deploy that changes `.ddev/config*.yaml` applies its hostnames without an agent restart: the agent checks the modification time of the files at most every 2 seconds. ([#137])
- **Agent**: `[tls] domains = ["example.org"]` adds `<domain>` and `*.<domain>` to the certificate of the default TLS store, next to `<tld>`. It needs `dns_provider`. `ppreview agent upgrade` applies a changed list at each run, and `ppreview agent audit` checks the certificate of each domain. ([#137])

### Fixed

- **Agent**: A new project gets the `auth_policy` of its `.ddev/config.ppreview.yaml` without an agent restart. The agent stopped to see the changes of DDEV's `project_list.yaml` after DDEV replaced the file for the first time, so a new preview got the default policy. ([#136])
- **Agent**: A change to `.ddev/config.ppreview.yaml` (a deploy, for example) applies without an agent restart. ([#136])

[#136]: https://github.com/weareikko/ppreview/pull/136
[#137]: https://github.com/weareikko/ppreview/pull/137

## 0.3.2 - 2026-12-14

### Dependencies

- Update JS-DevTools/npm-publish action to v4.1.6 ([#135])

[#135]: https://github.com/weareikko/ppreview/pull/135

## 0.3.1 - 2026-12-03

### Fixed

- **Agent**: `ddev start` no longer waits 60 seconds for `ddev-router`, and no longer fails with "ddev-router failed to become ready after 60.0s". DDEV's router health check compares the routers in its config files with the routers that Traefik loaded, and Traefik loads one copy of DDEV's fallback routers for each entry point that has the ppreview middlewares: the counts never matched, so each check waited its full timeout. The router compose override now mounts ppreview's copy of the health check (`/home/ddev/.ddev/router-healthcheck.ppreview.sh`), which counts each router definition once. Migration `0027__router_healthcheck` writes it on existing servers and copies it into the running router, with no restart ([#132])
- **Agent**: `ppreview agent start-project` runs `ddev start` for a running project when `ddev-router` does not exist or is not healthy. The project containers stay up when the router is removed, so DDEV still shows the project running, but no request reaches it. Before, the command kept the project as it was, and only `ddev start` created the router again ([#132])

[#132]: https://github.com/weareikko/ppreview/pull/132

## 0.3.0 - 2026-12-02

### Added

- **Agent**: `ppreview agent audit` compares the threads of the `ddev` user with its `nproc` limit (`ddev threads` check). It warns above 75% of the limit and fails above 90%. At the limit, deploys fail in `git fetch` or `mkcert` ([#128])
- **Agent**: Add `ppreview agent start-project <name>`. It starts a project the way the waiting page does: the project has the status `starting` during the start, so the idle sweep and `max_running_projects` do not stop it and a scheduled removal waits. Over `max_running_projects`, it first stops the projects with the oldest access. Then it runs `ddev start` (unless the project runs) and records the project as running and accessed now. It waits for a start by another process, and fails for a project that `ppreview agent destroy` is removing ([#128])
- **Agent**: `ppreview agent status` shows each project: its status in the agent database and in DDEV, its last access, its scheduled removal, a `drift` flag when the two statuses disagree and a `stale` flag for a `starting` or `destroying` status whose process is gone. It opens the database read-only. `--json` prints the same state as JSON. `docs/agent.md` documents this format as a public contract ([#128])
- **Agent**: `ppreview agent export --dir <dir>` writes the state of the agent as files: `projects.json` (the output of `ppreview agent status --json`), `scheduled-destroys.json` and `access-logs.ndjson`. `--since` sets the period of the access logs (default `7d`, `30d` at most). `docs/agent.md` documents these formats as a public contract ([#128])
- **Agent**: `ppreview agent upgrade --auto` installs only the versions of ppreview and DDEV without breaking changes: the highest newer version with the same major number, or with the same minor number on 0.x. A server on ppreview `0.2.3` gets the highest `0.2.x`, never `0.3.0`, and a server on DDEV `1.24.3` gets the highest `1.x.y`, never `2.0.0`. `--auto --dry-run` shows the selected versions and changes nothing ([#128])
- **Agent**: A weekly systemd timer, `ppreview-upgrade.timer`, runs `ppreview agent upgrade --auto` as root. Setup enables it, and the new migration `0026__upgrade_timer` adds it to existing servers. Read the result of each run with `journalctl -u ppreview-upgrade`, and disable it with `sudo systemctl disable --now ppreview-upgrade.timer`. See [Automatic upgrade](docs/agent.md#automatic-upgrade) ([#128])

### Changed

- **Breaking**: **CLI**: `ppreview deploy` starts the project with `ppreview agent start-project` instead of `ddev start`. The deploy now applies `max_running_projects`, and the idle sweep stops the deployed project after its idle timeout. Run `sudo ppreview agent upgrade` on the server before you use this CLI version: an older agent does not know the command, and the deploy fails with `Unknown command: start-project` ([#128])
- **Agent**: A scheduled removal waits while the agent starts the project ([#128])
- **Agent**: `ppreview agent upgrade` installs the exact version that it selects from all the published stable versions (`npm install -g ppreview@<version>`, `apt-get install -y ddev=<version>`), instead of `ppreview@latest` and `apt-get install --only-upgrade ddev`. It ignores prereleases ([#128])
- **Agent**: `ppreview agent upgrade` takes a lock on `/run/ppreview-upgrade.lock`, so two upgrades never run at the same time. When another upgrade holds the lock, it changes nothing and exits with code 1 (code 0 with `--auto`) ([#128])
- **Agent**: When a running project does not restart after a DDEV upgrade, `ppreview agent upgrade` still restarts the service, then exits with code 1 ([#128])
- **Agent**: A failed `npm install` during `ppreview agent upgrade` is a warning: the upgrade continues with the migrations, DDEV and the service restart ([#128])

### Fixed

- **Agent**: The idle sweep stops the projects that `ppreview deploy` started. At each sweep, a project that `ddev list` shows up while the agent database says `stopped`, or has no row for it, gets the status `running` and a last access of now. The sweep then stops it after its idle timeout, also when `max_running_projects` is `0`. Before, the sweep examined only the rows with the status `running`, so a deployed project never stopped. Servers deployed before this change need no migration: the next sweep corrects their database ([#128])
- **Agent**: The idle sweep logs each status that it corrects from `ddev list` ([#128])
- **Agent**: The idle scheduler skips a sweep while the previous sweep still runs, and logs it. A sweep stops the projects one at a time, so it can take longer than `idle_check_interval`. Before, two sweeps could run at the same time and stop the same projects twice ([#128])

[#128]: https://github.com/weareikko/ppreview/pull/128

## 0.2.3 - 2026-11-23

### Dependencies

- Update weareikko/code-review action to v0.11.3 ([#115])

[#115]: https://github.com/weareikko/ppreview/pull/115

## 0.2.2 - 2026-11-20

### Fixed

- **Agent**: Migration `0025__purge_trafic_volume_files` finds the old Trafic files with `find` instead of `ls`. With `ls`, a glob that matched nothing made the command fail, and the migration removed nothing, as on a server where only `static_config.trafic.yaml` was left in the volume ([#118])

[#118]: https://github.com/weareikko/ppreview/pull/118

## 0.2.1 - 2026-11-20

### Fixed

- **Agent**: The router no longer loads the old `trafic-*` middlewares and routers after the rename. DDEV copies `~/.ddev/traefik` into the `ddev-global-cache` volume but never removes a file there, so the Trafic files that migration `0024__rename_from_trafic` removed from `~/.ddev/traefik` stayed in the volume, and Traefik kept loading them next to the `ppreview-*` ones. Migration `0025__purge_trafic_volume_files` removes them from the volume and restarts `ddev-router` ([#117])

[#117]: https://github.com/weareikko/ppreview/pull/117

## 0.2.0 - 2026-11-19

### Changed

- **Breaking**: Trafic is now ppreview, in one npm package, `ppreview`, which holds the CLI and the agent. It replaces `@studiometa/trafic-cli` and `@studiometa/trafic-agent`. In CI, run `npx ppreview deploy` instead of `npx @studiometa/trafic-cli deploy`, with the same options. On the server, the agent commands are `ppreview agent <command>` (`ppreview agent upgrade`, `ppreview agent destroy`…) instead of `trafic-agent <command>`, and `ppreview agent upgrade` installs `ppreview@latest`. The repository is now `weareikko/ppreview` ([#116])
- **Breaking**: The server uses the ppreview names: `/etc/ppreview/config.toml`, `/var/lib/ppreview/db.sqlite`, `/var/backups/ppreview`, the `ppreview-agent` and `ppreview-docker-firewall` systemd units, the `PPREVIEW-DOCKER-USER` iptables chain, the Traefik files `static_config.ppreview.yaml`, `custom-global-config/ppreview.yaml`, `custom-global-config/0-ppreview-tls.yaml` and `router-compose.ppreview.yaml`, and the Traefik middlewares and routers `ppreview-*`. To move a server once, run `sudo npm install -g ppreview && sudo ppreview agent upgrade`, then `sudo npm rm -g @studiometa/trafic-agent`: the new migration `0024__rename_from_trafic` moves the files, replaces the service and recreates `ddev-router`, so all previews stop for a few seconds. See [Migrate from Trafic](docs/agent.md#migrate-from-trafic) ([#116])
- **Breaking**: The per-project config file is `.ddev/config.ppreview.yaml` instead of `.ddev/config.trafic.yaml`, and the agent config fallback is `./ppreview.toml` instead of `./trafic.toml`. Rename these files in your projects ([#116])
- **Breaking**: The forward-auth response header is `X-Ppreview-Project` instead of `X-Trafic-Project`, and the basic auth realm is `ppreview` ([#116])

[#116]: https://github.com/weareikko/ppreview/pull/116

## 0.1.64 - 2026-11-19

### Fixed

- **Agent**: Previews come back after a server reboot without a manual `ddev start`. Docker now starts `ddev-router` again at boot: the router compose override `/home/ddev/.ddev/router-compose.trafic.yaml` exists on every server and sets `restart: unless-stopped` over the `restart: "no"` of DDEV's template. Before, the router stayed down, no request reached the agent, and the waiting page could not start any project. Migration `0023__router_restart_policy` writes the override on existing servers (with the DNS provider credentials where `[tls]` has some) and gives the running router the policy with `docker update`, without a restart ([#114])
- **Agent**: When the service starts, it sets to `stopped` the projects that its database marks `running` but that `ddev list` does not show up. After a reboot, the idle sweep and `max_running_projects` counted projects whose containers were gone ([#114])

[#114]: https://github.com/studiometa/trafic/pull/114

## 0.1.63 - 2026-11-16

### Dependencies

- Update trufflesecurity/trufflehog action to v3.99.9 ([#110])

[#110]: https://github.com/studiometa/trafic/pull/110

## 0.1.62 - 2026-11-16

### Dependencies

- Update devDependencies ([#107])

[#107]: https://github.com/studiometa/trafic/pull/107

## 0.1.61 - 2026-11-09

### Dependencies

- Update trufflesecurity/trufflehog action to v3.99.8 ([#109])

[#109]: https://github.com/studiometa/trafic/pull/109

## 0.1.60 - 2026-11-02

### Dependencies

- Update weareikko/code-review action to v0.11.1 ([#108])

[#108]: https://github.com/studiometa/trafic/pull/108

## 0.1.59 - 2026-10-27

### Changed

- **Agent**: Mailpit and xhgui (DDEV's tool ports, 8025, 8026, 8142 and 8143 by default) now answer from outside the server, behind forward auth: an allowed IP, basic auth or a token. Before, the `DOCKER-USER` rules dropped them, and they were reachable only through an SSH tunnel. The firewall opens a tool port only when its entry point carries `trafic-auth@file` in the Traefik static config that Trafic writes ([#105])

### Security

- **Agent**: The `DOCKER-USER` rules now close every port that Docker publishes and that has no forward auth, to traffic from outside Docker's networks. Only the router's HTTP and HTTPS ports and DDEV's tool ports stay open. Before, the rules closed only the tool ports, so a port that a DDEV add-on publishes with `HTTP_EXPOSE` or `HTTPS_EXPOSE` (for example Elasticsearch on 9200 and 9201) answered the internet without forward auth. Migration `0022__docker_user_default_deny` installs the new script and applies it at once. It also removes the rules of the old script, so a server where an operator added ports to `PORTS` in `/usr/local/sbin/trafic-docker-firewall` by hand gets the new script, without stale rules ([#105])

[#105]: https://github.com/studiometa/trafic/pull/105

## 0.1.58 - 2026-10-27

### Fixed

- **Agent**: `trafic-agent upgrade --dry-run` no longer makes changes through npm, apt, migrations or systemd. ([#106])

[#106]: https://github.com/studiometa/trafic/pull/106

## 0.1.57 - 2026-10-27

### Dependencies

- Update devDependencies ([#102])

[#102]: https://github.com/studiometa/trafic/pull/102

## 0.1.56 - 2026-10-27

### Dependencies

- Update trufflesecurity/trufflehog action to v3.99.7 ([#103])

[#103]: https://github.com/studiometa/trafic/pull/103

## 0.1.55 - 2026-10-26

### Dependencies

- Pin dependencies ([#92])

[#92]: https://github.com/studiometa/trafic/pull/92

## 0.1.54 - 2026-10-26

### Changed

- **Agent**: When the DDEV version changes, `trafic-agent upgrade` restarts the running DDEV projects, so that they use the new DDEV images at once. It downloads the images first, then restarts the projects one at a time, before it restarts the service. Stopped and paused projects stay stopped. A failed restart is only a warning. Before, a running project kept its old containers, for example an old PHP version, until it stopped ([#100])

### Dependencies

- Update trufflesecurity/trufflehog action to v3.99.4 ([#93])
- Update weareikko/code-review action to v0.11.0 ([#75])

[#75]: https://github.com/studiometa/trafic/pull/75
[#93]: https://github.com/studiometa/trafic/pull/93
[#100]: https://github.com/studiometa/trafic/pull/100

## 0.1.53 - 2026-10-26

### Added

- **Agent**: `trafic-agent audit` runs `unattended-upgrade --dry-run --verbose`, which installs nothing. The `Update run` check fails when the run cannot parse its config or stops with a Python traceback ([#101])

### Changed

- **Agent**: Automatic updates also install the updates of Ubuntu's `-updates` pocket, and the minor and patch releases of Node.js from the NodeSource repository. DDEV is still updated only by `trafic-agent upgrade` ([#101])

### Security

- **Agent**: Fix automatic updates. From 0.1.43, setup and a migration put the Docker entry in `Unattended-Upgrade::Allowed-Origins`, which only accepts `origin:archive` pairs. Each run of `unattended-upgrades` stopped with `Unable to parse Unattended-Upgrade::Allowed-Origins` and installed no update, Ubuntu security updates included. The Docker entry is now in `Unattended-Upgrade::Origins-Pattern`. A migration writes the correct file on existing servers: run `sudo trafic-agent upgrade` ([#101])

### Dependencies

- Update dependency vite to v8.2.4 [SECURITY] ([#99])

[#99]: https://github.com/studiometa/trafic/pull/99
[#101]: https://github.com/studiometa/trafic/pull/101

## 0.1.52 - 2026-10-19

### Dependencies

- Update weareikko/changelog action to v0.1.3 ([#98])

[#98]: https://github.com/studiometa/trafic/pull/98

## 0.1.51 - 2026-10-14

### Fixed

- **Agent**: The agent service deletes the database rows of projects that DDEV no longer lists, when it starts and at each idle sweep. Before, a project removed outside the agent (with `ddev delete` by hand, or with `trafic destroy` before 0.1.50) kept its rows, and the idle sweep ran `ddev describe` on it, which failed, at each check ([#97])
- **Agent**: When the project directory does not exist, `trafic-agent destroy` says that it deleted the project's rows from the agent database. Before, it printed "nothing to destroy" even when it deleted them ([#97])

[#97]: https://github.com/studiometa/trafic/pull/97

## 0.1.50 - 2026-10-14

### Added

- **Agent**: Add the `trafic-agent destroy <name>` command. It deletes the DDEV project (`ddev delete -Oy`), removes the project directory and deletes the project's rows from the agent database. It refuses a directory outside `projects_dir` (also after it follows symbolic links) or a project directory that is a symbolic link, and refuses to run as root ([#85])
- **Agent**: Add the `--backup` option to `trafic-agent destroy`. Before the removal, the agent dumps the database with `ddev export-db` to `db.sql.gz` and archives the upload directories to `files.tar.gz`, in `<backup.dir>/<project>/<timestamp>/`. It starts a stopped project for the backup and stops it again. The idle sweep does not stop a project while it is removed. If the backup fails, nothing is removed and the command fails. `trafic-agent destroy` checks the config as `start` does, and refuses to run when it is not valid ([#86])
- **Agent**: Add the `[backup]` config section: `dir` (default `/var/backups/trafic`) and `retain_days` (default `14`). The agent service removes backups older than `retain_days` once an hour. `dir` must not be `projects_dir`, be inside it or contain it ([#86])
- **Agent**: Setup creates `/var/backups/trafic` for the `ddev` user and lets the agent service write to it. A migration does the same on existing servers: run `sudo trafic-agent upgrade` ([#86])
- **Agent**: Add the `--timeout` option to `trafic-agent destroy`. It sets the time limit of the backup, the database dump and the files archive together (default `40m`). A file that changes while the agent archives it does not fail the backup ([#86])
- **CLI**: Add the `--backup` option to `trafic destroy`. It runs `trafic-agent destroy --backup` on the server. Upgrade the agent on the server before you use it ([#86])
- **CLI**: `trafic destroy` reads `--timeout` (default `10m`). With `--backup`, it passes the value to `trafic-agent destroy --timeout` as the time limit of the backup, and the remote command gets that limit plus 10 minutes for the start, the stop and `ddev delete`. Raise it to back up a large project ([#86])
- **CLI**: Add the `--delay` option to `trafic destroy`, for example `--delay 48h`. It removes nothing now: the agent records the removal date and removes the project when it is due. With `--backup`, the agent backs up the project before the removal, within the `--timeout` of the command ([#87])
- **Agent**: Add the `--delay`, `--cancel` and `--list` options to `trafic-agent destroy`. They schedule a removal, cancel it and list the scheduled removals. The agent keeps the dates in its database. `--delay` accepts hours, minutes and seconds only, such as `48h` or `1h30m`, and refuses any other value. `--cancel` fails once the removal has started, after its backup ([#87])
- **Agent**: The agent service removes the projects whose scheduled removal is due, every `idle_check_interval`. When a removal fails, the agent logs the error and tries again on the next check, without a new backup when the backup is already made. The service makes the backups of these removals inside its systemd sandbox, so `[backup] dir` must be inside `/var/backups/trafic`, `/home/ddev` or `/var/lib/trafic`. A backup that cannot write to `[backup] dir` fails with an error that names the sandbox ([#87])
- **Agent**: Add the `max_running_projects` option to limit how many projects run at the same time. Before the waiting page starts a project, the agent stops the running project with the oldest access when the server is at the limit. Projects that the agent is starting count as running, so many starts at the same time stay under the limit. The idle sweep also stops projects until the server is back under the limit, because `trafic deploy` starts projects without the agent. Projects with `idle_timeout: never` are never stopped by this rule. A project that `trafic-agent destroy` is removing is never stopped by this rule or by the idle sweep, so the backup that starts it does not fail, and the waiting page does not start it again. When the removal is killed, the agent sets the project back to `running` once the `trafic-agent destroy` process is gone, so the idle sweep can stop it. Unset or `0` means no limit ([#88])
- **Agent**: Add the `--version` and `-v` options to `trafic-agent`. They print the version, as the `version` command does ([#90])
- **Agent**: A backup of `trafic-agent destroy --backup` that goes over its time limit fails with an error that says it timed out and that `--timeout` raises the limit ([#90])
- **Agent**: When `trafic-agent destroy` cannot read the config or open the database, the error says to connect as the `ddev` user, and the command exits with code 1 without a stack trace ([#90])
- **Dev**: Add the `trafic-cli` and `trafic-agent` agent skills in `skills/`. Install them with `npx skills add studiometa/trafic` or `gh skill install studiometa/trafic` ([#91])
- **CLI**: Add the `trafic skill` command. It prints the `trafic-cli` agent skill that matches the installed version ([#91])
- **Agent**: Add the `trafic-agent skill` command. It prints the `trafic-agent` agent skill that matches the installed version ([#91])

### Changed

- **CLI**: `trafic destroy` runs `trafic-agent destroy` on the server instead of running `ddev delete` and `rm -rf` itself. The agent finds the project directory from its config, so `destroy` no longer reads `--projects-dir`. `projects_dir` in `/etc/trafic/config.toml` must be the directory that `trafic deploy --projects-dir` uses (default `~/www`, which is `/home/ddev/www`). If you deploy to another directory, set `projects_dir` before you upgrade, or `trafic destroy` fails. `trafic destroy` must connect as the `ddev` user (the default `--user`), because the agent reads `/etc/trafic/config.toml` and writes to `/var/lib/trafic`. Upgrade the agent on the server before you use this CLI version ([#85])
- **Agent**: The database waits up to 5 seconds for a lock, so the service and `trafic-agent destroy` can write to it at the same time ([#85])
- **CLI**: `trafic deploy` cancels a removal of the project scheduled with `trafic destroy --delay`. This is the new first step of the deploy, so the deploy fails when `trafic-agent` is not on the `PATH` of the SSH user, or when the agent has already started to remove the project. Upgrade the agent on the server before you upgrade the CLI ([#87])

### Fixed

- **Agent**: `getProjectInfo` now reads the database type from `ddev describe`. It was always empty ([#86])
- **Agent**: The exported `listProjects` function reads the `raw` array of `ddev list -j` and no longer blocks the event loop. Before, it always returned an empty list ([#88])
- **Agent**: A start that the agent service did not finish because it restarted no longer leaves the project on the waiting page: the service sets the project back to `running` when it starts again ([#88])
- **Agent**: `/__health__` returns the agent version. Before, it returned the text `__VERSION__` ([#90])
- **Agent**: `trafic-agent setup` installs the agent at its own version. Before, it installed the latest version, so `trafic setup --agent-version` did not keep the version it installed ([#90])
- **Agent**: An `idle_timeout` in `.ddev/config.trafic.yaml` that is shorter than the global `idle_timeout` now stops the project. Before, the idle sweep only looked at the projects idle longer than the global `idle_timeout` ([#90])
- **Agent**: The agent service removes the access logs older than 30 days, when it starts and then once an hour. Before, the agent database grew without limit ([#90])
- **CLI**: On a GitHub `pull_request` event, `trafic deploy` takes the branch from `$GITHUB_HEAD_REF`. Before, it took `$GITHUB_REF_NAME`, which is `<number>/merge` there and which git clone cannot use ([#90])
- **CLI**: `trafic deploy --timeout` also sets the time limit of the rsync of each `--sync` path. Before, a `--sync` always stopped after 10 minutes ([#91])
- **Agent**: The help and the README of `trafic-agent audit` say to run it with `sudo`. As another user, the firewall and wildcard certificate checks fail ([#91])

[#85]: https://github.com/studiometa/trafic/pull/85
[#86]: https://github.com/studiometa/trafic/pull/86
[#87]: https://github.com/studiometa/trafic/pull/87
[#88]: https://github.com/studiometa/trafic/pull/88
[#90]: https://github.com/studiometa/trafic/pull/90
[#91]: https://github.com/studiometa/trafic/pull/91

## 0.1.49 - 2026-10-13

### Changed

- **Dev**: Replace direct edits of `CHANGELOG.md` with `.changelog/` fragments checked on pull requests by `weareikko/changelog`, and release on each merge into `main` from the `Release` workflow, which computes the version from the fragments, folds them into `CHANGELOG.md`, tags, creates the GitHub release and publishes to npm ([#69])

### Security

- **Agent**: Update `smol-toml` to 1.9.0 to fix quadratic-time parsing of TOML keys ([GHSA-r4xh-jqrq-34v2](https://github.com/advisories/GHSA-r4xh-jqrq-34v2)) ([#70])
- **Dev**: Update `source-map-js` to 1.2.2 to fix an event-loop denial of service through indexed source-map section offsets ([GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q)) ([#70])

[#69]: https://github.com/studiometa/trafic/pull/69
[#70]: https://github.com/studiometa/trafic/pull/70

## [0.1.48] - 2026.10.05

### Changed

- **Agent**: DDEV is installed from its Cloudsmith apt repository instead of the Gemfury one. DDEV 1.25.4 moved its Debian and RPM packages to Cloudsmith ([ddev/ddev#8698]) and its install documentation now names `https://packages.ddev.com/public/deb/ubuntu` with the signing key at `https://packages.ddev.com/public/gpg.key`. The former host, `pkg.ddev.com`, still receives packages and DDEV has announced no retirement date, so nothing is broken today — but a server left on it stops seeing new DDEV releases the day it is switched off, and `trafic-agent upgrade` runs `apt-get install --only-upgrade ddev` against whatever repository is configured. `setup` now writes the deb822 source `/etc/apt/sources.list.d/ddev.sources` (`Types: deb`, `Suites: stable`, `Components: main`) signed by the armoured key at `/etc/apt/keyrings/ddev.asc`, and no longer writes `/etc/apt/sources.list.d/ddev.list` or the dearmoured `/etc/apt/keyrings/ddev.gpg`. The old files are removed rather than kept alongside the new ones, as DDEV's own instructions do: two sources offering the same package leave apt picking by version, and the Gemfury host would stay in the picture for as long as it answers. Servers set up by an earlier release still carry the old source; migration `0017__ddev_apt_cloudsmith` removes it with its keyring, writes the new one and refreshes the package lists, so an upgraded server ends up identical to a fresh install. Run `trafic-agent upgrade` to apply it ([#66])

### Fixed

- **Agent**: Migration `0018__docker_address_pools` no longer orphans every running container. Before 0.1.47, `setup` applied `/etc/docker/daemon.json` with `systemctl reload docker`, and a reload does not apply `"storage-driver": "overlay2"`. Docker 29 defaults a fresh install to the containerd image store (`overlayfs`), so those servers ran `overlayfs`. The restart in 0018 was their first full restart: Docker switched to `overlay2` and silently skipped every container created with `overlayfs`, while `live-restore` kept their processes running. The orphan processes kept the locks on the project volumes, so each new database container exited on "Can't lock aria control file", each Elasticsearch container on "failed to obtain node locks", and the projects never started again. Seen on a live server: 66 orphan containers, 27 of them databases. No data was lost. Docker restarts now go through `restartDocker`: when the driver in `daemon.json` differs from the active one, it stops the DDEV projects first (`ddev poweroff`, a clean database shutdown), restarts Docker, then starts again the projects that were running. Volumes do not depend on the storage driver. 0018 uses it too, which changes a released migration: the result on a server is the same, and only servers that have not run 0018 yet get the safe restart. Servers that already ran it get migration `0019__recover_orphan_containers`, which finds the containerd tasks Docker no longer tracks, sends each one SIGTERM, waits up to 10 minutes for it to stop, and deletes its task. It never sends SIGKILL: a process that does not stop is reported and left running. Projects start again on their next request. Run `trafic-agent upgrade` to apply it ([#68])

## [0.1.47] - 2026.10.05

### Fixed

- **Agent**: Docker no longer runs out of network subnets. Each DDEV project creates its own `ddev-<name>_default` network, and Docker's built-in address pools hold only about 31 networks (15 × `/16` in `172.17–31.x`, 16 × `/20` in `192.168.x`). A server with about 30 projects failed to start the next one with "all predefined address pools have been fully subnetted". The `192.168.x` networks were also outside the `172.16.0.0/12` range the firewall allows to reach the agent on port 9876. `setup` now sets `default-address-pools` to `/24` subnets in `172.16.0.0/12` (4096 networks) and restarts Docker instead of reloading it, because a reload does not apply this key. Servers set up by an earlier release get the pools from migration `0018__docker_address_pools`, which adds the key to `/etc/docker/daemon.json` when it is not set and restarts Docker. `live-restore` keeps running containers up, and existing networks keep their subnets. Run `trafic-agent upgrade` to apply it ([#67])

## [0.1.46] - 2026.09.15

### Added

- **Agent**: Wildcard TLS certificate through a DNS-01 provider. Setting `tls.dns_provider` (with the provider's credentials in `[tls.dns_env]`) makes Traefik obtain a single `<tld>` + `*.<tld>` certificate and serve it to every host that has none of its own, instead of one Let's Encrypt certificate per preview hostname. Let's Encrypt allows 50 new certificates per registered domain per 7 days, and a server churning previews hits that ceiling — on a live server 42 of 91 hosts were left on Traefik's self-signed default certificate until the window cleared. DDEV's `use_letsencrypt` stays on and its per-host `certResolver` stays on every project router: Traefik skips a per-host ACME request once the default store already holds a certificate matching the host with wildcard semantics, so the quota use stops by itself. The agent writes three files — the `acme-dns` resolver in `static_config.trafic.yaml`, the default TLS store in `custom-global-config/0-trafic-tls.yaml`, and the provider credentials in `router-compose.trafic.yaml` (mode 600). The `0-` prefix is required: Traefik's file provider keeps the first `tls.stores.default` it reads in directory order and DDEV writes an empty one in `default_config.yaml`. `setup` gains `--dns-provider` and a repeatable `--dns-env KEY=VALUE`, and refuses a DNS provider without `--email`. On an existing server, add the `[tls]` section and run `trafic-agent upgrade`: migration `0016__wildcard_dns_challenge` writes the files, removes the router container and starts one running project — DDEV regenerates the static config on any project start but reads `router-compose.*.yaml` only when it recreates the router, and a router restart alone would reload the old files out of the `ddev-global-cache` volume. The resolver disables lego's own propagation check and waits 30s instead: lego writes two TXT values at the same name, one for `<tld>` and one for `*.<tld>`, and a public resolver that answered between the two writes caches the partial answer for the record TTL — longer than lego's check window — so the order failed with "did not return the expected TXT record" although both records were correct. Let's Encrypt resolves authoritatively itself, so the check added a failure mode without adding safety. The first order completes about a minute after the router starts. `audit` reports a certificate that was never issued and a credentials file that is not mode 600, and the agent warns at start when the config asks for a wildcard Traefik never got ([#59])
- **CLI**: `setup` passes `--dns-provider` and `--dns-env` through to the agent ([#59])

### Fixed

- **Agent**: Prevent search engines from indexing waiting pages ([#63])
- **Agent**: The Trafic catch-all routers outrank DDEV's own fallback routers. DDEV 1.25.4's router image defines `ddev-router-fallback-http` and `ddev-router-fallback-https` in its `default_config.yaml`, both with the rule `` PathPrefix(`/`) `` at **priority 1** on every router entry point, pointing at a socat responder that answers 404. Trafic's catch-all routers used priority 1 as well, and on a tie between identical rules Traefik picked DDEV's — so a request for a stopped project got DDEV's 404 page instead of the Trafic waiting page, and because the waiting page is what triggers a restart, scale-to-zero never brought the project back. Seen in the access log of a live server: `"GET /rien-a-mettre.html HTTP/2.0" 404 ... "http-443-ddev-router-fallback-https@file"`. `trafic-agent upgrade` installs DDEV 1.25.4, so every upgraded server was affected. Both catch-all routers now use priority 2 — the lowest value that still wins, and far below any project router, so per-project routing and auth are unchanged. Servers configured by an earlier release keep the old priority in `~/.ddev/traefik/custom-global-config/trafic.yaml`; migration `0015__catchall_priority` rewrites it and pushes it into the running router by starting one already-running project, which is how DDEV copies the global Traefik config into the router — no `ddev poweroff`, so nothing serving traffic is stopped. Run `trafic-agent upgrade` to apply it ([#65])

## [0.1.45] - 2026.09.14

### Fixed

- **CLI**: `deploy` quotes an `--ssh-options` value with spaces when building rsync's `-e` string. rsync re-splits `-e` on whitespace through its own shell rather than receiving argv elements directly, so a `ProxyCommand` value such as `-o ProxyCommand="ssh -i key -o IdentitiesOnly=yes -W %h:%p studiometa@bastion"` split apart: `-W %h:%p` landed on the outer ssh instead of the proxy command, which then failed with `Bad stdio forwarding specification '%h:%p'`. The `exec` and `test` paths were unaffected — they already pass argv arrays with no shell involved. Hit deploying through a bastion from GitLab CI ([2eb2953], [#62])

## [0.1.44] - 2026.09.14

### Fixed

- **Agent**: Fix `trafic-agent upgrade` incorrectly skipping DDEV because its version check ran DDEV as root ([9fbb16d], [#58])
- **CLI**: `deploy` and `setup` strip quotes from `--ssh-options` tokens before passing them to ssh. A quoted value with spaces, such as `-o ProxyCommand="ssh -i key -W %h:%p bastion"`, reached ssh's argv with its quotes still attached, so OpenSSH ran the proxy command through its own shell as one word and failed with `no such file or directory: ssh -i key ...`. This is the only way to give a bastion its own private key, since `-J` cannot carry `-i` to the jump hop — hit deploying to a DDEV host behind a bastion from GitLab CI ([80c94ab], [#61])

## [0.1.43] - 2026.09.14

### Added

- **Agent**: Docker Engine security releases are now applied by `unattended-upgrades`. The `Allowed-Origins` list written by `setup` covered only Ubuntu's own release, security and ESM pockets, and Docker is installed from `download.docker.com`, which is none of them — so `docker-ce` was never upgraded unless someone ran `apt-get upgrade` by hand, and a Docker security release could sit unapplied on a server indefinitely. That repository's Release file carries `Origin: Docker` and `Label: Docker CE`, and its dist is the Ubuntu codename, so the entry added is `"origin=Docker,codename=${distro_codename}"` — pinned to the release the server actually runs rather than matching Docker's repository on every Ubuntu version at once. The trade-off is accepted rather than overlooked: a Docker Engine update restarts the daemon and so stops running preview containers, but the waiting page starts a project again on its next request, which is a cheaper price than an unpatched container runtime on a server hosting arbitrary previews. `Unattended-Upgrade::Automatic-Reboot "false"` is unchanged, so the server still never reboots on its own. Servers set up by an earlier release still carry the old list; migration `0014__unattended_upgrades_docker_origin` regenerates the file — Trafic generates and owns it, as its header comment states — so an upgraded server ends up with content identical to a fresh install. Run `trafic-agent upgrade` to apply it ([#57])
- **Agent**: `trafic-agent upgrade` updates DDEV. A new step between the migrations and the service restart runs `apt-get install -y --only-upgrade ddev` and prints the DDEV version before and after. DDEV is deliberately absent from the `unattended-upgrades` allow list added above: it is installed from `pkg.ddev.com` and a DDEV major landing unattended can break running previews, so it is updated here instead, when an operator runs the command and can watch the result. The step cannot make things worse — `--only-upgrade` never installs DDEV on a server that does not already have it, the step is skipped with an informational line when `ddev` is not on the PATH, and a failing apt run is reported as a warning rather than aborting the upgrade, so the agent is still restarted ([#57])

## [0.1.42] - 2026.09.14

### Fixed

- **CLI**: `deploy` writes its two markers inside the clone's `.git/` directory rather than at the root of the project. `.trafic-cloned` and `.trafic-created` sat next to the repository's own files, so every deployed project showed two untracked entries in `git status` — noise for anyone inspecting a preview on the server, and two paths that `git checkout FETCH_HEAD` had to step around on each deploy. Git neither reports nor touches what is inside `.git/`, and the markers still disappear with the clone, so `destroy` — which removes the whole project directory — needs no change. No compatibility path for the old locations: an environment deployed with 0.1.40 or 0.1.41 carries no marker under `.git/` and takes the existing "predates the marker" branch on its next deploy, which assumes the create-script already ran and records that ([#55])
- **Agent**: `setup` leaves SSH key exchange on the OpenSSH defaults. The generated `/etc/ssh/sshd_config.d/trafic.conf` pinned `KexAlgorithms` to `curve25519-sha256@libssh.org` and `diffie-hellman-group-exchange-sha256`. Without a `+`, `-` or `^` prefix that directive replaces OpenSSH's whole default list rather than adding to it, and both algorithms named are classical, so the post-quantum hybrids OpenSSH enables by itself — `mlkem768x25519-sha256` and `sntrup761x25519-sha512` — were excluded. Every OpenSSH 10.1+ client then printed a warning on connection that the session is not using a post-quantum key exchange and may be vulnerable to "store now, decrypt later" attacks; confirmed with `sshd -T` on Ubuntu 26.04 running OpenSSH 10.2. The line is gone and key exchange now follows OpenSSH's own maintained defaults, which track new algorithms as they land. `Ciphers` and `MACs` stay pinned — neither takes part in the key exchange. Servers set up by an earlier release still carry the line; migration `0013__ssh_kex_defaults` removes it from the existing drop-in, validates the result with `sshd -t` before reloading, and restores the file if the test fails. Run `trafic-agent upgrade` to apply it ([#56])

## [0.1.41] - 2026.09.08

### Fixed

- **CLI**: `deploy` leaves a leading `~` for the remote shell to expand when creating a sync destination's parent. Quoting the whole path defeated the expansion added in 0.1.40: the shell read `'~/www/app/web'` literally, so `mkdir -p` created a directory actually named `~` and the transfer still failed on the path it was meant to create. The server grew a `./~/www/preview-462--alloayiti/web` tree while the deploy reported the original error, so 0.1.40 fixed nothing in practice. The unit test asserted on `/x/web`, an absolute path — the one shape where quoting is harmless, and not the shape a deploy uses. Both a unit test and an integration test now use a `~` path, and each was checked to fail without the fix ([#54])

## [0.1.40] - 2026.09.08

### Fixed

- **CLI**: `deploy` creates the destination's parent directory before a sync. rsync makes the destination directory itself but never its parent, so syncing a single file whose parent is missing failed with `No such file or directory` — and whether a deploy worked depended on the order of `--sync`: a project listing `web/index.php` before the `web/wp` that would have created `web/` never got past the first file. Found by a real first deploy, not by the tests. The parent is created by `--rsync-path`, which runs in the remote shell, rather than `--mkpath`, which needs rsync 3.2.3 at both ends and would fail on the option itself on an older runner ([#53])
- **CLI**: `deploy` keys the create-script on a marker rather than on the project directory being absent. A first deploy that failed after the clone left the directory in place, so every later deploy took it for an existing project and skipped the create-script — the environment stayed unseeded for good, recoverable only by destroying it. Seen on the deploy that found the bug above: it left a project whose `.env` was never written and never would be. The marker is written only after the script succeeds, so a create-script that fails runs again next time. An environment created before this release carries no marker and is assumed to have been seeded, because re-running a seed against a live database is worse than skipping a step that was probably already done ([#53])
- **Dev**: The coverage floor no longer fails the integration run. `test:integration:ci` collects coverage for Codecov's `integration` flag, and so inherited the thresholds added in [#52] — which are the unit suite's floor, while the integration suite exercises `ssh.ts` against a real server and touches little else. The run failed at 66% with all of its tests passing, and CI has been red on `main` since 0.1.39 was released ([#53])

## [0.1.39] - 2026.09.08

### Added

- **CLI**: `deploy` reports what the mirroring sync removed from the server. `--delete` is the right default for a build artifact — a file the build stops producing should stop existing — but with `-v` the `deleting` lines are buried among every transferred path. On a real deploy that hid a WordPress plugin being removed because it was installed by hand and absent from `composer.json`: thousands of lines scrolled by and nothing said a plugin had gone. Deletions are now grouped by top-level entry, so a whole plugin disappearing is one line rather than the hundreds of files inside it, capped at five entries with `and N more` ([#50])
- **Dev**: Tests for `utils/db.ts`, which sat at 2.85% coverage — the persistence layer behind scale-to-zero, essentially untested. 23 tests, aimed at the boundaries that decide behaviour: `updateProjectAccess` must not clobber a status set elsewhere, or a start in flight would be reset by a request arriving on the waiting page; `setProjectStatus` must leave `last_access` alone, or stopping a project would look like activity and defer the next sweep; `getIdleProjects` treats a project used exactly at the cutoff as active and ignores anything not `running`; and `cleanOldLogs` keeps an entry exactly at the cutoff ([#51])
- **Dev**: A coverage floor in CI. `test:ci` now fails when statements, branches, functions or lines drop below a threshold set just under the current numbers, so a regression fails while an improvement does not. Verified to actually fail rather than pass silently: raising the bar above the current figure exits 1 with `Coverage for statements (76.24%) does not meet global threshold`. This is the gate for the problem behind several fixes this cycle — `loadProjectList` and `routePath` each had no tests and each hid a bug for nine releases ([#52])
- **Dev**: Tests for the request handlers, taking agent coverage of `server.ts` from 5.8% to 66.7%. The handlers now receive a `ServerDeps` seam holding the project index, the per-project configs and the side effects, so a test drives them with a known world and records what they did — no socket, no database, no DDEV. The cases worth having: a project's own `auth_policy` overriding the global one while credentials stay server-wide, a second request during a start not queueing another `ddev start`, a failed start recording `stopped` rather than leaving the project wedged on `starting`, and `/__auth__?s=term` reaching the auth handler — the query-string routing bug from 0.1.33, now covered ([#52])
- **Dev**: Tests for the upgrade sequence, taking `setup/upgrade.ts` from 18.9% to 66.7%. `runUpgrade` takes an `UpgradeIo`, which is what makes the re-exec path testable without replacing the process. Covers the two guards that matter: no re-exec when npm served a stale cache and left the old version in place, and no second re-exec once one has happened — either would loop. Also that an unreachable registry does not stop migrations that are already due ([#52])

### Changed

- **Dev**: Inject dependencies instead of mocking modules. Every `vi.mock` and `vi.useFakeTimers` is gone from the suite: the CLI's `exec`, `test` and `rsync` reach the commands through one injected `SshIo`, the agent's `ddev` calls through a `DdevRunner`, and the four database functions that read the time through a `Clock`. Tests now drive a fake that answers probes, so the real control flow runs — `setup`'s decisions about whether Node is recent enough, whether the apt prerequisites are present, and whether the npm prefix is on root's PATH are exercised rather than stubbed. The conversion immediately surfaced a test that had two conflicting fake-server assignments, the second silently discarding the non-root uid the assertion depended on; a mock-based version passed while testing nothing ([#51])
- **Dev**: `run` is exported and tested against real processes. It is the seam everything else replaces, so its exit-code handling was previously only reachable through a mocked `execFile` and never actually exercised — `run("sh", ["-c", "exit 3"])` must reject with `exit code 3` ([#51])

## [0.1.38] - 2026.09.07

### Security

- **Agent**: Close the DDEV tool ports at the host with `DOCKER-USER` rules. `ufw default deny incoming` never applied to them: Docker's DNAT sits in `nat/PREROUTING` and its filtering in the `DOCKER` chain of `FORWARD`, both evaluated before UFW's chains, so the ports ddev-router publishes for Mailpit and xhgui have been reachable on every server regardless of what `ufw status` showed. Forward auth answered those requests with a 401, so this was never an open door — but it is a single control, and it was silently missing from those exact entry points until 0.1.30, which is how xhgui came to answer the internet unauthenticated. `DOCKER-USER` is the only host-level hook that can filter a published port: Docker jumps to it first in `FORWARD` and never flushes it. The rules match the **original** destination port (`-m conntrack --ctorigdstport`), because after DNAT the destination is the container, and exempt Docker's own networks. Verified on a live server: the four tool ports went from connecting in 113ms to being dropped, the DROP counters registering the probes, while 22/80/443 stayed at 110ms and both sites kept serving ([#49])
- **Docs**: A provider firewall is not a substitute, with the measurement. On an OVH dedicated server with the Edge Firewall enabled and a correct rule denying these ports, a connection from **another host inside OVH** still completed in 113ms, while a port with nothing listening was dropped and timed out at 12s. The deny applies to traffic crossing the provider's edge; traffic that never crosses it is not filtered, so anyone able to rent a VM from the same provider sits inside that blind spot ([#49])

### Added

- **Agent**: `trafic-docker-firewall.service`, reapplying the rules at boot and after any Docker restart — Docker recreates `DOCKER-USER` empty and nothing else would restore them. `PartOf=docker.service` covers the restart case. The script removes an existing copy of each rule before inserting it, so reapplying never stacks duplicates: verified at 8 rules before and after three further runs, and restored from 0 to 8 after the chain was flushed ([#49])
- **Agent**: Migration `0012__docker_user_tool_ports`, applying the rules to existing servers ([#49])

## [0.1.37] - 2026.09.03

### Removed

- **Agent**: The `/__tls__` endpoint and `allowTlsFor`. They existed for a host proxy's on-demand TLS ask, and a proxy is no longer part of the design: DDEV's own Let's Encrypt issues a certificate per project hostname, previews included, because each gets its own Traefik router. That also removes the need to vet hostnames before issuance — Traefik only requests certificates for routers DDEV generated, so the project list is already the gate. The endpoint's hostname index was where the phantom `approot` project of 0.1.32 could have had a certificate issued ([#48])

### Changed

- **Docs**: State plainly that `ufw default deny incoming` does not cover ports Docker publishes. Docker's rules are evaluated before UFW's, so the ports ddev-router publishes stay reachable whatever `ufw status` shows. The tool ports (Mailpit, xhgui) are protected by **forward auth, not the firewall** — the middleware is attached to every entry point, which is why an unauthenticated request gets `401` there exactly as on 443. `setup` now says this in its firewall step rather than leaving the operator to infer a guarantee UFW cannot make ([#48])
- **Docs**: Recommend a firewall in front of the server as defence in depth, with the OVH specifics (Network Firewall in the control panel, stateless so return traffic needs allowing). Deliberately not automated: `setup` can neither create nor verify it, and claiming to secure something it cannot check would be worse than saying so. The `DOCKER-USER` chain is documented as the on-host alternative, including matching the pre-DNAT port with `conntrack --ctorigdstport` and the fact that such rules live outside UFW ([#48])
- **Docs**: Document how TLS actually works — `setup --email` turns on DDEV's Let's Encrypt, without it projects get a mkcert certificate — along with the two limits that matter: 50 new certificates per registered domain per week, one per preview hostname, and that disabling Let's Encrypt does not discard certificates already issued ([#48])
- **Docs**: Correct the agent's endpoint table. It listed `/auth`, `/errors`, `/status` and a `/projects` endpoint that does not exist; the real paths are `/__auth__`, `/__status__?project=` and `/__health__`, with everything else falling through to the waiting or error page ([#48])

## [0.1.36] - 2026.09.03

### Fixed

- **Agent**: Remove Traefik's Let's Encrypt storage when Let's Encrypt is disabled. `use_letsencrypt=false` stops DDEV asking for new certificates but leaves the issued ones in `acme.json` inside the `ddev-global-cache` volume, and Traefik loads them again on restart. On a server where a host ingress terminates TLS and verifies the loopback hop against the mkcert root, that resurrected certificate fails validation and every request answers 502 with `certificate signed by unknown authority` — which is exactly what happened on a live server today. The volume's mountpoint is resolved rather than reached through a container, so the purge works whether or not ddev-router is running and needs no extra image. Only runs where Let's Encrypt is off; with it on, those certificates are the ones being served on purpose ([#47])

### Added

- **Agent**: Migration `0011__purge_acme_when_disabled`, applying the above to existing servers. It restarts ddev-router, because Traefik still holds in memory what it loaded at startup — deleting the file alone changes nothing until then ([#47])

## [0.1.35] - 2026.09.03

### Fixed

- **Agent**: `ddev start`, `ddev stop` and `ddev describe` no longer block the event loop. The agent is single-threaded and serves forward auth for every project, so an `execSync` stopped the whole server for the duration — up to two minutes for a start, which froze auth for unrelated projects and produced request timeouts on a live server. Starting the project from a `setTimeout` did not help: the timer callback runs on the same thread. `handleErrors` now responds with the waiting page and lets the start settle afterwards, recording the outcome so a second request does not start it again, and marking the project stopped if it fails rather than leaving it "starting" forever. The idle sweep is async for the same reason, and a sweep that throws no longer takes the scheduler down ([#46])
- **Docs**: The CLI readme's GitLab CI example used `ssh-agent`. GitLab runs `after_script` in a shell where `SSH_AGENT_PID` is unset, so `ssh-agent -k` kills nothing and the surviving process holds the job's output file descriptors — jobs stayed `running` for up to an hour after finishing. The example now points ssh at the key with `--ssh-options=`, and both option tables note that a dash-leading value needs the `=` form, which the previous `"-J jump@host"` example would have failed on ([#46])

## [0.1.34] - 2026.09.03

### Added

- **Agent**: Migration `0010__catchall_entrypoints`, applying the fix below to existing servers. It restarts DDEV rather than the router alone, because Traefik reads its config from the `ddev-global-cache` volume and DDEV only copies `~/.ddev/traefik` into it on project start ([#45])

### Fixed

- **Agent**: Pin the Traefik catch-all routers to their entry points. The routers added in 0.1.33 named none, so Traefik instantiated each on *every* entry point — and DDEV's router health check counts router **definitions** across its config files and compares that to what Traefik reports. Two definitions appearing as fourteen instances never matched, so the check waited out its timeout and **`ddev start` failed after 60 seconds on every server `setup` produces**, since setup configures the tool entry points. Measured on a live server: 37 routers loaded against 22 expected, health still "starting" after 91s; pinned, 23 loaded and healthy immediately. The entry point names are read from `router-http-port`/`router-https-port` rather than assumed, so a server with the router moved behind a host ingress works too ([#45])
- **Agent**: Stop writing the dynamic Traefik config twice. DDEV 1.25 copies `custom-global-config/` into the volume Traefik reads from; the second copy at the traefik root was written for older versions, is never read, and made a stale file easy to mistake for the live config while debugging ([#45])
- **Agent**: `buildStaticConfig` no longer emits an entry point twice when a tool port equals a router port — a duplicate key invalidates the whole static config ([#45])

## [0.1.33] - 2026.09.03

### Fixed

- **Agent**: Route on the request path instead of the raw target, so a query string no longer breaks every internal endpoint. `req.url` carries the query, and the router compared it whole: `/__auth__?s=term` missed the auth branch and fell through to the waiting page. Caddy's `forward_auth` passes the original query along, so **every request carrying one answered 503** — a search, pagination, a tracking link, the `wp-login.php?redirect_to=` an admin request lands on. Worse, the waiting page starts the project, and `startProject` is synchronous, so each such request stalled the agent and everything queued behind it. That is the source of the intermittent multi-second responses and timeouts seen on a live server. `/__status__?project=` never reached its handler either, and `/__tls__` worked only through a hardcoded `startsWith("/__tls__?")` ([#44])

## [0.1.32] - 2026.09.03

### Fixed

- **Agent**: Read `project_list.yaml` as the nested file it is. DDEV writes the path under the project name, but the parser walked lines flat and produced one entry per line: the project mapped to an empty string, plus a phantom project named `approot`. Both did damage. The empty path meant `loadProjectConfig` looked for `.ddev/config.trafic.yaml` relative to the working directory and never found it, so per-project `auth_policy` and `idle_timeout` were silently ignored in every released version — the "0 with custom config" in the startup log was the symptom. The phantom entered the hostname index, where the TLS ask endpoint vouched for `approot.<tld>`: confirmed answering 200 on a live server, so a wildcard-DNS domain would have a Let's Encrypt certificate issued for a project that does not exist. `loadProjectList` had no tests, which is why this survived ([#43])

## [0.1.31] - 2026.09.03

### Added

- **CLI**: `--create-script` on `deploy`, running on the server only for the deploy that created the project. A preview environment starts with an empty database, and the natural way to seed one is a `ddev pull` provider — but `ddev pull` overwrites the database it imports into, so running it on every deploy would discard the environment's content each time. Runs after the sync, so the code is in place, and before the container script, so that script can rely on what was seeded. A failure stops the deploy, since a half-imported database is worse than a failed pipeline ([#42])
- **Agent**: `/__tls__` endpoint answering Caddy's `on_demand_tls { ask }` probe, so a certificate is issued only for a hostname that belongs to a known project. Without it, on-demand TLS would ask Let's Encrypt for anything pointed at the server, and the 50-new-hostnames-per-week limit could be burned by a stranger's DNS ([#40])

### Fixed

- **Agent**: Fix scale-to-zero, which could not have worked in any released version. Two independent faults. First, the waiting page never appeared: `ddev stop` removes the project's Traefik router, so nothing matched and Traefik answered 404 — and an entry point middleware does not run without a router match, so `trafic-errors` (which lists only 502 and 503) never saw those requests. Migration [#27] removed the catch-all router to close an auth bypass, correctly, but it was also the only thing catching them. A catch-all at priority 1 is safe now that auth lives on the entry point, since a project router always outranks it. Two routers are needed, because one carrying `tls` matches HTTPS entry points only and would leave plain HTTP answering 404 ([#39])
- **Agent**: Fix auto-start failing with `read-only file system`. The systemd unit granted `ReadWritePaths=/var/lib/trafic /home/ddev/.ddev`, but `ddev start` writes to `/home/ddev/www/<project>/.ddev/.webimageBuild` and to buildx state in `/home/ddev/.docker`, both refused by `ProtectHome=read-only`. The agent now gets its own home; the rest of `/home` stays read-only. Enumerating individual paths is whack-a-mole across DDEV versions ([#39])
- **Agent**: Add migration `0009__scale_to_zero_fixes` applying both to existing servers. It restarts DDEV rather than only the router: Traefik reads its config from the `ddev-global-cache` volume, and DDEV copies `~/.ddev/traefik` into it on project start, so a router restart alone leaves the old config in place ([#39])
- **CLI**: `deploy --sync` now accepts single files, not only directories. The local path was always given a trailing slash, so a file made rsync fail with `change_dir … failed: Not a directory (20)`. Files are build artifacts as much as directories are: a Composer `post-install-cmd` scaffold writes `web/wp-config.php` and `web/.htaccess`, and neither could be shipped. Directories keep `--delete` so a build no longer producing a file removes it from the server; files are copied as themselves, since `--delete` means nothing for a transfer that is not a directory. A path that does not exist now fails with a clear message instead of an rsync error, because a silent skip would report a successful deploy with a missing artifact ([#41])
- **CLI**: Pin a project's router ports to the server's global setting when writing `config.local.yaml`. A project pinning its own `router_http_port` overrides the global one, and DDEV then auto-assigns arbitrary free ports when the pinned pair is already taken — the project comes up on ports nothing proxies to and is unreachable. Seen on a real server: with the router moved to 8080, a preview inherited `router_http_port: '80'` from its repo and landed on 33000/33001. The value is read from `ddev config global` rather than assumed, and left alone if it cannot be read ([#40])
- **Agent**: Correct the Traefik forward auth address at agent startup when the Docker gateway has moved. `setup` runs `configureTraefik` before any DDEV project exists, so `ddev_default` is absent and the address falls back to the default bridge; once a project starts it is stale. Migration `0006` exists for servers provisioned earlier, but `markAllMigrationsApplied()` marks it applied on fresh ones, so nothing recomputed it. Traefik watches the dynamic config, so the rewrite needs no restart, and any failure is logged and ignored ([#38])
- **CLI**: `--timeout` now does something. It was parsed and stored but never read, so every remote command used the hardcoded 10-minute default. Seeding a large database is the case that needs longer, and a timeout partway through an import leaves the environment half-built. Accepts `10m`, `90s`, `1h` or a bare number read as minutes, and an unparseable value is rejected rather than quietly replaced by the default — ignoring it would time out at exactly the step the flag was raised for ([#42])
- **Docs**: Correct the deploy step list in the CLI readme. It described steps that do not exist (`Create directory`, `Configure DDEV — create .ddev/config.yaml if missing`) and put the rsync before the container start, which is the reverse of what happens ([#42])

### Security

- **Agent**: Attach forward auth to every entry point DDEV publishes, not just `http-80` and `http-443`. `ddev-router` publishes the Mailpit and xhgui ports on `0.0.0.0`, and **Docker bypasses UFW for published ports**, so the firewall rules written by `configureFirewall` never governed them — the middleware is the only thing that can. Observed on a live server: xhgui answered from the internet on 8142 and 8143 with no authentication. The ports are read from `ddev config global` rather than hardcoded, since they are configurable ([#38])

## [0.1.30] - 2026.09.02

### Added

- **CLI**: `--env` on `deploy`, repeatable, passing environment to the `--script` that runs inside the DDEV container. `--env KEY=VALUE` takes the value literally; a bare `--env KEY` reads the runner's environment, which is how a CI secret such as `COMPOSER_AUTH` reaches a build without appearing in the command line. Missing or malformed names fail immediately rather than surfacing later as an unexplained build error ([18bc15d], [#37])

### Changed

- **CLI**: `deploy --script` now runs from a file inside the container instead of being passed inline to `ddev exec`. The script is transferred base64-encoded and executed with `bash`, so a script containing quotes no longer has to survive nesting inside the remote command, and it runs under `set -o errexit` so a failing step stops the deploy instead of reporting success. The file is removed afterwards, including when the script fails ([18bc15d], [#37])
- **CLI**: `ssh.exec` accepts a `log` override so commands carrying secrets are described in the output rather than printed ([18bc15d], [#37])

## [0.1.29] - 2026.09.02

### Fixed

- **Agent**: Fix `setup` failing at "Create ddev user" on every fresh server with `Command failed: id -u ddev`. The dependency-injection refactor in [#32] rewrote `execSilent(cmd)` as `io.exec(cmd, { silent: true })`, but `silent` only controls stdio — `exec` throws on a non-zero exit while `execSilent` returns `""`. `id -u ddev` exits non-zero precisely when the user does not exist yet, so the probe became a fatal error. Regression in 0.1.26 ([983fcf4], [#36])
- **Agent**: Fix `getDockerGatewayIp` throwing instead of falling back. `docker network inspect` exits non-zero for a missing network, and `ddev_default` does not exist until a project first starts, so the documented fallback to the bridge gateway and then `172.17.0.1` was unreachable ([983fcf4], [#36])

### Changed

- **Agent**: `SetupIo` gains `execSilent` for probes where a non-zero exit is an answer rather than an error. The test fake now models the difference — its `exec` throws for commands marked as failing while `execSilent` returns `""` — which is what let the regression above pass a full suite ([983fcf4], [#36])

## [0.1.28] - 2026.09.02

### Added

- **CLI**, **Agent**: `--no-root-ssh` on `setup` — writes `PermitRootLogin no` and drops root from `AllowUsers`, leaving the provider's rescue mode as the only recovery path. Nothing in Trafic needs root over SSH: the agent runs as `ddev` under systemd, `deploy` and `destroy` connect as `ddev`, and `upgrade` uses `sudo`. Opt-in, since the default keeps a root key as an emergency route. The CLI refuses the flag when connecting as `root`, and the agent warns when there is no `$SUDO_USER` to fall back on — both being the self-lockout that [#31] fixed ([a29913e], [#35])

## [0.1.27] - 2026.09.02

### Added

- **CLI**, **Agent**: `--trusted-proxy-hops` on `setup`, so the value is written into the generated config instead of being edited afterwards. Applies to fresh installs only — an existing `/etc/trafic/config.toml` is never rewritten. A value below 1 or not a whole number is rejected with a message rather than written ([c7d62ed], [#34])
- **Agent**: `trusted_proxy_hops` in `[auth]` — how many proxies sit in front of the agent, defaulting to `1` for a plain install where only ddev-router/Traefik is ahead. Raise it by one per extra proxy; a CDN or load balancer in front of Traefik makes it `2`. An out-of-range or non-integer value falls back to the default rather than `0`, which would read the proxy's own address and stop the allowlist from ever matching ([92c72da], [#33])

### Fixed

- **CLI**: Report argument parse errors with a message and the help text. A dash-leading value such as `--trusted-proxy-hops -1` reads as another flag to `parseArgs`, which previously surfaced as a raw `TypeError` and stack trace ([c7d62ed], [#34])

### Security

- **Agent**: Fix an IP allowlist bypass. The client address was read from the leftmost `X-Forwarded-For` entry, which is whatever the client sent — Traefik appends the true peer to the right of it. Anyone who guessed an entry in `allowed_ips` could send `X-Forwarded-For: <that-ip>` and be allowed, since an IP match grants access unconditionally. The address is now taken by counting trusted proxies from the right, and the unforgeable socket peer is no longer discarded on the way to `checkAuth` ([92c72da], [#33])

## [0.1.26] - 2026.09.02

### Fixed

- **Agent**: `setup --dry-run` no longer writes files. Every setup module imported `writeFileSync` from `node:fs` directly, bypassing the dry-run aware `writeFile` in `steps.ts` — which nothing used. A dry-run attempted real writes while announcing "no changes will be made", starting with `/etc/sudoers.d/trafic-ddev` and continuing through the sshd config, systemd unit, fail2ban jail and agent config ([2f4fef6], [#32])

### Changed

- **Agent**: Setup steps take an injected `SetupIo` — `exec`, `commandExists`, file I/O and `env` — with the real implementation as the default parameter. Tests drive the steps with a plain fake instead of mocking modules, and dry-run gets a single place to intercept writes ([2f4fef6], [#32])
- **Dev**: Agent test coverage 32% → 65%. New tests for SSH hardening, UFW rules, the fail2ban jail, unattended-upgrades, system limits and file permissions, the Docker install and daemon config, the ddev user and its sudoers rule, the DDEV apt repo, Traefik forward auth, the agent config and systemd unit, and the dry-run behaviour of `steps.ts` ([2f4fef6], [#32])
- **Dev**: Exclude `test/**` from coverage reports in both packages, so test helpers no longer count as production code ([2f4fef6], [#32])

### Fixed

- **CLI**: Always add the `--user` value to `--ssh-users`. Hardening writes an `AllowUsers` directive, so connecting as a user outside that list — `--user ubuntu` with the default `--ssh-users ddev`, for instance — locked that user out on their next connection. Nothing looked wrong at the time, because reloading sshd keeps the current session alive ([#31])
- **Agent**: Always add `$SUDO_USER` to `AllowUsers` during hardening, closing the same lockout on the on-server path (`sudo trafic-agent setup`) ([#31])
- **CLI**: Print the resulting SSH access list before making changes, so a `--dry-run` shows who keeps access ([#31])

## [0.1.25] - 2026.09.02

### Changed

- **CLI**, **Agent**: Install Node.js from the NodeSource apt repository instead of fnm. apt puts `node` and `npm` in `/usr/bin`, so `npm prefix -g` is `/usr` and the `trafic-agent` binary lands on root's `PATH` — the systemd unit resolves it with `which trafic-agent`, which needed a `/usr/local/bin` symlink before. More importantly, apt-managed Node.js receives security patches through the `unattended-upgrades` that the hardening step configures; an fnm install never did. Drops `/opt/fnm`, `/etc/profile.d/fnm.sh` and the `unzip` dependency ([9a6cec4], [#30])
- **Agent**: `installSystemDeps` also installs `gnupg` and `ca-certificates` — both apt repositories (DDEV and NodeSource) need `gpg --dearmor`, and a minimal Ubuntu image ships with neither ([9a6cec4], [#30])

### Fixed

- **CLI**: Only symlink the agent binary into `/usr/local/bin` when the npm global prefix is not already on root's `PATH`, instead of for every prefix except `/usr/local` ([9a6cec4], [#30])

## [0.1.24] - 2026.09.01

### Changed

- **Agent**: Upgrade `smol-toml` 1.6 → 1.8 ([5097cbe], [#29])
- **CI**: Upgrade GitHub Actions — `actions/checkout` v4 → v7 and `actions/setup-node` v4 → v7, which clears the Node 20 deprecation warning; `codecov/codecov-action` v5 → v7; pin `trufflesecurity/trufflehog` to v3.97.1 instead of tracking `@main` ([5097cbe], [#29])
- **Dev**: Upgrade the toolchain — `vitest` and `@vitest/coverage-v8` 4.1.0-beta.5 → 4.1.11, `vite` 8.0.0-beta.16 → 8.2.2 (both off beta), `oxlint` 1.51 → 1.80, `lint-staged` 16 → 17, `@types/node` 22 → 24 to match `engines.node` ([5097cbe], [#29])
- **Dev**: Replace `@typescript/native-preview` with `typescript` 7.0.2 — the native compiler now ships as a stable TypeScript release, so the dev preview is obsolete. Build and typecheck scripts call `tsc` instead of `tsgo` ([cb4784f], [#29])
- **Dev**: Set `types: ["node"]` in the shared tsconfig — TypeScript 7 no longer includes `@types` packages automatically ([cb4784f], [#29])

## [0.1.23] - 2026.09.01

### Added

- **CLI**: Add `trafic setup` — setup a new server over SSH from any machine with SSH access to it. Bootstraps Node.js 24 via fnm (installing `curl` and `unzip` when missing), installs `@studiometa/trafic-agent`, symlinks its binary into `/usr/local/bin`, then runs `trafic-agent setup` on the server. Supports `--tld`, `--email`, `--agent-version`, `--ssh-users`, `--no-hardening`, `--no-docker`, `--no-ddev` and `--dry-run`. Connects as `root` by default, or prefixes privileged commands with `sudo -n` for any other user ([3c049db], [#28])

### Changed

- **CLI**: `ssh.exec()` accepts an optional timeout — the server setup step uses 45 minutes instead of the 10-minute default, because Docker and DDEV installs are slow ([3c049db], [#28])

## [0.1.22] - 2026.03.05

### Fixed

- **Agent**: Fix auth bypass — switch Traefik from catch-all router (priority=1, ineffective against DDEV project routers) to entry point-level middleware via `static_config.trafic.yaml`; DDEV merges this into `.static_config.yaml` so every request on `http-80`/`http-443` passes through auth ([9c1adf5], [#27])
- **Agent**: Fix `basic_auth` parsing — TOML inline tables (`{username, password}`) were not normalized to `"user:pass"` strings, causing credentials to always fail ([f2ac2bc], [#27])
- **Agent**: Add migration `0008__traefik_entrypoint_middleware` — applies the Traefik config change on existing servers and restarts DDEV ([9c1adf5], [#27])
- **CI**: Run CI checks on `fix/**` branches ([b63e29b], [#27])

## [0.1.21] - 2026.03.05

### Fixed

- **Agent**: Fix `upgrade` loop — use `readlink -f` to resolve the binary symlink and read `package.json` directly for the installed version check ([be2b7b9])
- **Agent**: Fix UFW — allow trafic-agent port 9876 from Docker bridge subnets (`172.16.0.0/12`) so `ddev-router` can reach the forward-auth endpoint; without this auth silently times out ([bc9304e])
- **Agent**: Add migration `0007__ufw_docker_trafic_port` — adds the UFW rule on existing servers ([bc9304e])

## [0.1.20] - 2026.03.05

### Fixed

- **Agent**: Fix `upgrade` infinite loop — verify installed version from `package.json` on disk before re-execing, use `--prefer-online` to bypass npm cache, and guard re-exec with `TRAFIC_UPGRADE_REEXEC=1` env var ([99bc7ba], [#26])

## [0.1.19] - 2026.03.05

### Fixed

- **Agent**: Fix `getDockerGatewayIp()` — inspect `ddev_default` network first (where `ddev-router` actually runs) instead of the default `bridge` network ([ef986b4])
- **Agent**: Add migration `0006__traefik_gateway_ip_fix` — corrects the wrong IP written by migration `0005` on existing servers ([09bbc8a])

## [0.1.18] - 2026.03.05

### Fixed

- **Agent**: Fix Traefik forward-auth config — use Docker bridge gateway IP instead of `host.docker.internal`, which is not available on Linux and caused auth to be silently bypassed ([5e342d9], [#25])
- **Agent**: Add migration `0005__traefik_gateway_ip` — rewrites existing `trafic.yaml` in-place with the correct gateway IP ([a703523], [#25])

## [0.1.17] - 2026.03.05

### Fixed

- **Agent**: Fix setup — write `/etc/sudoers.d/trafic-ddev` to allow `ddev` user to run `ddev-hostname` without a password; without this rule `ddev start` fails in non-interactive contexts (migrations, upgrade) ([02af8ff], [#24])
- **Agent**: Add migration `0004__ddev_hostname_sudoers` — writes the sudoers rule on existing servers ([8d11700], [#24])

## [0.1.16] - 2026.03.05

### Fixed

- **Agent**: Fix `upgrade` — re-exec the newly installed binary after `npm install -g` so new migrations are picked up by the new process, not the old one ([dbf7562], [#23])
- **Agent**: Fix migration `0003__ddev_router_bind_all_interfaces` — replace `ddev restart router` (invalid) with `ddev poweroff && ddev start --all` ([84a82cf], [#23])

## [0.1.15] - 2026.03.05

### Fixed

- **Agent**: Fix DDEV setup — add `--router-bind-all-interfaces=true` to `ddev config global` so the router binds on all interfaces; without this external traffic got a 521 error ([6686bc5], [#22])
- **Agent**: Add migration `0003__ddev_router_bind_all_interfaces` — enables the flag and restarts the router on existing servers ([206c7ed], [#22])

## [0.1.14] - 2026.03.04

### Added

- **Agent**: `upgrade`/`update` now performs a full self-update — checks npm registry, installs latest version if available, runs pending migrations, and restarts the systemd service ([a891c4f], [#21])
- **Agent**: `update` command as alias for `upgrade` ([a891c4f], [#21])

## [0.1.13] - 2026.03.04

### Fixed

- **Agent**: Add migration `0002__mkcert_ddev_user` — install mkcert CA in the ddev user trust store on servers provisioned before 0.1.12 ([155af84], [#20])

### Changed

- **Agent**: Revert mkcert change from migration `0001__ddev_apt_repo` — released migrations are immutable; the fix is now a standalone migration ([155af84], [#20])

## [0.1.12] - 2026.03.04

### Fixed

- **Agent**: Fix mkcert CA not found by DDEV — run `mkcert -install` with `HOME=/home/ddev` and `chown` the result to `ddev:ddev` so the CA is installed in the ddev user trust store ([304fa0b], [#19])

### Changed

- **CI**: Add `CODECOV_TOKEN` and explicit `lcov.info` file paths to Codecov upload steps ([beaeab3], [#19])

## [0.1.11] - 2026.03.04

### Added

- **Agent**: Add `trafic-agent upgrade` command — versioned, forward-only migration system to update server tooling between releases without re-running `setup` ([9279484], [df92fc8], [#18])
- **Agent**: Add `0001__ddev_apt_repo` migration — migrates DDEV from manual tarball install to official apt repository on existing servers ([df92fc8], [#18])

### Changed

- **Agent**: Replace `better-sqlite3` native addon with built-in `node:sqlite` — no more C++ compilation on install ([f5d93d5], [#17])
- **Agent**: Remove `build-essential` and `python3` from install script — no longer needed without native addons ([5724b7a], [#17])

## [0.1.10] - 2026.03.04

### Fixed

- **Agent**: Fix DDEV install — use official apt repository instead of manual tarball, ensuring `ddev-hostname` and `mkcert` are always installed ([cdf41a4], [#14])

## [0.1.9] - 2026-03-04

### Fixed

- **CLI**: Fix `ddev start` via SSH — add `DDEV_NONINTERACTIVE=true` to prevent `ddev-hostname` lookup failure ([745770b])
- **Agent**: Fix setup — silence noisy Docker install script and `systemctl` output ([982da49])
- **Agent**: Fix setup — merge `ddev config global` calls and silence output ([56ca884], [5112332])
- **Agent**: Fix install script — suppress `needrestart` prompts during apt calls ([3a057d0])

### Fixed

- **CLI**: Report argument parse errors with a message and the help text. A dash-leading value such as `--trusted-proxy-hops -1` reads as another flag to `parseArgs`, which previously surfaced as a raw `TypeError` and stack trace ([c7d62ed], [#34])

### Security

- Update rollup to patch arbitrary file write vulnerability ([GHSA-mw96-cpmx-2vgc]) ([157f822])

## [0.1.8] - 2026-03-04

### Fixed

- **Agent**: Fix setup hanging on apt installs — add `NEEDRESTART_MODE=a` to suppress interactive service restart prompts
- **Agent**: Fix SSH service reload — use `ssh` before `sshd` (Ubuntu uses `ssh.service`)
- **Agent**: Fix SSH hardening locking out root — use `PermitRootLogin prohibit-password` and keep `root` in `AllowUsers` to retain key-based root access after setup

## [0.1.7] - 2026-03-04

### Changed

- **Agent**: `setup` reads existing `/etc/trafic/config.toml` to reuse `tld` on re-runs — `--tld` is no longer required when config already exists
- **Agent**: `setup` skips writing `/etc/trafic/config.toml` if it already exists to preserve user edits

### Fixed

- **Agent**: Fix `ddev start` — set `DDEV_NONINTERACTIVE=true` in systemd service to skip `ddev-hostname` `/etc/hosts` management (see [ddev/ddev#2696])
- **Agent**: Fix setup — install system dependencies (`jq`, `curl`, `rsync`) as a first step

## [0.1.6] - 2026-02-12

### Fixed

- **Agent**: Fix systemd service — use dynamic path for agent binary ([#11])

## [0.1.5] - 2026-02-12

### Fixed

- **Agent**: Fix setup — create config and data directories ([#10])

## [0.1.4] - 2026-02-12

### Fixed

- **Agent**: Fix DDEV setup — don't start router without a project ([#9])

## [0.1.3] - 2026-02-12

### Fixed

- **Agent**: Fix DDEV install — use manual download instead of buggy install script ([#8])

## [0.1.2] - 2026-02-12

### Fixed

- **Agent**: Fix DDEV install — run as ddev user, not root ([#7])

## [0.1.1] - 2026-02-12

### Added

- Add one-liner install script for server setup ([f086115], [36bca6b])

### Fixed

- **Agent**: Fix ESM `require()` errors in setup scripts ([1012821])

## [0.1.0] - 2026-02-09

### Added

- **CLI**: `trafic deploy` command — 7-step DDEV deployment orchestration
- **CLI**: `trafic destroy` command — delete DDEV project and remove directory
- **CLI**: SSH wrapper with exec, test, and rsync over native `node:child_process`
- **CLI**: Auto-detection of repo URL and branch from GitLab CI and GitHub Actions
- **CLI**: Preview environment support with `--preview <iid>` flag
- **CLI**: Step-based logger with colored output for CI readability
- **Agent**: Forward auth middleware for Traefik (IP whitelist, basic auth, tokens)
- **Agent**: Scale-to-zero — stop idle DDEV projects automatically
- **Agent**: Auto-start — waiting page that starts stopped projects on request
- **Agent**: Per-project config via `.ddev/config.trafic.yaml`
- **Agent**: `trafic-agent setup` command for server provisioning
- **Agent**: SQLite database for project state and request tracking
- GitHub Actions CI and publish workflows
- GitLab CI and GitHub Actions deployment examples
- Agent TOML configuration example

[0.1.48]: https://github.com/studiometa/trafic/compare/0.1.47...0.1.48
[0.1.47]: https://github.com/studiometa/trafic/compare/0.1.46...0.1.47
[0.1.46]: https://github.com/studiometa/trafic/compare/0.1.45...0.1.46
[0.1.45]: https://github.com/studiometa/trafic/compare/0.1.44...0.1.45
[2eb2953]: https://github.com/studiometa/trafic/commit/2eb2953
[#67]: https://github.com/studiometa/trafic/pull/67
[#68]: https://github.com/studiometa/trafic/pull/68
[#62]: https://github.com/studiometa/trafic/pull/62
[0.1.44]: https://github.com/studiometa/trafic/compare/0.1.43...0.1.44
[0.1.43]: https://github.com/studiometa/trafic/compare/0.1.42...0.1.43
[0.1.42]: https://github.com/studiometa/trafic/compare/0.1.41...0.1.42
[0.1.41]: https://github.com/studiometa/trafic/compare/0.1.40...0.1.41
[0.1.40]: https://github.com/studiometa/trafic/compare/0.1.39...0.1.40
[0.1.39]: https://github.com/studiometa/trafic/compare/0.1.38...0.1.39
[0.1.38]: https://github.com/studiometa/trafic/compare/0.1.37...0.1.38
[0.1.37]: https://github.com/studiometa/trafic/compare/0.1.36...0.1.37
[0.1.36]: https://github.com/studiometa/trafic/compare/0.1.35...0.1.36
[0.1.35]: https://github.com/studiometa/trafic/compare/0.1.34...0.1.35
[0.1.34]: https://github.com/studiometa/trafic/compare/0.1.33...0.1.34
[0.1.33]: https://github.com/studiometa/trafic/compare/0.1.32...0.1.33
[0.1.32]: https://github.com/studiometa/trafic/compare/0.1.31...0.1.32
[0.1.31]: https://github.com/studiometa/trafic/compare/0.1.30...0.1.31
[0.1.30]: https://github.com/studiometa/trafic/compare/0.1.29...0.1.30
[0.1.29]: https://github.com/studiometa/trafic/compare/0.1.28...0.1.29
[0.1.28]: https://github.com/studiometa/trafic/compare/0.1.27...0.1.28
[0.1.27]: https://github.com/studiometa/trafic/compare/0.1.26...0.1.27
[0.1.26]: https://github.com/studiometa/trafic/compare/0.1.25...0.1.26
[0.1.25]: https://github.com/studiometa/trafic/compare/0.1.24...0.1.25
[0.1.24]: https://github.com/studiometa/trafic/compare/0.1.23...0.1.24
[0.1.23]: https://github.com/studiometa/trafic/compare/0.1.22...0.1.23
[0.1.22]: https://github.com/studiometa/trafic/compare/0.1.21...0.1.22
[0.1.21]: https://github.com/studiometa/trafic/compare/0.1.20...0.1.21
[0.1.20]: https://github.com/studiometa/trafic/compare/0.1.19...0.1.20
[0.1.19]: https://github.com/studiometa/trafic/compare/0.1.18...0.1.19
[0.1.18]: https://github.com/studiometa/trafic/compare/0.1.17...0.1.18
[0.1.17]: https://github.com/studiometa/trafic/compare/0.1.16...0.1.17
[0.1.16]: https://github.com/studiometa/trafic/compare/0.1.15...0.1.16
[0.1.15]: https://github.com/studiometa/trafic/compare/0.1.14...0.1.15
[0.1.14]: https://github.com/studiometa/trafic/compare/0.1.13...0.1.14
[0.1.13]: https://github.com/studiometa/trafic/compare/0.1.12...0.1.13
[0.1.12]: https://github.com/studiometa/trafic/compare/0.1.11...0.1.12
[0.1.11]: https://github.com/studiometa/trafic/compare/0.1.10...0.1.11
[0.1.10]: https://github.com/studiometa/trafic/compare/0.1.9...0.1.10
[0.1.9]: https://github.com/studiometa/trafic/compare/0.1.8...0.1.9
[0.1.8]: https://github.com/studiometa/trafic/compare/0.1.7...0.1.8
[0.1.7]: https://github.com/studiometa/trafic/compare/0.1.6...0.1.7
[0.1.6]: https://github.com/studiometa/trafic/compare/0.1.5...0.1.6
[0.1.5]: https://github.com/studiometa/trafic/compare/0.1.4...0.1.5
[0.1.4]: https://github.com/studiometa/trafic/compare/0.1.3...0.1.4
[0.1.3]: https://github.com/studiometa/trafic/compare/0.1.2...0.1.3
[0.1.2]: https://github.com/studiometa/trafic/compare/0.1.1...0.1.2
[0.1.1]: https://github.com/studiometa/trafic/compare/0.1.0...0.1.1

[#7]: https://github.com/studiometa/trafic/pull/7
[#8]: https://github.com/studiometa/trafic/pull/8
[#9]: https://github.com/studiometa/trafic/pull/9
[#10]: https://github.com/studiometa/trafic/pull/10
[#11]: https://github.com/studiometa/trafic/pull/11
[#14]: https://github.com/studiometa/trafic/pull/14
[#17]: https://github.com/studiometa/trafic/pull/17
[#18]: https://github.com/studiometa/trafic/pull/18
[#19]: https://github.com/studiometa/trafic/pull/19
[#20]: https://github.com/studiometa/trafic/pull/20
[#21]: https://github.com/studiometa/trafic/pull/21
[#22]: https://github.com/studiometa/trafic/pull/22
[#23]: https://github.com/studiometa/trafic/pull/23
[#24]: https://github.com/studiometa/trafic/pull/24
[#25]: https://github.com/studiometa/trafic/pull/25
[#26]: https://github.com/studiometa/trafic/pull/26
[be2b7b9]: https://github.com/studiometa/trafic/commit/be2b7b9
[bc9304e]: https://github.com/studiometa/trafic/commit/bc9304e
[f2ac2bc]: https://github.com/studiometa/trafic/commit/f2ac2bc
[9c1adf5]: https://github.com/studiometa/trafic/commit/9c1adf5
[b63e29b]: https://github.com/studiometa/trafic/commit/b63e29b
[#27]: https://github.com/studiometa/trafic/pull/27
[3c049db]: https://github.com/studiometa/trafic/commit/3c049db
[#28]: https://github.com/studiometa/trafic/pull/28
[5097cbe]: https://github.com/studiometa/trafic/commit/5097cbe
[cb4784f]: https://github.com/studiometa/trafic/commit/cb4784f
[#29]: https://github.com/studiometa/trafic/pull/29
[9a6cec4]: https://github.com/studiometa/trafic/commit/9a6cec4
[#30]: https://github.com/studiometa/trafic/pull/30
[#31]: https://github.com/studiometa/trafic/pull/31
[2f4fef6]: https://github.com/studiometa/trafic/commit/2f4fef6
[#32]: https://github.com/studiometa/trafic/pull/32
[92c72da]: https://github.com/studiometa/trafic/commit/92c72da
[#33]: https://github.com/studiometa/trafic/pull/33
[c7d62ed]: https://github.com/studiometa/trafic/commit/c7d62ed
[#34]: https://github.com/studiometa/trafic/pull/34
[a29913e]: https://github.com/studiometa/trafic/commit/a29913e
[#35]: https://github.com/studiometa/trafic/pull/35
[983fcf4]: https://github.com/studiometa/trafic/commit/983fcf4
[#36]: https://github.com/studiometa/trafic/pull/36
[18bc15d]: https://github.com/studiometa/trafic/commit/18bc15d
[#37]: https://github.com/studiometa/trafic/pull/37
[#38]: https://github.com/studiometa/trafic/pull/38
[#39]: https://github.com/studiometa/trafic/pull/39
[#40]: https://github.com/studiometa/trafic/pull/40
[#41]: https://github.com/studiometa/trafic/pull/41
[#42]: https://github.com/studiometa/trafic/pull/42
[#43]: https://github.com/studiometa/trafic/pull/43
[#44]: https://github.com/studiometa/trafic/pull/44
[#45]: https://github.com/studiometa/trafic/pull/45
[#46]: https://github.com/studiometa/trafic/pull/46
[#47]: https://github.com/studiometa/trafic/pull/47
[#48]: https://github.com/studiometa/trafic/pull/48
[#49]: https://github.com/studiometa/trafic/pull/49
[#50]: https://github.com/studiometa/trafic/pull/50
[#51]: https://github.com/studiometa/trafic/pull/51
[#52]: https://github.com/studiometa/trafic/pull/52
[#53]: https://github.com/studiometa/trafic/pull/53
[#54]: https://github.com/studiometa/trafic/pull/54
[#55]: https://github.com/studiometa/trafic/pull/55
[#56]: https://github.com/studiometa/trafic/pull/56
[#57]: https://github.com/studiometa/trafic/pull/57
[9fbb16d]: https://github.com/studiometa/trafic/commit/9fbb16d
[#58]: https://github.com/studiometa/trafic/pull/58
[80c94ab]: https://github.com/studiometa/trafic/commit/80c94ab
[#61]: https://github.com/studiometa/trafic/pull/61
[#63]: https://github.com/studiometa/trafic/pull/63
[#65]: https://github.com/studiometa/trafic/pull/65
[#66]: https://github.com/studiometa/trafic/pull/66
[ddev/ddev#8698]: https://github.com/ddev/ddev/pull/8698
[#31]: https://github.com/studiometa/trafic/pull/31
[GHSA-mw96-cpmx-2vgc]: https://github.com/advisories/GHSA-mw96-cpmx-2vgc
[ddev/ddev#2696]: https://github.com/ddev/ddev/issues/2696

[745770b]: https://github.com/studiometa/trafic/commit/745770b
[5112332]: https://github.com/studiometa/trafic/commit/5112332
[982da49]: https://github.com/studiometa/trafic/commit/982da49
[56ca884]: https://github.com/studiometa/trafic/commit/56ca884
[157f822]: https://github.com/studiometa/trafic/commit/157f822
[3a057d0]: https://github.com/studiometa/trafic/commit/3a057d0
[cdf41a4]: https://github.com/studiometa/trafic/commit/cdf41a4
[f5d93d5]: https://github.com/studiometa/trafic/commit/f5d93d5
[5724b7a]: https://github.com/studiometa/trafic/commit/5724b7a
[9279484]: https://github.com/studiometa/trafic/commit/9279484
[df92fc8]: https://github.com/studiometa/trafic/commit/df92fc8
[304fa0b]: https://github.com/studiometa/trafic/commit/304fa0b
[beaeab3]: https://github.com/studiometa/trafic/commit/beaeab3
[155af84]: https://github.com/studiometa/trafic/commit/155af84
[a891c4f]: https://github.com/studiometa/trafic/commit/a891c4f
[6686bc5]: https://github.com/studiometa/trafic/commit/6686bc5
[206c7ed]: https://github.com/studiometa/trafic/commit/206c7ed
[dbf7562]: https://github.com/studiometa/trafic/commit/dbf7562
[84a82cf]: https://github.com/studiometa/trafic/commit/84a82cf
[02af8ff]: https://github.com/studiometa/trafic/commit/02af8ff
[8d11700]: https://github.com/studiometa/trafic/commit/8d11700
[5e342d9]: https://github.com/studiometa/trafic/commit/5e342d9
[a703523]: https://github.com/studiometa/trafic/commit/a703523
[ef986b4]: https://github.com/studiometa/trafic/commit/ef986b4
[09bbc8a]: https://github.com/studiometa/trafic/commit/09bbc8a
[99bc7ba]: https://github.com/studiometa/trafic/commit/99bc7ba
[0.1.0]: https://github.com/studiometa/trafic/releases/tag/0.1.0

[#59]: https://github.com/studiometa/trafic/issues/59
[1012821]: https://github.com/studiometa/trafic/commit/1012821
[f086115]: https://github.com/studiometa/trafic/commit/f086115
[36bca6b]: https://github.com/studiometa/trafic/commit/36bca6b
