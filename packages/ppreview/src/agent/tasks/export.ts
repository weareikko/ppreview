import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { parseDuration } from "../utils/config.js";
import { getScheduledDestroys, iterateAccessLogsSince } from "../utils/db.js";
import { nodeStatusDeps, readAgentStatus, type StatusDeps } from "./status.js";

/** The default time window of the exported access logs. */
export const DEFAULT_SINCE = "7d";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days, then hours, minutes and seconds, in this order: "7d", "1d12h", "90m". */
const SINCE_REGEX = /^(?:(\d+)d)?((?:\d+h)?(?:\d+m)?(?:\d+s)?)$/;

/**
 * Parse `--since`: a duration in days, hours, minutes and seconds, in this
 * order and without spaces. Returns undefined for anything else, or for zero.
 */
export function parseSince(value: string): number | undefined {
  const match = SINCE_REGEX.exec(value);

  if (!match) {
    return undefined;
  }

  const ms = Number(match[1] ?? 0) * DAY_MS + parseDuration(match[2]!);
  return ms > 0 ? ms : undefined;
}

/**
 * A scheduled removal in `scheduled-destroys.json`.
 *
 * This is a public contract, documented in docs/agent.md: add fields, but
 * never rename or remove one without a major version.
 */
export interface ScheduledDestroyExport {
  name: string;
  /** Date of the removal (ISO 8601) */
  destroyAt: string;
  /** Whether the removal backs up the project first */
  backup: boolean;
  /** Time limit of the backup in milliseconds, or null for the default */
  timeoutMs: number | null;
  /** Whether the removal has started: a cancel is then refused */
  removing: boolean;
}

/**
 * A line of `access-logs.ndjson`. Public contract, like
 * ScheduledDestroyExport.
 */
export interface AccessLogExport {
  project: string;
  /** Date of the request (ISO 8601) */
  timestamp: string;
  ip: string;
  userAgent: string;
  path: string;
}

/** What `exportAgentState` wrote. */
export interface ExportResult {
  projects: number;
  scheduledDestroys: number;
  accessLogs: number;
  /** Start of the access log window (ISO 8601) */
  since: string;
}

/** Lines of access-logs.ndjson written at a time. */
const LINES_PER_WRITE = 1000;

/**
 * Write the state of the agent to `dir`, which is created when it does not
 * exist:
 * - `projects.json`: the output of `ppreview agent status --json`
 * - `scheduled-destroys.json`: the scheduled removals, soonest first
 * - `access-logs.ndjson`: the access logs of the last `sinceMs`, oldest
 *   first, one JSON object per line
 *
 * The access logs hold IP addresses, so the files are readable by their
 * owner only, and a new directory too. Throws when `ddev list` fails, as the
 * status does.
 */
export async function exportAgentState(
  dir: string,
  sinceMs: number,
  deps: StatusDeps = nodeStatusDeps(),
): Promise<ExportResult> {
  const status = await readAgentStatus(deps);
  const since = deps.now() - sinceMs;
  const scheduledDestroys = getScheduledDestroys().map(
    ({ name, destroyAt, backup, timeoutMs, removing }): ScheduledDestroyExport => ({
      name,
      destroyAt: new Date(destroyAt).toISOString(),
      backup,
      timeoutMs: timeoutMs ?? null,
      removing,
    }),
  );

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJson(join(dir, "projects.json"), status);
  writeJson(join(dir, "scheduled-destroys.json"), {
    generatedAt: status.generatedAt,
    scheduledDestroys,
  });
  const accessLogs = writeAccessLogs(join(dir, "access-logs.ndjson"), since);

  return {
    projects: status.projects.length,
    scheduledDestroys: scheduledDestroys.length,
    accessLogs,
    since: new Date(since).toISOString(),
  };
}

function writeJson(path: string, data: unknown): void {
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

/** Write the access logs from `since`, and return how many. */
function writeAccessLogs(path: string, since: number): number {
  const fd = openSync(path, "w", 0o600);
  let count = 0;
  let lines: string[] = [];

  try {
    for (const { project, timestamp, ip, userAgent, path: requestPath } of iterateAccessLogsSince(since)) {
      const log: AccessLogExport = {
        project,
        timestamp: new Date(timestamp).toISOString(),
        ip,
        userAgent,
        path: requestPath,
      };
      lines.push(JSON.stringify(log));
      count++;

      if (lines.length === LINES_PER_WRITE) {
        writeSync(fd, `${lines.join("\n")}\n`);
        lines = [];
      }
    }

    if (lines.length > 0) {
      writeSync(fd, `${lines.join("\n")}\n`);
    }
  } finally {
    closeSync(fd);
  }

  return count;
}
