import {
  getProject,
  markProjectRunning,
  setProjectStatus,
} from "../utils/db.js";
import {
  listProjects,
  nodeDdevRunner,
  stopProject,
  type DdevRunner,
} from "../utils/ddev.js";
import { loadProjectConfig, shouldNeverStop } from "../utils/project-config.js";
import type { DdevProject, ProjectRecord } from "../types.js";

/**
 * What the limit needs from the outside world. Injected so a test can set
 * the DDEV state and record the stops without a DDEV install.
 */
export interface RunningLimitDeps {
  listProjects: () => Promise<DdevProject[]>;
  stopProject: (name: string) => Promise<boolean>;
  getProject: typeof getProject;
  setProjectStatus: (name: string, status: "running" | "stopped") => void;
  /** Mark running and accessed now, unless the status changed meanwhile */
  markProjectRunning: (name: string) => boolean;
}

/**
 * The real dependencies: the agent database, and DDEV through `run`. The
 * default runner is the real one.
 */
export function ddevRunningLimitDeps(
  run: DdevRunner = nodeDdevRunner,
): RunningLimitDeps {
  return {
    listProjects: () => listProjects(run),
    stopProject: (name) => stopProject(name, run),
    getProject,
    setProjectStatus: (name, status) => setProjectStatus(name, status),
    markProjectRunning: (name) => markProjectRunning(name),
  };
}

/** Whether the agent works on a project, so it must not be stopped. */
function isBusy(record: ProjectRecord): boolean {
  return record.status === "starting" || record.status === "destroying";
}

/**
 * Whether a project's own config says `idle_timeout: never`, for the
 * projects of DDEV's project list (name -> directory).
 */
export function neverStopsIn(projects: Map<string, string>): (name: string) => boolean {
  return (name) => {
    const projectDir = projects.get(name);
    return projectDir ? shouldNeverStop(loadProjectConfig(projectDir)) : false;
  };
}

export interface RunningLimitOptions {
  /** max_running_projects: 0 means no limit */
  max: number;
  /** Whether a project's own config says never to stop it */
  neverStops: (name: string) => boolean;
}

/** DDEV states where the project's containers are up and use memory. */
export function isUp(project: Pick<DdevProject, "status">): boolean {
  return (
    project.status === "running" ||
    project.status === "starting" ||
    project.status === "unhealthy"
  );
}

/**
 * Bring the database in line with `ddev list`, and return that list.
 *
 * A project can start outside the agent (`ddev start` by hand, a deploy by
 * a CLI older than `ppreview agent start-project`), so the database does not
 * know about every running project. A project that runs while the database
 * says it is stopped (or has no record of it) was started that way. It is
 * recorded as running and accessed now: the idle sweep then stops it after
 * its idle timeout, and max_running_projects does not stop it first, right
 * after its start. A project the database says
 * runs while DDEV says it does not was stopped outside the agent, and is
 * recorded as stopped, so its next start is seen too.
 *
 * A busy status ("starting", "destroying") never changes here.
 */
async function syncStatusesWithDdev(
  deps: RunningLimitDeps,
): Promise<DdevProject[]> {
  const projects = await deps.listProjects();

  for (const project of projects) {
    const status = deps.getProject(project.name)?.status;

    if (isUp(project) && (status === undefined || status === "stopped")) {
      if (deps.markProjectRunning(project.name)) {
        console.log(`Set ${project.name} to running: DDEV shows it up, the agent did not start it`);
      }
    } else if (!isUp(project) && status === "running") {
      deps.setProjectStatus(project.name, "stopped");
      console.log(`Set ${project.name} to stopped: DDEV shows it ${project.status}`);
    }
  }

  return projects;
}

/**
 * Bring the database in line with DDEV (see syncStatusesWithDdev), then stop
 * the least recently used projects until `max` or fewer run.
 *
 * A project runs when `ddev list` shows it up, or when the agent is starting
 * it (status "starting" in the database). The projects the agent is starting
 * count too, because DDEV shows them stopped until their containers exist:
 * the waiting page marks its project "starting" before it calls this, so
 * that project counts once whether DDEV shows it up or not, and calls made
 * for starts at the same time each see all of them.
 *
 * Projects with `idle_timeout: never`, projects the agent is starting and
 * projects `ppreview agent destroy` is removing (status "destroying": its
 * backup starts a stopped project) are never stopped. When no other project
 * can be stopped, a warning is logged and the server stays over the limit.
 * With `max` 0 (no limit), it stops nothing.
 *
 * Returns the names of the projects it stopped.
 */
export async function enforceRunningLimit(
  options: RunningLimitOptions,
  deps: RunningLimitDeps = ddevRunningLimitDeps(),
): Promise<string[]> {
  const { max, neverStops } = options;
  const projects = await syncStatusesWithDdev(deps);

  if (max <= 0) return [];

  const running: ProjectRecord[] = [];

  for (const project of projects) {
    const record = deps.getProject(project.name);

    if (record && (isUp(project) || record.status === "starting")) {
      running.push(record);
    }
  }

  const excess = running.length - max;

  if (excess <= 0) return [];

  const candidates = running
    .filter((record) => !isBusy(record) && !neverStops(record.name))
    .sort((a, b) => a.lastAccess - b.lastAccess)
    .slice(0, excess);

  const stopped: string[] = [];

  for (const record of candidates) {
    console.log(
      `Stopping ${record.name}: ${running.length} projects running, max_running_projects is ${max}`,
    );

    if (await deps.stopProject(record.name)) {
      deps.setProjectStatus(record.name, "stopped");
      stopped.push(record.name);
    } else {
      console.error(`Failed to stop: ${record.name}`);
    }
  }

  if (stopped.length < excess) {
    console.warn(
      `${running.length - stopped.length} projects running, max_running_projects is ${max}: no other project can be stopped`,
    );
  }

  return stopped;
}
