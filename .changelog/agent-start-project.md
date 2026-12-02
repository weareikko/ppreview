### Added

- **Agent**: Add `ppreview agent start-project <name>`. It starts a project the way the waiting page does: the project has the status `starting` during the start, so the idle sweep and `max_running_projects` do not stop it and a scheduled removal waits. Over `max_running_projects`, it first stops the projects with the oldest access. Then it runs `ddev start` (unless the project runs) and records the project as running and accessed now. It waits for a start by another process, and fails for a project that `ppreview agent destroy` is removing

### Changed

- **Breaking**: **CLI**: `ppreview deploy` starts the project with `ppreview agent start-project` instead of `ddev start`. The deploy now applies `max_running_projects`, and the idle sweep stops the deployed project after its idle timeout. Run `sudo ppreview agent upgrade` on the server before you use this CLI version: an older agent does not know the command, and the deploy fails with `Unknown command: start-project`
- **Agent**: A scheduled removal waits while the agent starts the project
