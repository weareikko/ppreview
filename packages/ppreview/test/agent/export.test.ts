import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportAgentState, parseSince } from "../../src/agent/tasks/export.js";
import type { StatusDeps } from "../../src/agent/tasks/status.js";
import {
  closeDb,
  getDb,
  initDb,
  logAccess,
  scheduleDestroy,
  updateProjectAccess,
} from "../../src/agent/utils/db.js";

// The real renameSync, which a test can replace to make a rename fail
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const deps: StatusDeps = {
  listDdevProjects: () =>
    Promise.resolve([
      { name: "a", status: "running", appRoot: "/home/ddev/www/a", httpURLs: [], httpsURLs: [], type: "php" },
    ]),
  now: () => NOW,
  isProcessAlive: () => true,
};

describe("parseSince", () => {
  it.each([
    ["7d", 7 * DAY],
    ["1d12h", DAY + 12 * HOUR],
    ["90m", 90 * 60 * 1000],
    ["1h30m", HOUR + 30 * 60 * 1000],
    ["30s", 30 * 1000],
    ["30d", 30 * DAY],
  ])("reads %s", (value, ms) => {
    expect(parseSince(value)).toBe(ms);
  });

  it.each(["", "0d", "7", "7 d", "1h1d", "a week", "-1d", "31d", "30d1s", "721h"])("refuses %j", (value) => {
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
    vi.restoreAllMocks();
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

  it("keeps the mode of a directory that it does not create", async () => {
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);

    await exportAgentState(dir, DAY, deps);

    expect(statSync(dir).mode & 0o777).toBe(0o755);
  });

  it("replaces the files of an earlier export with new files for their owner only", async () => {
    mkdirSync(dir, { mode: 0o700 });
    const outside = join(dir, "..", "outside.txt");
    writeFileSync(outside, "keep");
    writeFileSync(join(dir, "projects.json"), "old");
    chmodSync(join(dir, "projects.json"), 0o644);
    symlinkSync(outside, join(dir, "access-logs.ndjson"));

    await exportAgentState(dir, DAY, deps);

    expect(statSync(join(dir, "projects.json")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(dir, "access-logs.ndjson")).isSymbolicLink()).toBe(false);
    expect(readFileSync(outside, "utf-8")).toBe("keep");
    expect(readdirSync(dir).sort()).toEqual(["access-logs.ndjson", "projects.json", "scheduled-destroys.json"]);
  });

  it("keeps the earlier export and removes its temporary files when a write fails", async () => {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "projects.json"), "old");
    getDb().exec("DROP TABLE access_logs");

    await expect(exportAgentState(dir, DAY, deps)).rejects.toThrow(/access_logs/);

    expect(readdirSync(dir)).toEqual(["projects.json"]);
    expect(readFileSync(join(dir, "projects.json"), "utf-8")).toBe("old");
  });

  it("puts back the earlier export when a rename fails after another one", async () => {
    mkdirSync(dir, { mode: 0o700 });
    const names = ["access-logs.ndjson", "projects.json", "scheduled-destroys.json"];
    for (const name of names) {
      writeFileSync(join(dir, name), `old ${name}`);
    }
    const rename = vi.mocked(fs.renameSync);
    const actual = rename.getMockImplementation()!;
    // The last file: the other two have their new content when it fails
    rename.mockImplementation((from, to) => {
      if (String(from).endsWith(".tmp") && String(to).endsWith("access-logs.ndjson")) {
        throw new Error("EIO: rename failed");
      }
      actual(from, to);
    });

    try {
      await expect(exportAgentState(dir, DAY, deps)).rejects.toThrow("EIO: rename failed");
    } finally {
      rename.mockImplementation(actual);
    }

    expect(readdirSync(dir).sort()).toEqual(names);
    for (const name of names) {
      expect(readFileSync(join(dir, name), "utf-8")).toBe(`old ${name}`);
    }
  });

  it("refuses a symbolic link as the directory", async () => {
    const target = join(dir, "..", "target");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, dir);

    await expect(exportAgentState(dir, DAY, deps)).rejects.toThrow(`${dir} is not a directory: a symbolic link is refused`);
    expect(readdirSync(target)).toEqual([]);
  });

  it("refuses a directory that the group can write to", async () => {
    mkdirSync(dir);
    chmodSync(dir, 0o770);

    await expect(exportAgentState(dir, DAY, deps)).rejects.toThrow(`${dir} is writable by its group or by others`);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses a directory of another user", async () => {
    mkdirSync(dir, { mode: 0o700 });
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);

    await expect(exportAgentState(dir, DAY, deps)).rejects.toThrow(`${dir} belongs to another user`);
  });

  it("reads the scheduled removals once for both files", async () => {
    scheduleDestroy("a", NOW + DAY, false);
    const racing: StatusDeps = {
      ...deps,
      // A removal scheduled while ddev list runs
      listDdevProjects: () => {
        scheduleDestroy("late", NOW + DAY, false);
        return deps.listDdevProjects();
      },
    };

    await exportAgentState(dir, DAY, racing);

    const projects = JSON.parse(readFileSync(join(dir, "projects.json"), "utf-8"));
    const scheduled = JSON.parse(readFileSync(join(dir, "scheduled-destroys.json"), "utf-8"));
    expect(projects.projects.map((p: { name: string }) => p.name)).toEqual(["a"]);
    expect(scheduled.scheduledDestroys.map((d: { name: string }) => d.name)).toEqual(["a"]);
  });

  it("writes nothing when DDEV does not answer", async () => {
    const failing: StatusDeps = { ...deps, listDdevProjects: () => Promise.reject(new Error("ddev list failed")) };

    await expect(exportAgentState(dir, DAY, failing)).rejects.toThrow("ddev list failed");
    expect(() => statSync(dir)).toThrow();
  });
});
