### Added

- **Agent**: Report the state of the server to a control plane and run the `start`, `stop`, `restart` and `restart-router` commands it sends back, with a new `[cloud]` section (`url`, `token`, `server`, `interval`, `mode`). Outgoing HTTPS only; `mode` caps the commands at `read-only`, `dry-run` (default) or `execute`
- **Agent**: Migration `0028__cloud_reporter_to_agent` moves the settings of a separate `ppreview-reporter` service to `[cloud]`, then removes that service
- **Protocol**: New `@ppreview/protocol` package with the types of the protocol between the agent and a control plane, without dependency
