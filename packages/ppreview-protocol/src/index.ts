/**
 * The protocol between the ppreview agent and a control plane.
 *
 * The agent opens every connection: it POSTs a report to
 * `<url>/api/agent/report` with its server token, and the response carries
 * the commands to run. The agent needs no inbound port. The results of the
 * commands go in a later report.
 *
 * This package has no runtime dependency, so a control plane can import it
 * without the agent code.
 */

/** Path of the report endpoint, relative to the URL of the control plane. */
export const REPORT_PATH = "/api/agent/report";

/** Status of a project, as the agent stores it in its database. */
export type ProjectStatus = "running" | "stopped" | "starting" | "destroying";

export interface ReportedProject {
  name: string;
  status: ProjectStatus;
  /** Epoch milliseconds. */
  lastAccess: number;
}

/** A removal scheduled with `ppreview agent destroy --delay`. */
export interface ReportedDestroy {
  name: string;
  /** Epoch milliseconds. */
  destroyAt: number;
  backup: boolean;
  /** Whether the agent has started to remove the project. */
  removing: boolean;
}

export interface SystemStats {
  /** Disk of the projects directory, in bytes. */
  disk: { path: string; total: number; free: number };
  /** In bytes. */
  memory: { total: number; free: number };
  loadavg: number[];
}

/**
 * What an agent does with the commands of the control plane, from the
 * strictest: refuse them, log them and report them done, or run them. The
 * agent has its own cap (its config) and the control plane has its mode: the
 * stricter of the two wins, on both sides.
 */
export const SERVER_MODES = ["read-only", "dry-run", "execute"] as const;
export type ServerMode = (typeof SERVER_MODES)[number];

/** The mode of a peer that sends none. */
export const DEFAULT_MODE: ServerMode = "dry-run";

export function isServerMode(value: unknown): value is ServerMode {
  return (SERVER_MODES as readonly unknown[]).includes(value);
}

/** The stricter of two modes. A missing or unknown mode counts as the default. */
export function strictestMode(a: unknown, b: unknown): ServerMode {
  const rank = (mode: unknown): number => SERVER_MODES.indexOf(isServerMode(mode) ? mode : DEFAULT_MODE);
  return SERVER_MODES[Math.min(rank(a), rank(b))]!;
}

/** The commands an agent accepts. The agent refuses anything else. */
export const COMMAND_ACTIONS = ["start", "stop", "restart", "restart-router"] as const;
export type CommandAction = (typeof COMMAND_ACTIONS)[number];

export function isCommandAction(value: unknown): value is CommandAction {
  return (COMMAND_ACTIONS as readonly unknown[]).includes(value);
}

export interface Command {
  id: string;
  action: CommandAction;
  /** Required for start, stop and restart. */
  project?: string | null;
}

export interface CommandResult {
  id: string;
  ok: boolean;
  /** The end of what the command printed, at most `OUTPUT_LIMIT` characters. */
  output: string;
}

/** The most characters of output that an agent sends for a command. */
export const OUTPUT_LIMIT = 4000;

/** Body of `POST <url>/api/agent/report`. */
export interface Report {
  /** Name of the server. The control plane checks it against the token. */
  server: string;
  /** Version of the ppreview agent. */
  agentVersion: string;
  /** `tld` of the agent config: a preview answers on https://<project>.<tld>. */
  tld?: string;
  /** The cap of the agent (its config). Missing: dry run. */
  mode?: ServerMode;
  /** Epoch milliseconds. */
  reportedAt: number;
  projects: ReportedProject[];
  scheduledDestroys: ReportedDestroy[];
  system: SystemStats;
  /** Results of the commands received in a previous response. */
  results: CommandResult[];
}

/** Response of `POST <url>/api/agent/report`. */
export interface ReportResponse {
  commands: Command[];
  /** Seconds until the next report. */
  interval: number;
  /** The mode of the control plane. Missing: dry run. */
  mode?: ServerMode;
}
