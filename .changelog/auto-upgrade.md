### Added

- **Agent**: `ppreview agent upgrade --auto` installs only the versions of ppreview and DDEV without breaking changes: the highest newer version with the same major number, or with the same minor number on 0.x. A server on ppreview `0.2.3` gets the highest `0.2.x`, never `0.3.0`, and a server on DDEV `1.24.3` gets the highest `1.x.y`, never `2.0.0`. `--auto --dry-run` shows the selected versions and changes nothing
- **Agent**: A weekly systemd timer, `ppreview-upgrade.timer`, runs `ppreview agent upgrade --auto` as root. Setup enables it, and the new migration `0026__upgrade_timer` adds it to existing servers. Read the result of each run with `journalctl -u ppreview-upgrade`, and disable it with `sudo systemctl disable --now ppreview-upgrade.timer`. See [Automatic upgrade](docs/agent.md#automatic-upgrade)

### Changed

- **Agent**: `ppreview agent upgrade` installs the exact version that it selects from all the published stable versions (`npm install -g ppreview@<version>`, `apt-get install -y ddev=<version>`), instead of `ppreview@latest` and `apt-get install --only-upgrade ddev`. It ignores prereleases
- **Agent**: `ppreview agent upgrade` takes a lock on `/run/ppreview-upgrade.lock`, so two upgrades never run at the same time. When another upgrade holds the lock, it changes nothing and exits with code 1 (code 0 with `--auto`)
- **Agent**: When a running project does not restart after a DDEV upgrade, `ppreview agent upgrade` still restarts the service, then exits with code 1
- **Agent**: A failed `npm install` during `ppreview agent upgrade` is a warning: the upgrade continues with the migrations, DDEV and the service restart
