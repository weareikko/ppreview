import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { parseDuration } from "../utils/config.js";
import { getScheduledDestroys, iterateAccessLogsSince } from "../utils/db.js";
import { ACCESS_LOG_RETAIN_DAYS } from "./access-logs.js";
import { nodeStatusDeps, readAgentStatus, type StatusDeps } from "./status.js";

/** The default time window of the exported access logs. */
export const DEFAULT_SINCE = "7d";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days, then hours, minutes and seconds, in this order: "7d", "1d12h", "90m". */
const SINCE_REGEX = /^(?:(\d+)d)?((?:\d+h)?(?:\d+m)?(?:\d+s)?)$/;

/**
 * Parse `--since`: a duration in days, hours, minutes and seconds, in this
 * order and without spaces. Returns undefined for anything else, for zero,
 * or for more than the access log retention: older logs do not exist.
 */
export function parseSince(value: string): number | undefined {
  const match = SINCE_REGEX.exec(value);

  if (!match) {
    return undefined;
  }

  const ms = Number(match[1] ?? 0) * DAY_MS + parseDuration(match[2]!);
  return ms > 0 && ms <= ACCESS_LOG_RETAIN_DAYS * DAY_MS ? ms : undefined;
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
 * owner only, and a new directory too. Each file is written to a new
 * temporary file first, and the files replace those of an earlier export
 * only when all of them are written. Before a rename replaces a file of the
 * earlier export, a hard link keeps it at a backup name, and a failed
 * rename puts it back: a failed export leaves the earlier one as it was.
 * Throws when `ddev list` fails, as the status does, and then writes
 * nothing.
 */
export async function exportAgentState(
  dir: string,
  sinceMs: number,
  deps: StatusDeps = nodeStatusDeps(),
): Promise<ExportResult> {
  // Read once: projects.json and scheduled-destroys.json show the same list
  const scheduled = getScheduledDestroys();
  const status = await readAgentStatus(deps, scheduled);
  const since = deps.now() - sinceMs;
  const scheduledDestroys = scheduled.map(
    ({ name, destroyAt, backup, timeoutMs, removing }): ScheduledDestroyExport => ({
      name,
      destroyAt: new Date(destroyAt).toISOString(),
      backup,
      timeoutMs: timeoutMs ?? null,
      removing,
    }),
  );

  prepareExportDir(dir);

  /**
   * `kept` is true when `backup` links to the file of the earlier export,
   * and `placed` when the new file has its name.
   */
  const files: { temp: string; backup: string; path: string; kept: boolean; placed: boolean }[] = [];
  /** Create a new temporary file for `name`, for its owner only. */
  const create = (name: string): number => {
    const prefix = join(dir, `.${name}.${randomUUID()}`);
    const fd = openSync(`${prefix}.tmp`, "wx", 0o600);
    files.push({
      temp: `${prefix}.tmp`,
      backup: `${prefix}.old`,
      path: join(dir, name),
      kept: false,
      placed: false,
    });
    return fd;
  };
  let accessLogs: number;

  try {
    writeJson(create("projects.json"), status);
    writeJson(create("scheduled-destroys.json"), {
      generatedAt: status.generatedAt,
      scheduledDestroys,
    });
    accessLogs = writeAccessLogs(create("access-logs.ndjson"), since);

    for (const file of files) {
      file.kept = keepBackup(file.path, file.backup);
      renameSync(file.temp, file.path);
      file.placed = true;
    }
  } catch (error) {
    // Put back the earlier export, then remove what this one wrote
    for (const file of files) {
      if (file.placed && file.kept) {
        renameSync(file.backup, file.path);
      } else if (file.placed) {
        rmSync(file.path, { force: true });
      }
      rmSync(file.backup, { force: true });
      rmSync(file.temp, { force: true });
    }
    throw error;
  }

  for (const file of files) {
    rmSync(file.backup, { force: true });
  }

  return {
    projects: status.projects.length,
    scheduledDestroys: scheduledDestroys.length,
    accessLogs,
    since: new Date(since).toISOString(),
  };
}

/**
 * Create `dir` for its owner only when it does not exist, and refuse a
 * directory that another user could change: a symbolic link, a directory of
 * another user, or one that the group or others can write to.
 */
function prepareExportDir(dir: string): void {
  if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) {
    // mkdir applies the umask
    chmodSync(dir, 0o700);
  }

  const stat = lstatSync(dir);

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${dir} is not a directory: a symbolic link is refused`);
  }

  if (stat.uid !== process.getuid?.()) {
    throw new Error(`${dir} belongs to another user`);
  }

  if ((stat.mode & 0o022) !== 0) {
    throw new Error(`${dir} is writable by its group or by others: run chmod go-w ${dir}`);
  }
}

/**
 * Link `backup` to the file at `path`, and return whether there was a file
 * (or a symbolic link, which is not followed) to link. The file keeps its
 * name, so a reader never finds it missing.
 */
function keepBackup(path: string, backup: string): boolean {
  try {
    linkSync(path, backup);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Write `data` as JSON to `fd`, then close it. */
function writeJson(fd: number, data: unknown): void {
  try {
    writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
}

/** Write the access logs from `since` to `fd`, close it, and return how many. */
function writeAccessLogs(fd: number, since: number): number {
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
