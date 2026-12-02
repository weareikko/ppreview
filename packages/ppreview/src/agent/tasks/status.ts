import { existsSync } from "node:fs";
import {
  getProjects,
  getScheduledDestroys,
  isProcessAlive,
  openReadOnlyDb,
  systemClock,
  type Clock,
} from "../utils/db.js";
import { listDdevProjects, nodeDdevRunner, type DdevRunner } from "../utils/ddev.js";
import { openDestroyDb } from "./destroy-project.js";
import { isUp } from "./running-limit.js";
import type { DdevProject, ProjectRecord, ScheduledDestroy } from "../types.js";

/**
 * The state of one project, as `ppreview agent status --json` prints it.
 *
 * This is a public contract, documented in docs/agent.md: add fields, but
 * never rename or remove one without a major version.
 */
export interface ProjectState {
  name: string;
  /** Status in the agent database, or null when it has no row */
  dbStatus: ProjectRecord["status"] | null;
  /** Status from `ddev list`, or null when DDEV does not list the project */
  ddevStatus: DdevProject["status"] | null;
  /**
   * Last request through the agent, or the time the agent first recorded the
   * project (ISO 8601). Null when it has no row
   */
  lastAccess: string | null;
  /** Date of the scheduled removal (ISO 8601), or null when none is scheduled */
  destroyAt: string | null;
  /** Whether the database and DDEV disagree, see `hasDrift` */
  drift: boolean;
  /**
   * Whether the database status is "starting" or "destroying" and the process
   * that set it is gone. The service sets it back later
   */
  stale: boolean;
}

/** The output of `ppreview agent status --json`. */
export interface AgentStatus {
  /** When the state was read (ISO 8601) */
  generatedAt: string;
  projects: ProjectState[];
}

/** What the status needs from the outside world. Injected for the tests. */
export interface StatusDeps {
  listDdevProjects: () => Promise<DdevProject[]>;
  now: Clock;
  /** Whether the process that set a busy status still lives */
  isProcessAlive: (pid: number) => boolean;
}

/** The real dependencies: DDEV through `run`, the system clock and processes. */
export function nodeStatusDeps(run: DdevRunner = nodeDdevRunner): StatusDeps {
  return { listDdevProjects: () => listDdevProjects(run), now: systemClock, isProcessAlive };
}

/**
 * Whether the agent database and DDEV disagree about a project.
 *
 * - "running" in the database: DDEV must list the project up.
 * - "stopped" in the database: DDEV must list the project, and not up.
 * - No row: drift only when DDEV lists the project up, because a project
 *   that was never requested has no row.
 * - "starting" and "destroying": drift only when `stale`, because the process
 *   that set the status is gone. While it lives, it works on the project, and
 *   DDEV shows the project in any state meanwhile.
 */
export function hasDrift(
  dbStatus: ProjectState["dbStatus"],
  ddevStatus: ProjectState["ddevStatus"],
  stale = false,
): boolean {
  const up = ddevStatus !== null && isUp({ status: ddevStatus });

  switch (dbStatus) {
    case "running":
      return !up;
    case "stopped":
      return ddevStatus === null || up;
    case null:
      return up;
    default:
      return stale;
  }
}

/**
 * Read the state of every project: the projects of the agent database, of
 * DDEV and of the scheduled removals, by name. Throws when `ddev list`
 * fails, because the drift cannot be known without it.
 *
 * `scheduled` lets a caller that also writes the scheduled removals read
 * them once, so both show the same list.
 */
export async function readAgentStatus(
  deps: StatusDeps = nodeStatusDeps(),
  scheduled: ScheduledDestroy[] = getScheduledDestroys(),
): Promise<AgentStatus> {
  const ddev = new Map((await deps.listDdevProjects()).map((p) => [p.name, p.status]));
  const records = new Map(getProjects().map((r) => [r.name, r]));
  const destroys = new Map(scheduled.map((d) => [d.name, d.destroyAt]));
  const names = [...new Set([...records.keys(), ...ddev.keys(), ...destroys.keys()])].sort();

  const projects = names.map((name): ProjectState => {
    const record = records.get(name);
    const dbStatus = record?.status ?? null;
    const ddevStatus = ddev.get(name) ?? null;
    const destroyAt = destroys.get(name);
    // Like releaseStaleStatuses, without its write: a busy status without a
    // process id comes from an older version, and is stale too
    const busy = dbStatus === "starting" || dbStatus === "destroying";
    const pid = record?.statusPid ?? null;
    const stale = busy && (pid === null || !deps.isProcessAlive(pid));

    return {
      name,
      dbStatus,
      ddevStatus,
      lastAccess: record ? new Date(record.lastAccess).toISOString() : null,
      destroyAt: destroyAt === undefined ? null : new Date(destroyAt).toISOString(),
      drift: hasDrift(dbStatus, ddevStatus, stale),
      stale,
    };
  });

  return { generatedAt: new Date(deps.now()).toISOString(), projects };
}

/** The state as a table for a human, with a summary line. */
export function formatStatusTable({ projects }: AgentStatus): string {
  if (projects.length === 0) {
    return "No project";
  }

  const header = ["NAME", "DB", "DDEV", "LAST ACCESS", "REMOVAL", "DRIFT"];
  const rows = projects.map((p) => [
    p.name,
    p.dbStatus ?? "-",
    p.ddevStatus ?? "-",
    p.lastAccess ?? "-",
    p.destroyAt ?? "-",
    p.stale ? "stale" : p.drift ? "yes" : "",
  ]);
  const widths = header.map((title, i) => Math.max(title.length, ...rows.map((row) => row[i]!.length)));
  const lines = [header, ...rows].map((row) =>
    row
      .map((cell, i) => cell.padEnd(widths[i]!))
      .join("  ")
      .trimEnd(),
  );
  const drifts = projects.filter((p) => p.drift).length;

  const count = `${projects.length} project${projects.length === 1 ? "" : "s"}`;

  return [...lines, "", `${count}, ${drifts} with drift`].join("\n");
}

/**
 * Open the agent database read-only for a command that reads it. A missing
 * database is an error: the service creates it, and a reader must not create
 * an empty one in its place.
 */
export function openExistingDb(dbPath: string): void {
  if (!existsSync(dbPath)) {
    throw new Error(`${dbPath} does not exist`);
  }

  openDestroyDb(dbPath, openReadOnlyDb);
}
