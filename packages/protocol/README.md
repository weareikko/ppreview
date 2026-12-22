# @ppreview/protocol

Types and rules of the protocol between the [ppreview](https://github.com/weareikko/ppreview) agent and a control plane. No runtime dependency.

The agent opens every connection. With a `[cloud]` section in its config, it POSTs a `Report` to `<url>/api/agent/report` (`REPORT_PATH`) with `Authorization: Bearer <token>`, every few seconds. The `ReportResponse` carries the `Command`s to run and the next interval. The `CommandResult`s go in a later report.

```ts
import { strictestMode, type Report, type ReportResponse } from "@ppreview/protocol";

// The agent and the control plane each have a mode: the stricter wins
strictestMode("execute", "dry-run"); // "dry-run"
```

| Export | Use |
|---|---|
| `Report`, `ReportResponse` | Body and response of the report request |
| `Command`, `CommandResult`, `COMMAND_ACTIONS`, `isCommandAction` | The commands an agent accepts: `start`, `stop`, `restart`, `restart-router` |
| `SERVER_MODES`, `DEFAULT_MODE`, `isServerMode`, `strictestMode` | `read-only`, `dry-run` (default) and `execute` |
| `OUTPUT_LIMIT` | The most characters of output an agent sends for a command |
| `REPORT_PATH` | `/api/agent/report` |

The agent side is described in [docs/agent.md](https://github.com/weareikko/ppreview/blob/main/docs/agent.md#control-plane-cloud). The package has the version of `ppreview`.

## License

MIT
