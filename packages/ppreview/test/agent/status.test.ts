import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  formatStatusTable,
  hasDrift,
  openExistingDb,
  readAgentStatus,
  type StatusDeps,
} from "../../src/agent/tasks/status.js";
import {
  closeDb,
  getDb,
  initDb,
  scheduleDestroy,
  setProjectStatus,
  updateProjectAccess,
} from "../../src/agent/utils/db.js";
import type { DdevProject } from "../../src/agent/types.js";

const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;

/** Fake DDEV that lists these projects with these statuses. Every process lives. */
function deps(
  statuses: Record<string, DdevProject["status"]>,
  isProcessAlive: (pid: number) => boolean = () => true,
): StatusDeps {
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
    isProcessAlive,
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

  it.each([
    ["starting", "running"],
    ["destroying", null],
  ] as const)("database %s and DDEV %s: drift when the status is stale", (db, ddev) => {
    expect(hasDrift(db, ddev, true)).toBe(true);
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
        { name: "a", dbStatus: null, ddevStatus: "running", lastAccess: null, destroyAt: null, drift: true, stale: false },
        {
          name: "b",
          dbStatus: "running",
          ddevStatus: "running",
          lastAccess: "2026-12-01T09:00:00.000Z",
          destroyAt: null,
          drift: false,
          stale: false,
        },
        {
          name: "c",
          dbStatus: "stopped",
          ddevStatus: "stopped",
          lastAccess: "2026-12-01T08:00:00.000Z",
          destroyAt: "2026-12-03T10:00:00.000Z",
          drift: false,
          stale: false,
        },
        { name: "gone", dbStatus: null, ddevStatus: null, lastAccess: null, destroyAt: "2026-12-01T11:00:00.000Z", drift: false, stale: false },
      ],
    });
  });

  it("shows a project that runs in DDEV while the database says stopped", async () => {
    setProjectStatus("a", "stopped", () => NOW);

    const { projects } = await readAgentStatus(deps({ a: "running" }));

    expect(projects[0]).toMatchObject({ dbStatus: "stopped", ddevStatus: "running", drift: true });
  });

  it("shows a busy status whose process is gone as stale, without a change", async () => {
    setProjectStatus("dead", "starting", () => NOW);
    setProjectStatus("live", "destroying", () => NOW);
    getDb().exec("INSERT INTO projects (name, last_access, status) VALUES ('old', 0, 'starting')");
    const alive = (pid: number) => pid !== process.pid;

    const status = await readAgentStatus(deps({ dead: "stopped", live: "running", old: "stopped" }, alive));
    // The live one: another process id
    getDb().exec(`UPDATE projects SET status_pid = ${process.pid + 1} WHERE name = 'live'`);
    const again = await readAgentStatus(deps({ dead: "stopped", live: "running", old: "stopped" }, alive));

    expect(status.projects.map((p) => [p.name, p.dbStatus, p.stale, p.drift])).toEqual([
      ["dead", "starting", true, true],
      ["live", "destroying", true, true],
      ["old", "starting", true, true],
    ]);
    expect(again.projects.map((p) => [p.name, p.stale, p.drift])).toEqual([
      ["dead", true, true],
      ["live", false, false],
      ["old", true, true],
    ]);
    // releaseStaleStatuses would set them to "running"
    expect(getDb().prepare("SELECT status FROM projects WHERE name = 'dead'").get()).toEqual({ status: "starting" });
  });

  it("fails when DDEV does not answer", async () => {
    const failing: StatusDeps = {
      listDdevProjects: () => Promise.reject(new Error("ddev list failed")),
      now: () => NOW,
      isProcessAlive: () => true,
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
          stale: false,
        },
        { name: "b", dbStatus: null, ddevStatus: "stopped", lastAccess: null, destroyAt: null, drift: false, stale: false },
        { name: "c", dbStatus: "starting", ddevStatus: "stopped", lastAccess: null, destroyAt: null, drift: true, stale: true },
      ],
    });

    expect(table.split("\n")).toEqual([
      "NAME                DB        DDEV     LAST ACCESS               REMOVAL  DRIFT",
      "preview-42--my-app  stopped   running  2026-12-01T09:00:00.000Z  -        yes",
      "b                   -         stopped  -                         -",
      "c                   starting  stopped  -                         -        stale",
      "",
      "3 projects, 2 with drift",
    ]);
  });

  it("says when there is no project", () => {
    expect(formatStatusTable({ generatedAt: "", projects: [] })).toBe("No project");
  });
});

describe("openExistingDb", () => {
  let root: string;
  let dbPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ppreview-status-"));
    dbPath = join(root, "db.sqlite");
  });

  afterEach(() => {
    closeDb();
    rmSync(root, { recursive: true, force: true });
  });

  it("reads a WAL database read-only while the service writes to it", async () => {
    initDb(dbPath);
    closeDb();
    // The service: its own connection, in WAL mode, open the whole time
    const service = new DatabaseSync(dbPath);
    service.exec("PRAGMA journal_mode=WAL");
    service.exec("INSERT INTO projects (name, last_access, status) VALUES ('a', 0, 'running')");

    try {
      openExistingDb(dbPath);
      const before = await readAgentStatus(deps({}));
      service.exec("INSERT INTO projects (name, last_access, status) VALUES ('b', 0, 'stopped')");
      const after = await readAgentStatus(deps({}));

      expect(before.projects.map((p) => p.name)).toEqual(["a"]);
      expect(after.projects.map((p) => p.name)).toEqual(["a", "b"]);
      expect(() => getDb().exec("DELETE FROM projects")).toThrow(/readonly/);
    } finally {
      service.close();
    }
  });

  it("reads a database made before status_pid and the scheduled removals", async () => {
    // The schema before 0.1.50, which the read-only connection cannot change
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE projects (name TEXT PRIMARY KEY, last_access INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'stopped');
      INSERT INTO projects (name, last_access, status) VALUES ('a', 0, 'starting'), ('b', 0, 'running');
    `);
    old.close();

    openExistingDb(dbPath);
    const status = await readAgentStatus(deps({ a: "running", b: "running" }));

    expect(status.projects).toMatchObject([
      { name: "a", dbStatus: "starting", destroyAt: null, stale: true, drift: true },
      { name: "b", dbStatus: "running", destroyAt: null, stale: false, drift: false },
    ]);
  });

  it("refuses a missing database instead of creating it", () => {
    expect(() => openExistingDb(dbPath)).toThrow(`${dbPath} does not exist`);
  });
});
