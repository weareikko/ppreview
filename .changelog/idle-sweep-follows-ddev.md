### Fixed

- **Agent**: The idle sweep stops the projects that `ppreview deploy` started. At each sweep, a project that `ddev list` shows up while the agent database says `stopped`, or has no row for it, gets the status `running` and a last access of now. The sweep then stops it after its idle timeout, also when `max_running_projects` is `0`. Before, the sweep examined only the rows with the status `running`, so a deployed project never stopped. Servers deployed before this change need no migration: the next sweep corrects their database
- **Agent**: The idle sweep logs each status that it corrects from `ddev list`
- **Agent**: The idle scheduler skips a sweep while the previous sweep still runs, and logs it. A sweep stops the projects one at a time, so it can take longer than `idle_check_interval`. Before, two sweeps could run at the same time and stop the same projects twice

### Added

- **Agent**: `ppreview agent audit` compares the threads of the `ddev` user with its `nproc` limit (`ddev threads` check). It warns above 75% of the limit and fails above 90%. At the limit, deploys fail in `git fetch` or `mkcert`
