### Added

- **Agent**: `ppreview agent export --dir <dir>` writes the state of the agent as files: `projects.json` (the output of `ppreview agent status --json`), `scheduled-destroys.json` and `access-logs.ndjson`. `--since` sets the period of the access logs (default `7d`, `30d` at most). `docs/agent.md` documents these formats as a public contract
