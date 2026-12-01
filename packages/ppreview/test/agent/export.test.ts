import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportAgentState, parseSince } from "../../src/agent/tasks/export.js";
import type { StatusDeps } from "../../src/agent/tasks/status.js";
import {
  closeDb,
  initDb,
  logAccess,
  scheduleDestroy,
  updateProjectAccess,
} from "../../src/agent/utils/db.js";

const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const deps: StatusDeps = {
  listDdevProjects: () =>
    Promise.resolve([
      { name: "a", status: "running", appRoot: "/home/ddev/www/a", httpURLs: [], httpsURLs: [], type: "php" },
    ]),
  now: () => NOW,
};

describe("parseSince", () => {
  it.each([
    ["7d", 7 * DAY],
    ["1d12h", DAY + 12 * HOUR],
    ["90m", 90 * 60 * 1000],
    ["1h30m", HOUR + 30 * 60 * 1000],
    ["30s", 30 * 1000],
  ])("reads %s", (value, ms) => {
    expect(parseSince(value)).toBe(ms);
  });

  it.each(["", "0d", "7", "7 d", "1h1d", "a week", "-1d"])("refuses %j", (value) => {
    expect(parseSince(value)).toBeUndefined();
  });
});

describe("exportAgentState", () => {
  let dir: string;

  beforeEach(() => {
    initDb(":memory:");
    dir = join(mkdtempSync(join(tmpdir(), "ppreview-export-")), "export");
  });

  afterEach(() => {
    closeDb();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  it("writes the projects, the scheduled removals and the recent access logs", async () => {
    updateProjectAccess("a", () => NOW - HOUR);
    scheduleDestroy("a", NOW + 2 * DAY, true, 600_000);
    scheduleDestroy("b", NOW + DAY, false);
    logAccess({ project: "a", timestamp: NOW - 8 * DAY, ip: "203.0.113.1", userAgent: "old", path: "/" });
    logAccess({ project: "a", timestamp: NOW - HOUR, ip: "203.0.113.2", userAgent: "curl/8", path: "/b" });
    logAccess({ project: "b", timestamp: NOW - 2 * HOUR, ip: "203.0.113.3", userAgent: "curl/8", path: "/a" });

    const result = await exportAgentState(dir, 7 * DAY, deps);

    expect(result).toEqual({
      projects: 2,
      scheduledDestroys: 2,
      accessLogs: 2,
      since: "2026-11-24T10:00:00.000Z",
    });

    const projects = JSON.parse(readFileSync(join(dir, "projects.json"), "utf-8"));
    expect(projects.generatedAt).toBe("2026-12-01T10:00:00.000Z");
    expect(projects.projects.map((p: { name: string }) => p.name)).toEqual(["a", "b"]);

    expect(JSON.parse(readFileSync(join(dir, "scheduled-destroys.json"), "utf-8"))).toEqual({
      generatedAt: "2026-12-01T10:00:00.000Z",
      scheduledDestroys: [
        { name: "b", destroyAt: "2026-12-02T10:00:00.000Z", backup: false, timeoutMs: null, removing: false },
        { name: "a", destroyAt: "2026-12-03T10:00:00.000Z", backup: true, timeoutMs: 600_000, removing: false },
      ],
    });

    const lines = readFileSync(join(dir, "access-logs.ndjson"), "utf-8").split("\n");
    expect(lines.pop()).toBe("");
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { project: "b", timestamp: "2026-12-01T08:00:00.000Z", ip: "203.0.113.3", userAgent: "curl/8", path: "/a" },
      { project: "a", timestamp: "2026-12-01T09:00:00.000Z", ip: "203.0.113.2", userAgent: "curl/8", path: "/b" },
    ]);
  });

  it("writes an empty access log file when there is no log", async () => {
    const result = await exportAgentState(dir, DAY, deps);

    expect(result.accessLogs).toBe(0);
    expect(readFileSync(join(dir, "access-logs.ndjson"), "utf-8")).toBe("");
  });

  it("keeps the files and a new directory for their owner only", async () => {
    await exportAgentState(dir, DAY, deps);

    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const file of ["projects.json", "scheduled-destroys.json", "access-logs.ndjson"]) {
      expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    }
  });

  it("writes nothing when DDEV does not answer", async () => {
    const failing: StatusDeps = { ...deps, listDdevProjects: () => Promise.reject(new Error("ddev list failed")) };

    await expect(exportAgentState(dir, DAY, failing)).rejects.toThrow("ddev list failed");
    expect(() => statSync(dir)).toThrow();
  });
});
