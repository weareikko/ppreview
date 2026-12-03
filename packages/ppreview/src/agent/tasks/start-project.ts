import { existsSync } from "node:fs";
import {
  claimProjectStart,
  getProject,
  releaseStaleStatuses,
  setProjectStatus,
  systemClock,
  updateProjectAccess,
  type Clock,
} from "../utils/db.js";
import {
  getProjectInfo,
  loadProjectList,
  nodeDdevRunner,
  startProjectInDir,
  type DdevRunner,
} from "../utils/ddev.js";
import { resolveProjectDir } from "./destroy-project.js";
import { ddevRunningLimitDeps, enforceRunningLimit, neverStopsIn } from "./running-limit.js";
import type { AgentConfig, DdevProject } from "../types.js";

/** What startWithinLimit needs. The waiting page passes its ServerDeps. */
export interface StartDeps {
  /**
   * Stop projects until the running ones fit under max_running_projects. The
   * project marked "starting" counts as running, so it has its slot.
   */
  makeRoom: () => Promise<unknown>;
  startProject: (name: string) => Promise<boolean>;
  setProjectStatus: (name: string, status: "running" | "stopped") => void;
  updateProjectAccess: (name: string) => void;
}

/**
 * Make room under max_running_projects, then start a project that the
 * caller marked "starting". Returns whether the start succeeded.
 *
 * A started project gets the status "running" and a last access of now, so
 * the idle sweep stops it after its idle timeout. A failed start sets the
 * status "stopped": a "starting" that stays would wedge the waiting page.
 *
 * A failure to make room does not block the start: a page that never comes
 * up is worse than a server one project over its limit.
 */
export async function startWithinLimit(name: string, deps: StartDeps): Promise<boolean> {
  try {
    await deps.makeRoom();
  } catch (error: unknown) {
    console.error(`Could not make room for ${name}:`, error);
  }

  try {
    if (await deps.startProject(name)) {
      deps.updateProjectAccess(name);
      deps.setProjectStatus(name, "running");
      return true;
    }
  } catch (error: unknown) {
    console.error(`Could not start ${name}:`, error);
  }

  deps.setProjectStatus(name, "stopped");
  return false;
}

/** How long `ppreview agent start-project` waits for a start by another process. */
const WAIT_LIMIT_MS = 10 * 60 * 1000;

/** Time between two checks of that start. */
const WAIT_STEP_MS = 2000;

/** What startProjectForDeploy needs from the outside world. */
export interface ProjectStartIo {
  /** ddev for describe, list and stop */
  run: DdevRunner;
  /** `ddev start` in the project directory */
  start: (dir: string) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: Clock;
}

/** The real outside world. */
export const nodeProjectStartIo: ProjectStartIo = {
  run: nodeDdevRunner,
  start: startProjectInDir,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: systemClock,
};

/**
 * Start a project for `ppreview deploy`, the way the waiting page starts one
 * (`ppreview agent start-project <name>`).
 *
 * 1. Mark the project "starting" (claimProjectStart). While it has this
 *    status, the idle sweep and max_running_projects do not stop it, the
 *    waiting page does not start it again, and the scheduled removal waits.
 *    When another process is starting it (the waiting page, an upgrade),
 *    wait until that start ends. Refuse a project that
 *    `ppreview agent destroy` is removing.
 * 2. When DDEV shows the project running and ddev-router healthy, keep it
 *    as it is. A running project without its router is not reachable: the
 *    project containers stay up when the router is removed, and only
 *    `ddev start` creates the router again.
 * 3. Else stop the least recently used projects over max_running_projects,
 *    then run `ddev start` in the project directory.
 * 4. Set the status "running" and the last access to now, or "stopped"
 *    after a failed start.
 *
 * The directory comes from DDEV's project list, else `<projects_dir>/<name>`
 * for a project that DDEV does not list yet. The database must be open
 * (`initDb`). Throws when the project cannot start.
 */
export async function startProjectForDeploy(
  name: string,
  config: AgentConfig,
  io: ProjectStartIo = nodeProjectStartIo,
): Promise<void> {
  const dir = resolveProjectDir(name, config);

  if (!existsSync(dir)) {
    throw new Error(
      `${dir} does not exist. Set projects_dir in the agent config to the directory that \`ppreview deploy\` uses`,
    );
  }

  await claimStart(name, io);

  const info = await getProjectInfo(name, io.run);

  if (info?.status === "running" && info.routerStatus === "healthy") {
    console.log(`${name} is already running`);
    updateProjectAccess(name);
    setProjectStatus(name, "running");
    return;
  }

  if (info?.status === "running") {
    console.log(`${name} is running, but ddev-router is ${info.routerStatus ?? "unknown"}`);
  }

  const projects = loadProjectList(config.projectListPath);
  const max = config.maxRunningProjects;
  const limitDeps = ddevRunningLimitDeps(io.run);

  console.log(`Starting ${name}`);

  const started = await startWithinLimit(name, {
    makeRoom: async () =>
      max > 0 &&
      enforceRunningLimit(
        { max, neverStops: neverStopsIn(projects) },
        {
          ...limitDeps,
          // On its first deploy, DDEV does not list the project yet. It
          // must count all the same, so that it has its slot
          listProjects: async () => withProject(await limitDeps.listProjects(), name, dir),
        },
      ),
    startProject: () => io.start(dir),
    setProjectStatus: (project, status) => setProjectStatus(project, status),
    updateProjectAccess: (project) => updateProjectAccess(project),
  });

  if (!started) {
    throw new Error(`ddev start failed for ${name}`);
  }

  console.log(`Started ${name}`);
}

/** The list of `ddev list`, with the project as stopped when it is not in it. */
function withProject(list: DdevProject[], name: string, dir: string): DdevProject[] {
  if (list.some((project) => project.name === name)) {
    return list;
  }

  return [...list, { name, status: "stopped", appRoot: dir, httpURLs: [], httpsURLs: [], type: "" }];
}

/**
 * Mark the project "starting", after the start of another process ends.
 * Throws when the project is being removed, or when the other start takes
 * longer than WAIT_LIMIT_MS.
 */
async function claimStart(name: string, io: ProjectStartIo): Promise<void> {
  const deadline = io.now() + WAIT_LIMIT_MS;
  let waiting = false;

  for (;;) {
    // A start or a removal whose process is gone must not block this one
    releaseStaleStatuses();

    if (claimProjectStart(name, io.now)) {
      return;
    }

    if (getProject(name)?.status === "destroying") {
      throw new Error(`${name} is being removed by \`ppreview agent destroy\``);
    }

    if (io.now() >= deadline) {
      throw new Error(`another process is still starting ${name} after ${WAIT_LIMIT_MS / 60000} minutes`);
    }

    if (!waiting) {
      console.log(`Another process is starting ${name}, waiting for it`);
      waiting = true;
    }

    await io.sleep(WAIT_STEP_MS);
  }
}
