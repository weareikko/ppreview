### Added

- **Agent**: `ppreview agent status` shows each project: its status in the agent database and in DDEV, its last access, its scheduled removal, a `drift` flag when the two statuses disagree and a `stale` flag for a `starting` or `destroying` status whose process is gone. It opens the database read-only. `--json` prints the same state as JSON. `docs/agent.md` documents this format as a public contract
