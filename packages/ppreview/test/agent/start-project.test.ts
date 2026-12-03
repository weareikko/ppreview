import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  startProjectForDeploy,
  startWithinLimit,
  type ProjectStartIo,
  type StartDeps,
} from "../../src/agent/tasks/start-project.js";
import {
  initDb,
  closeDb,
  getDb,
  getProject,
  setProjectStatus,
  updateProjectAccess,
} from "../../src/agent/utils/db.js";
import type { DdevRunner } from "../../src/agent/utils/ddev.js";
import type { AgentConfig } from "../../src/agent/types.js";

// The task reports progress; keep it out of the test output
console.log = () => {};
console.error = () => {};

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe("startWithinLimit", () => {
  /** Deps that record each step, in order. */
  function recordingDeps(start: () => Promise<boolean>, steps: string[]): StartDeps {
    return {
      makeRoom: () => {
        steps.push("make room");
        return Promise.reject(new Error("ddev list failed"));
      },
      startProject: (name) => {
        steps.push(`start ${name}`);
        return start();
      },
      setProjectStatus: (name, status) => void steps.push(`${name} ${status}`),
      updateProjectAccess: (name) => void steps.push(`${name} accessed`),
    };
  }

  it("starts even when it cannot make room, and records the access", async () => {
    const steps: string[] = [];

    await expect(startWithinLimit("app", recordingDeps(() => Promise.resolve(true), steps))).resolves.toBe(true);

    expect(steps).toEqual(["make room", "start app", "app accessed", "app running"]);
  });

  it("sets a project whose start fails or throws to stopped", async () => {
    const failed: string[] = [];
    const thrown: string[] = [];

    await expect(startWithinLimit("app", recordingDeps(() => Promise.resolve(false), failed))).resolves.toBe(false);
    await expect(
      startWithinLimit("app", recordingDeps(() => Promise.reject(new Error("no ddev")), thrown)),
    ).resolves.toBe(false);

    expect(failed.at(-1)).toBe("app stopped");
    expect(thrown.at(-1)).toBe("app stopped");
  });
});

describe("startProjectForDeploy", () => {
  let root: string;
  let config: AgentConfig;
  /** The projects that DDEV knows */
  let listed: string[];

  /** Create the project directories and DDEV's project list. */
  function createProjects(...names: string[]): void {
    let list = "";
    listed = names;

    for (const name of names) {
      const dir = join(config.projectsDir, name);
      mkdirSync(join(dir, ".ddev"), { recursive: true });
      list += `${name}:\n    approot: ${dir}\n`;
    }

    writeFileSync(config.projectListPath, list);
  }

  /**
   * A fake outside world: `ddev list` and `ddev describe` show the projects
   * in `up` running and the other listed ones stopped, `start` brings a
   * project up, and each call is recorded.
   */
  function fakeIo(
    up: string[],
    options: { startSucceeds?: boolean; onSleep?: () => void; routerStatus?: string } = {},
  ): ProjectStartIo & { calls: string[] } {
    const running = new Set(up);
    const calls: string[] = [];
    let routerStatus = options.routerStatus ?? "healthy";
    const raw = (name: string) => ({
      name,
      status: running.has(name) ? "running" : "stopped",
      approot: join(config.projectsDir, name),
      router_status: routerStatus,
    });
    const run: DdevRunner = (args) => {
      calls.push(args.join(" "));

      if (args[0] === "stop") running.delete(args[1]!);

      const stdout =
        args[0] === "list"
          ? JSON.stringify({ raw: listed.map(raw) })
          : // DDEV does not know a project before its first start
            args[0] === "describe" && listed.includes(args[1]!)
            ? JSON.stringify({ raw: raw(args[1]!) })
            : "";
      return Promise.resolve({ ok: stdout !== "" || args[0] === "stop", stdout });
    };
    let clock = Date.now();

    return {
      calls,
      run,
      start: (dir) => {
        const name = dir.split("/").at(-1)!;
        calls.push(`start in ${name}`);

        if (options.startSucceeds === false) return Promise.resolve(false);

        running.add(name);
        // ddev start creates the router again
        routerStatus = "healthy";
        return Promise.resolve(true);
      },
      sleep: (ms) => {
        calls.push("sleep");
        clock += ms;
        options.onSleep?.();
        return Promise.resolve();
      },
      now: () => clock,
    };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ppreview-start-project-"));
    listed = [];
    mkdirSync(join(root, "www"));

    config = {
      tld: "previews.example.com",
      port: 9876,
      dbPath: ":memory:",
      projectListPath: join(root, "project_list.yaml"),
      projectsDir: join(root, "www"),
      idleTimeout: "30m",
      idleCheckInterval: "5m",
      maxRunningProjects: 0,
      auth: {
        defaultPolicy: "basic",
        allowedIps: [],
        tokens: [],
        basicAuth: [],
        rules: [],
        trustedProxyHops: 1,
      },
      tls: { dnsEnv: {} },
      backup: { dir: join(root, "backups"), retainDays: 14 },
    };

    initDb(config.dbPath);
  });

  afterEach(() => {
    closeDb();
    rmSync(root, { recursive: true, force: true });
  });

  it("starts a stopped project and records it as running and accessed now", async () => {
    createProjects("app");
    setProjectStatus("app", "stopped", () => Date.now() - 48 * HOUR);
    const io = fakeIo([]);

    await startProjectForDeploy("app", config, io);

    expect(io.calls).toEqual(["describe app -j", "start in app"]);
    expect(getProject("app")?.status).toBe("running");
    expect(getProject("app")!.lastAccess).toBeGreaterThan(Date.now() - MINUTE);
  });

  it("starts a new project that DDEV does not list yet, in <projects_dir>/<name>", async () => {
    mkdirSync(join(config.projectsDir, "unlisted"));
    const io = fakeIo([]);

    await startProjectForDeploy("unlisted", config, io);

    expect(io.calls).toEqual(["describe unlisted -j", "start in unlisted"]);
    expect(getProject("unlisted")?.status).toBe("running");
  });

  it("does not start a running project again, but records the access", async () => {
    createProjects("app");
    updateProjectAccess("app", () => Date.now() - 2 * HOUR);
    const io = fakeIo(["app"]);

    await startProjectForDeploy("app", config, io);

    expect(io.calls).toEqual(["describe app -j"]);
    expect(getProject("app")?.status).toBe("running");
    expect(getProject("app")!.lastAccess).toBeGreaterThan(Date.now() - MINUTE);
  });

  it("starts a running project again when ddev-router does not exist", async () => {
    // The project containers stay up when the router is removed. Without
    // the router no request reaches the project, and only ddev start
    // creates the router again
    createProjects("app");
    const io = fakeIo(["app"], { routerStatus: "stopped" });

    await startProjectForDeploy("app", config, io);

    expect(io.calls).toEqual(["describe app -j", "start in app"]);
    expect(getProject("app")?.status).toBe("running");
  });

  it("starts a running project again when ddev-router is unhealthy", async () => {
    createProjects("app");
    const io = fakeIo(["app"], { routerStatus: "unhealthy" });

    await startProjectForDeploy("app", config, io);

    expect(io.calls).toEqual(["describe app -j", "start in app"]);
  });

  it("stops the least recently used project first over max_running_projects", async () => {
    createProjects("app", "old", "recent");
    updateProjectAccess("old", () => Date.now() - 2 * HOUR);
    updateProjectAccess("recent", () => Date.now() - MINUTE);
    config.maxRunningProjects = 2;
    const io = fakeIo(["old", "recent"]);

    await startProjectForDeploy("app", config, io);

    expect(io.calls).toEqual(["describe app -j", "list -j", "stop old", "start in app"]);
    expect(getProject("old")?.status).toBe("stopped");
    expect(getProject("app")?.status).toBe("running");
  });

  it("makes room also for a project that DDEV does not list yet", async () => {
    createProjects("old", "recent");
    mkdirSync(join(config.projectsDir, "new"));
    updateProjectAccess("old", () => Date.now() - 2 * HOUR);
    updateProjectAccess("recent", () => Date.now() - MINUTE);
    config.maxRunningProjects = 2;
    const io = fakeIo(["old", "recent"]);

    await startProjectForDeploy("new", config, io);

    expect(io.calls).toEqual(["describe new -j", "list -j", "stop old", "start in new"]);
  });

  it("asks nothing of ddev list without max_running_projects", async () => {
    createProjects("app", "other");
    const io = fakeIo(["other"]);

    await startProjectForDeploy("app", config, io);

    expect(io.calls).not.toContain("list -j");
  });

  it("is never stopped by the limit while it starts", async () => {
    // Its own start makes room: the project counts as running, not as a
    // candidate
    createProjects("app", "a");
    setProjectStatus("app", "stopped", () => Date.now() - 48 * HOUR);
    updateProjectAccess("a", () => Date.now() - MINUTE);
    config.maxRunningProjects = 1;
    const io = fakeIo(["a"]);

    await startProjectForDeploy("app", config, io);

    expect(io.calls).toContain("stop a");
    expect(io.calls).not.toContain("stop app");
  });

  it("sets the project to stopped and throws when ddev start fails", async () => {
    createProjects("app");
    const io = fakeIo([], { startSucceeds: false });

    await expect(startProjectForDeploy("app", config, io)).rejects.toThrow("ddev start failed for app");

    expect(getProject("app")?.status).toBe("stopped");
  });

  it("refuses a project that ppreview agent destroy is removing", async () => {
    createProjects("app");
    setProjectStatus("app", "destroying");
    const io = fakeIo([]);

    await expect(startProjectForDeploy("app", config, io)).rejects.toThrow("app is being removed");

    expect(io.calls).toEqual([]);
    expect(getProject("app")?.status).toBe("destroying");
  });

  it("waits for a start by another process, then starts", async () => {
    createProjects("app");
    setProjectStatus("app", "starting");
    // The other process ends its start during the first wait
    const io = fakeIo([], { onSleep: () => setProjectStatus("app", "stopped") });

    await startProjectForDeploy("app", config, io);

    expect(io.calls).toEqual(["sleep", "describe app -j", "start in app"]);
    expect(getProject("app")?.status).toBe("running");
  });

  it("takes over a start whose process is gone, without waiting", async () => {
    createProjects("app");
    setProjectStatus("app", "starting");
    // No process has this id: kill(2) refuses ids over pid_max
    getDb().prepare("UPDATE projects SET status_pid = ? WHERE name = ?").run(2 ** 30, "app");
    const io = fakeIo([]);

    await startProjectForDeploy("app", config, io);

    expect(io.calls).not.toContain("sleep");
    expect(getProject("app")?.status).toBe("running");
  });

  it("gives up when another start lasts longer than 10 minutes", async () => {
    createProjects("app");
    setProjectStatus("app", "starting");
    const io = fakeIo([]);

    await expect(startProjectForDeploy("app", config, io)).rejects.toThrow("still starting app after 10 minutes");

    expect(io.calls).not.toContain("start in app");
    expect(getProject("app")?.status).toBe("starting");
  });

  it("refuses a project without a directory", async () => {
    await expect(startProjectForDeploy("missing", config, fakeIo([]))).rejects.toThrow(
      /does not exist. Set projects_dir/,
    );

    expect(getProject("missing")).toBeUndefined();
  });

  it("refuses an unsafe name", async () => {
    await expect(startProjectForDeploy("..", config, fakeIo([]))).rejects.toThrow("Invalid project name");
  });
});
