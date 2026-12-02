import {
  deleteUnlistedProjects,
  getIdleProjects,
  releaseStaleStatuses,
  setProjectStatus,
} from "../utils/db.js";
import {
  stopProject,
  getProjectInfo,
  loadProjectList,
  nodeDdevRunner,
  type DdevRunner,
} from "../utils/ddev.js";
import { parseDuration } from "../utils/config.js";
import { loadProjectConfig, shouldNeverStop, getIdleTimeoutMs } from "../utils/project-config.js";
import { ddevRunningLimitDeps, enforceRunningLimit } from "./running-limit.js";
import type { AgentConfig } from "../types.js";

/**
 * Stop idle projects that haven't been accessed recently
 * A project's idle_timeout in .ddev/config.ppreview.yaml replaces the global
 * one, shorter or longer
 *
 * Only projects with the status "running" are idle: a project the agent is
 * starting or removing is never stopped here. A start or a removal whose
 * process was killed is set back to "running" first, so its project is not
 * left up for good. Before that, the records of projects that DDEV no longer
 * lists are deleted, so the sweep does not ask DDEV about them.
 *
 * Then brings the database in line with `ddev list`, and the server back
 * under max_running_projects: a deploy runs `ddev start` without asking the
 * agent, so only the sweep sees it. A project that a deploy started is
 * recorded as running and accessed now, so a later sweep stops it after its
 * idle timeout, also without max_running_projects.
 */
export async function stopIdleProjects(
  config: AgentConfig,
  run: DdevRunner = nodeDdevRunner,
): Promise<void> {
  const globalThresholdMs = parseDuration(config.idleTimeout);

  // Get all projects to check their individual configs
  const projects = loadProjectList(config.projectListPath);

  for (const name of deleteUnlistedProjects(new Set(projects.keys()))) {
    console.log(`Removed ${name} from the agent database: DDEV no longer lists it`);
  }

  for (const name of releaseStaleStatuses()) {
    console.log(`Set ${name} back to running: the process that started or removed it is gone`);
  }

  // Every running project: its own idle_timeout can be shorter than the
  // global one, so the global one cannot pick the candidates
  for (const project of getIdleProjects(0)) {
    const projectDir = projects.get(project.name);
    const projectConfig = projectDir ? loadProjectConfig(projectDir) : {};

    if (shouldNeverStop(projectConfig)) {
      continue;
    }

    // The project's idle_timeout replaces the global one, shorter or longer
    const thresholdMs = getIdleTimeoutMs(projectConfig) ?? globalThresholdMs;

    if (Date.now() - project.lastAccess < thresholdMs) {
      continue;
    }

    // Double-check project is actually running via DDEV
    const info = await getProjectInfo(project.name, run);
    if (info?.status !== "running") {
      // Already stopped, just update our record
      setProjectStatus(project.name, "stopped");
      continue;
    }

    console.log(`Stopping idle project: ${project.name}`);
    const success = await stopProject(project.name, run);

    if (success) {
      setProjectStatus(project.name, "stopped");
      console.log(`Stopped: ${project.name}`);
    } else {
      console.error(`Failed to stop: ${project.name}`);
    }
  }

  await enforceRunningLimit(
    {
      max: config.maxRunningProjects,
      neverStops: (name) => {
        const projectDir = projects.get(name);
        return projectDir ? shouldNeverStop(loadProjectConfig(projectDir)) : false;
      },
    },
    ddevRunningLimitDeps(run),
  );
}

/** An idle sweep that throws must not take the scheduler down with it. */
function reportSweepError(error: unknown): void {
  console.error("Idle sweep failed:", error);
}

/**
 * Start the idle check scheduler
 *
 * A sweep stops the projects one at a time, so it can take longer than
 * idle_check_interval. While a sweep runs, a tick skips its sweep: two sweeps
 * at the same time would stop the same projects. The first sweep, at start,
 * counts too.
 */
export function startIdleScheduler(
  config: AgentConfig,
  sweep: (config: AgentConfig) => Promise<void> = stopIdleProjects,
): NodeJS.Timeout {
  const intervalMs = parseDuration(config.idleCheckInterval);
  let sweeping = false;

  const tick = (): void => {
    if (sweeping) {
      console.log("Idle sweep skipped: the previous sweep still runs");
      return;
    }

    sweeping = true;
    void sweep(config)
      .catch(reportSweepError)
      .finally(() => {
        sweeping = false;
      });
  };

  console.log(
    `Idle scheduler started: checking every ${config.idleCheckInterval}, timeout ${config.idleTimeout}`,
  );

  // Run immediately on start, then on interval
  tick();
  return setInterval(tick, intervalMs);
}
