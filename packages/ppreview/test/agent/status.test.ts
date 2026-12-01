import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  formatStatusTable,
  hasDrift,
  readAgentStatus,
  type StatusDeps,
} from "../../src/agent/tasks/status.js";
import {
  closeDb,
  initDb,
  scheduleDestroy,
  setProjectStatus,
  updateProjectAccess,
} from "../../src/agent/utils/db.js";
import type { DdevProject } from "../../src/agent/types.js";

const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;

/** Fake DDEV that lists these projects with these statuses. */
function deps(statuses: Record<string, DdevProject["status"]>): StatusDeps {
  return {
    listDdevProjects: () =>
      Promise.resolve(
        Object.entries(statuses).map(([name, status]) => ({
          name,
          status,
          appRoot: `/home/ddev/www/${name}`,
          httpURLs: [],
          httpsURLs: [],
          type: "wordpress",
        })),
      ),
    now: () => NOW,
  };
}

describe("hasDrift", () => {
  it.each([
    ["running", "running", false],
    ["running", "unhealthy", false],
    ["running", "stopped", true],
    ["running", "paused", true],
    ["running", null, true],
    ["stopped", "stopped", false],
    ["stopped", "paused", false],
    ["stopped", "running", true],
    ["stopped", null, true],
    [null, "stopped", false],
    [null, "running", true],
    ["starting", "stopped", false],
    ["destroying", null, false],
  ] as const)("database %s and DDEV %s: %s", (db, ddev, drift) => {
    expect(hasDrift(db, ddev)).toBe(drift);
  });
});

describe("readAgentStatus", () => {
  beforeEach(() => {
    initDb(":memory:");
  });

  afterEach(() => {
    closeDb();
  });

  it("joins the database, DDEV and the scheduled removals by name", async () => {
    updateProjectAccess("b", () => NOW - HOUR);
    setProjectStatus("c", "stopped", () => NOW - 2 * HOUR);
    scheduleDestroy("c", NOW + 48 * HOUR, true);
    scheduleDestroy("gone", NOW + HOUR, false);

    const status = await readAgentStatus(deps({ a: "running", b: "running", c: "stopped" }));

    expect(status).toEqual({
      generatedAt: "2026-12-01T10:00:00.000Z",
      projects: [
        { name: "a", dbStatus: null, ddevStatus: "running", lastAccess: null, destroyAt: null, drift: true },
        {
          name: "b",
          dbStatus: "running",
          ddevStatus: "running",
          lastAccess: "2026-12-01T09:00:00.000Z",
          destroyAt: null,
          drift: false,
        },
        {
          name: "c",
          dbStatus: "stopped",
          ddevStatus: "stopped",
          lastAccess: "2026-12-01T08:00:00.000Z",
          destroyAt: "2026-12-03T10:00:00.000Z",
          drift: false,
        },
        { name: "gone", dbStatus: null, ddevStatus: null, lastAccess: null, destroyAt: "2026-12-01T11:00:00.000Z", drift: false },
      ],
    });
  });

  it("shows a project that runs in DDEV while the database says stopped", async () => {
    setProjectStatus("a", "stopped", () => NOW);

    const { projects } = await readAgentStatus(deps({ a: "running" }));

    expect(projects[0]).toMatchObject({ dbStatus: "stopped", ddevStatus: "running", drift: true });
  });

  it("fails when DDEV does not answer", async () => {
    const failing: StatusDeps = {
      listDdevProjects: () => Promise.reject(new Error("ddev list failed")),
      now: () => NOW,
    };

    await expect(readAgentStatus(failing)).rejects.toThrow("ddev list failed");
  });
});

describe("formatStatusTable", () => {
  it("prints one aligned row per project and a summary", () => {
    const table = formatStatusTable({
      generatedAt: "2026-12-01T10:00:00.000Z",
      projects: [
        {
          name: "preview-42--my-app",
          dbStatus: "stopped",
          ddevStatus: "running",
          lastAccess: "2026-12-01T09:00:00.000Z",
          destroyAt: null,
          drift: true,
        },
        { name: "b", dbStatus: null, ddevStatus: "stopped", lastAccess: null, destroyAt: null, drift: false },
      ],
    });

    expect(table.split("\n")).toEqual([
      "NAME                DB       DDEV     LAST ACCESS               REMOVAL  DRIFT",
      "preview-42--my-app  stopped  running  2026-12-01T09:00:00.000Z  -        yes",
      "b                   -        stopped  -                         -",
      "",
      "2 projects, 1 with drift",
    ]);
  });

  it("says when there is no project", () => {
    expect(formatStatusTable({ generatedAt: "", projects: [] })).toBe("No project");
  });
});
