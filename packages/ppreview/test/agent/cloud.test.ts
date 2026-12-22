import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Report, SystemStats } from "@ppreview/protocol";
import { closeDb, getDb, getProject, initDb, markProjectStopped } from "../../src/agent/utils/db.js";
import {
  CommandQueue,
  buildReport,
  createExecutor,
  dryRunExecutor,
  effectiveMode,
  nodeRun,
  parseResponse,
  readAgentState,
  readSystemStats,
  runCloudReporter,
  runCommand,
  sendReport,
  startCloudReporter,
  tail,
  toSteps,
  type CloudDeps,
  type Executor,
  type KnownProject,
  type Run,
} from "../../src/agent/tasks/cloud.js";
import type { AgentConfig, CloudConfig } from "../../src/agent/types.js";

let dir: string;

const SYSTEM: SystemStats = { disk: { path: "/srv", total: 100, free: 40 }, memory: { total: 8, free: 2 }, loadavg: [0.1, 0.2, 0.3] };

const cloud = (extra: Partial<CloudConfig> = {}): CloudConfig => ({
  url: "https://cloud.example.com",
  token: "secret-token",
  server: "server-a",
  interval: 10,
  mode: "dry-run",
  ...extra,
});

const config = (extra: Partial<CloudConfig> = {}): AgentConfig & { cloud: CloudConfig } =>
  ({ tld: "preview.example.com", projectsDir: "/srv", cloud: cloud(extra) }) as AgentConfig & { cloud: CloudConfig };

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "ppreview-cloud-"));
  initDb(join(dir, "db.sqlite"));
  const db = getDb();
  db.prepare("INSERT INTO projects (name, last_access, status) VALUES (?, ?, ?)").run("my-app", 1000, "running");
  db.prepare("INSERT INTO projects (name, last_access, status) VALUES (?, ?, ?)").run("preview-42--my-app", 2000, "stopped");
  db.prepare("INSERT INTO scheduled_destroys (name, destroy_at, backup) VALUES (?, ?, 1)").run("preview-42--my-app", 5000);
});

afterEach(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("readAgentState", () => {
  it("reads projects and scheduled removals from the open database", () => {
    expect(readAgentState()).toEqual({
      projects: [
        { name: "my-app", status: "running", lastAccess: 1000 },
        { name: "preview-42--my-app", status: "stopped", lastAccess: 2000 },
      ],
      scheduledDestroys: [{ name: "preview-42--my-app", destroyAt: 5000, backup: true, removing: false }],
    });
  });

  it("reads disk and memory", () => {
    const stats = readSystemStats(dir);
    expect(stats.disk.total).toBeGreaterThan(0);
    expect(stats.memory.total).toBeGreaterThan(0);
  });
});

describe("toSteps", () => {
  const known: KnownProject[] = [
    { name: "my-app", status: "running", lastAccess: 1000 },
    { name: "preview-42--my-app", status: "stopped", lastAccess: 2000 },
  ];
  const argv = (result: ReturnType<typeof toSteps>) => (result.ok ? result.steps.map((s) => s.argv.join(" ")) : result.reason);

  it("starts through ppreview agent start-project, stops through ddev, restarts with both", () => {
    expect(argv(toSteps({ id: "1", action: "start", project: "my-app" }, known))).toEqual(["ppreview agent start-project my-app"]);
    expect(argv(toSteps({ id: "1", action: "stop", project: "my-app" }, known))).toEqual(["ddev stop my-app"]);
    expect(argv(toSteps({ id: "1", action: "restart", project: "my-app" }, known))).toEqual([
      "ddev stop my-app",
      "ppreview agent start-project my-app",
    ]);
  });

  it("passes the config of the service to start-project", () => {
    expect(argv(toSteps({ id: "1", action: "start", project: "my-app" }, known, "/srv/ppreview.toml"))).toEqual([
      "ppreview agent start-project my-app --config /srv/ppreview.toml",
    ]);
  });

  it("records a stop in the agent database, and limits each step in time", () => {
    const result = toSteps({ id: "1", action: "restart", project: "my-app" }, known);
    expect(result.ok && result.steps.map((s) => s.stops)).toEqual(["my-app", undefined]);
    expect(result.ok && result.steps.every((s) => s.timeoutMs > 0)).toBe(true);
  });

  it("restarts the router through ddev start on the most recently accessed running project", () => {
    expect(argv(toSteps({ id: "2", action: "restart-router" }, known))).toEqual(["ddev start my-app"]);
    const allStopped = known.map((p) => ({ ...p, status: "stopped" }));
    expect(argv(toSteps({ id: "2", action: "restart-router" }, allStopped))).toEqual(["ddev start preview-42--my-app"]);
    expect(toSteps({ id: "3", action: "restart-router" }, [])).toMatchObject({ ok: false });
  });

  it("refuses to stop or restart a project that the agent is starting or removing", () => {
    for (const status of ["starting", "destroying"]) {
      const busy = [{ name: "my-app", status, lastAccess: 1000 }];
      expect(toSteps({ id: "1", action: "stop", project: "my-app" }, busy)).toEqual({
        ok: false,
        reason: `my-app is ${status}: try again when it is done`,
      });
      expect(toSteps({ id: "1", action: "restart", project: "my-app" }, busy)).toMatchObject({ ok: false });
    }
    // A start waits for a start already running: start-project handles it
    expect(toSteps({ id: "1", action: "start", project: "my-app" }, [{ name: "my-app", status: "starting", lastAccess: 1 }])).toMatchObject({ ok: true });
  });

  it("refuses actions outside the allowlist", () => {
    expect(toSteps({ id: "1", action: "exec" as never, project: "my-app" }, known)).toMatchObject({ ok: false, reason: "action not allowed: exec" });
  });

  it("refuses unknown projects and bad names", () => {
    expect(toSteps({ id: "1", action: "stop", project: "other" }, known)).toMatchObject({ ok: false, reason: "unknown project: other" });
    expect(toSteps({ id: "1", action: "stop", project: "--all" }, known)).toMatchObject({ ok: false });
    expect(toSteps({ id: "1", action: "stop", project: "a;rm -rf /" }, known)).toMatchObject({ ok: false });
    expect(toSteps({ id: "1", action: "stop", project: 42 as never }, known)).toMatchObject({ ok: false });
    expect(toSteps({ id: "1", action: "stop" }, known)).toMatchObject({ ok: false });
  });
});

describe("effectiveMode", () => {
  it("never lets the control plane go past the cap of the agent", () => {
    expect(effectiveMode("dry-run", { mode: "execute" })).toBe("dry-run");
    expect(effectiveMode("execute", { mode: "execute" })).toBe("execute");
    expect(effectiveMode("execute", { mode: "read-only" })).toBe("read-only");
    // A control plane that sends no mode counts as a dry run
    expect(effectiveMode("execute", {})).toBe("dry-run");
  });
});

describe("runCommand", () => {
  const known: KnownProject[] = [{ name: "my-app", status: "running", lastAccess: 1000 }];
  const recorder = () => {
    const ran: string[] = [];
    const executor: Executor = async (steps) => {
      ran.push(steps.map((s) => s.argv.join(" ")).join(" && "));
      return { ok: true, output: "ok" };
    };
    return { ran, executor };
  };

  it("refuses every command in read-only mode, without running anything", async () => {
    const real = recorder();
    const dry = recorder();
    const result = await runCommand({ id: "a", action: "stop", project: "my-app" }, known, "read-only", { "dry-run": dry.executor, execute: real.executor });
    expect(result).toEqual({ id: "a", ok: false, output: "refused: the server is read-only" });
    expect([...real.ran, ...dry.ran]).toEqual([]);
  });

  it("uses the dry run or the real executor according to the mode", async () => {
    const real = recorder();
    const dry = recorder();
    const executors = { "dry-run": dry.executor, execute: real.executor };
    await runCommand({ id: "a", action: "stop", project: "my-app" }, known, "dry-run", executors);
    await runCommand({ id: "b", action: "start", project: "my-app" }, known, "execute", executors);
    expect(dry.ran).toEqual(["ddev stop my-app"]);
    expect(real.ran).toEqual(["ppreview agent start-project my-app"]);
  });

  it("refuses the execute mode without a real executor", async () => {
    const dry = recorder();
    const result = await runCommand({ id: "a", action: "stop", project: "my-app" }, known, "execute", { "dry-run": dry.executor });
    expect(result).toMatchObject({ ok: false, output: expect.stringContaining("no executor") });
    expect(dry.ran).toEqual([]);
  });

  it("reports refused and failed commands as results", async () => {
    const throwing: Executor = async () => {
      throw new Error("boom");
    };
    const executors = { "dry-run": dryRunExecutor, execute: throwing };
    expect(await runCommand({ id: "b", action: "stop", project: "nope" }, known, "execute", executors)).toEqual({
      id: "b",
      ok: false,
      output: "refused: unknown project: nope",
    });
    expect(await runCommand({ id: "c", action: "stop", project: "my-app" }, known, "execute", executors)).toEqual({ id: "c", ok: false, output: "boom" });
  });

  it("logs a dry run and reports it done", async () => {
    expect(await runCommand({ id: "d", action: "stop", project: "my-app" }, known, "dry-run", { "dry-run": dryRunExecutor })).toEqual({
      id: "d",
      ok: true,
      output: "dry-run: ddev stop my-app",
    });
  });
});

describe("createExecutor", () => {
  const known: KnownProject[] = [{ name: "my-app", status: "running", lastAccess: 1000 }];
  const steps = (result: ReturnType<typeof toSteps>) => (result.ok ? result.steps : []);

  it("runs the steps in order and records a stop in the agent database", async () => {
    const ran: string[] = [];
    const run: Run = async (argv) => {
      ran.push(argv.join(" "));
      return { code: 0, output: `\u001b[32m${argv[1]} ok\u001b[0m\n`, timedOut: false };
    };
    const result = await createExecutor(run)(steps(toSteps({ id: "1", action: "restart", project: "my-app" }, known)));
    expect(ran).toEqual(["ddev stop my-app", "ppreview agent start-project my-app"]);
    expect(result).toEqual({ ok: true, output: "$ ddev stop my-app\nstop ok\n$ ppreview agent start-project my-app\nagent ok" });
    expect(getProject("my-app")?.status).toBe("stopped");
  });

  it("stops at the first failing step and says why", async () => {
    const ran: string[] = [];
    const run: Run = async (argv) => {
      ran.push(argv.join(" "));
      return { code: 1, output: "Failed to stop my-app", timedOut: false };
    };
    const result = await createExecutor(run)(steps(toSteps({ id: "1", action: "restart", project: "my-app" }, known)));
    expect(ran).toEqual(["ddev stop my-app"]);
    expect(result).toEqual({ ok: false, output: "$ ddev stop my-app\nFailed to stop my-app\nddev exited with code 1" });
    // A failed stop records nothing
    expect(getProject("my-app")?.status).toBe("running");
  });

  it("fails a stop that DDEV did when the agent database keeps the old status", async () => {
    const run: Run = async () => ({ code: 0, output: "Project my-app has been stopped.", timedOut: false });
    const markStopped = () => {
      throw new Error("database is locked");
    };
    const result = await createExecutor(run, markStopped)(steps(toSteps({ id: "1", action: "restart", project: "my-app" }, known)));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("ddev stop my-app succeeded, but the agent database still has the old status of my-app: database is locked");
    // The start does not run after it
    expect(result.output).not.toContain("start-project");
  });

  it("reports a step that times out", async () => {
    const run: Run = async () => ({ code: null, output: "Starting my-app...", timedOut: true });
    const result = await createExecutor(run)(steps(toSteps({ id: "1", action: "start", project: "my-app" }, known)));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("ppreview timed out after 600 s");
  });

  it("runs a real program without a shell", async () => {
    const result = await nodeRun(["node", "-e", "console.log(process.argv[1])", "a;echo injected"], 10_000);
    expect(result).toEqual({ code: 0, output: "a;echo injected\n", timedOut: false });
    expect((await nodeRun(["node", "-e", "setTimeout(() => {}, 10000)"], 200)).timedOut).toBe(true);
  });

  it("keeps the end of a long output", () => {
    const long = `${"x".repeat(5000)}END`;
    expect(tail(long)).toHaveLength(4000);
    expect(tail(long).endsWith("END")).toBe(true);
  });
});

describe("markProjectStopped", () => {
  it("does not overwrite a busy status, and says so", () => {
    getDb().prepare("UPDATE projects SET status = 'starting' WHERE name = 'my-app'").run();
    expect(() => markProjectStopped("my-app")).toThrow("the agent changed its status to starting");
    expect(getProject("my-app")?.status).toBe("starting");
    expect(() => markProjectStopped("gone")).toThrow("the agent no longer knows it");
  });

  it("accepts a project that is stopped already", () => {
    expect(() => markProjectStopped("preview-42--my-app")).not.toThrow();
  });
});

describe("parseResponse", () => {
  it("drops commands without an id and keeps unknown actions, to refuse them", () => {
    expect(
      parseResponse({ commands: [{ id: "a", action: "exec" }, { action: "stop" }, null, "x"], interval: 30, mode: "execute" }),
    ).toEqual({ commands: [{ id: "a", action: "exec" }], interval: 30, mode: "execute" });
  });

  it("reads a body that is not an object as no commands", () => {
    const response = parseResponse("nope");
    expect(response.commands).toEqual([]);
    expect(response.interval).toBeNaN();
    expect(response).not.toHaveProperty("mode");
  });
});

describe("buildReport and sendReport", () => {
  const deps = { readState: readAgentState, readSystem: () => SYSTEM };

  it("reports the server, the version, the TLD, the mode cap and the state", () => {
    const report = buildReport(config({ mode: "execute" }), [{ id: "c1", ok: true, output: "done" }], deps);
    expect(report).toMatchObject({
      server: "server-a",
      tld: "preview.example.com",
      mode: "execute",
      system: SYSTEM,
      results: [{ id: "c1", ok: true, output: "done" }],
    });
    expect(report.agentVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(report.projects).toHaveLength(2);
    expect(report.scheduledDestroys).toHaveLength(1);
  });

  it("POSTs the report with the server token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = (async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ commands: [], interval: 20 }), { status: 200 });
    }) as typeof fetch;
    const response = await sendReport(cloud({ url: "https://cloud.example.com/base/" }), buildReport(config(), [], deps), fetchFn);
    expect(response).toEqual({ commands: [], interval: 20 });
    expect(calls[0]!.url).toBe("https://cloud.example.com/api/agent/report");
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer secret-token");
  });

  it("throws on a refused report", async () => {
    const fetchFn = (async () => new Response("Invalid server token", { status: 401 })) as unknown as typeof fetch;
    await expect(sendReport(cloud(), buildReport(config(), [], deps), fetchFn)).rejects.toThrow("report refused: 401 Invalid server token");
  });
});

describe("CommandQueue", () => {
  it("runs a waiting command in the stricter of its mode and the latest one", async () => {
    let release!: () => void;
    const first = new Promise<void>((resolve) => (release = resolve));
    const ran: string[] = [];
    const execute: Executor = async (steps) => {
      ran.push(steps[0]!.argv.join(" "));
      if (ran.length === 1) await first;
      return { ok: true, output: "ran" };
    };
    const queue = new CommandQueue({ readState: readAgentState, executors: { "dry-run": dryRunExecutor, execute } });
    queue.push([{ id: "c1", action: "stop", project: "my-app" }, { id: "c2", action: "start", project: "my-app" }], "execute");
    // The control plane switches to read-only while c1 runs
    await vi.waitFor(() => expect(ran).toHaveLength(1));
    queue.setMode("read-only");
    release();
    await queue.idle();
    expect(ran).toEqual(["ddev stop my-app"]);
    expect(queue.take()).toEqual([
      { id: "c1", ok: true, output: "ran" },
      { id: "c2", ok: false, output: "refused: the server is read-only" },
    ]);
  });

  it("runs a command sent twice once, and keeps the results of a report that failed", async () => {
    const queue = new CommandQueue({ readState: readAgentState, executors: { "dry-run": dryRunExecutor } });
    queue.push([{ id: "c1", action: "stop", project: "my-app" }], "dry-run");
    queue.push([{ id: "c1", action: "stop", project: "my-app" }], "dry-run");
    await queue.idle();
    const taken = queue.take();
    expect(taken).toEqual([{ id: "c1", ok: true, output: "dry-run: ddev stop my-app" }]);
    queue.giveBack(taken);
    expect(queue.take()).toEqual(taken);
    expect(queue.take()).toEqual([]);
  });

  it("turns a database error into a failed result", async () => {
    const readState = () => {
      throw new Error("database is locked");
    };
    const queue = new CommandQueue({ readState, executors: { "dry-run": dryRunExecutor } });
    queue.push([{ id: "c1", action: "stop", project: "my-app" }], "dry-run");
    await queue.idle();
    expect(queue.take()).toEqual([{ id: "c1", ok: false, output: "database is locked" }]);
  });
});

describe("runCloudReporter", () => {
  const deps = (fetchFn: typeof fetch, execute?: Executor): CloudDeps => ({
    fetch: fetchFn,
    readState: readAgentState,
    readSystem: () => SYSTEM,
    executors: { "dry-run": dryRunExecutor, ...(execute ? { execute } : {}) },
    minInterval: 0,
  });

  it("keeps reporting while a command runs, and reports its result at once", async () => {
    const bodies: Report[] = [];
    let release!: () => void;
    const running = new Promise<void>((resolve) => (release = resolve));
    const fetchFn = (async (_url: URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Report;
      bodies.push(body);
      const commands = bodies.length === 1 ? [{ id: "c1", action: "stop", project: "my-app" }] : [];
      // A short interval while the command runs, then a long one
      return new Response(JSON.stringify({ commands, interval: bodies.length < 3 ? 0.05 : 60, mode: "execute" }), { status: 200 });
    }) as typeof fetch;
    const execute: Executor = async () => {
      await running;
      return { ok: true, output: "stopped" };
    };
    const controller = new AbortController();
    const done = runCloudReporter(config({ mode: "execute" }), deps(fetchFn, execute), controller.signal);

    await vi.waitFor(() => expect(bodies.length).toBeGreaterThanOrEqual(3));
    // Reports went on without results while the command ran
    expect(bodies.slice(0, 3).every((b) => b.results.length === 0)).toBe(true);
    expect(bodies[0]!.mode).toBe("execute");

    // The interval is now 60 s: the result arrives before it, right after the command ends
    release();
    await vi.waitFor(() => expect(bodies.at(-1)!.results).toEqual([{ id: "c1", ok: true, output: "stopped" }]), { timeout: 2000 });
    controller.abort();
    await done;
  });

  it("sends the results again after a failed report", async () => {
    const bodies: Report[] = [];
    const fetchFn = (async (_url: URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Report;
      bodies.push(body);
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ commands: [{ id: "c1", action: "stop", project: "my-app" }], interval: 0.01 }), { status: 200 });
      }
      if (bodies.length === 2) {
        throw new Error("network down");
      }
      return new Response(JSON.stringify({ commands: [], interval: 0.01 }), { status: 200 });
    }) as typeof fetch;
    const controller = new AbortController();
    const done = runCloudReporter(config(), deps(fetchFn), controller.signal);

    await vi.waitFor(() => expect(bodies.length).toBeGreaterThanOrEqual(3));
    controller.abort();
    await done;
    expect(bodies[1]!.results).toEqual([{ id: "c1", ok: true, output: "dry-run: ddev stop my-app" }]);
    expect(bodies[2]!.results).toEqual(bodies[1]!.results);
    expect(console.error).toHaveBeenCalledWith("[cloud] network down");
  });

  it("keeps at least the minimum interval, whatever the control plane asks", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetchFn = (async () => {
        calls++;
        return new Response(JSON.stringify({ commands: [], interval: 0 }), { status: 200 });
      }) as unknown as typeof fetch;
      const controller = new AbortController();
      const done = runCloudReporter(config(), { ...deps(fetchFn), minInterval: 5 }, controller.signal);

      await vi.advanceTimersByTimeAsync(4_900);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(calls).toBe(2);
      controller.abort();
      await done;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("startCloudReporter", () => {
  it("does nothing without a [cloud] section", () => {
    expect(startCloudReporter({ tld: "preview.example.com" } as AgentConfig)).toBeUndefined();
  });

  it("starts reporting, without logging the token, and stops", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ commands: [], interval: 60 }), { status: 200 }));
    const stop = startCloudReporter(config(), undefined, {
      fetch: fetchFn as unknown as typeof fetch,
      readState: readAgentState,
      readSystem: () => SYSTEM,
      executors: { "dry-run": dryRunExecutor },
      minInterval: 0,
    });

    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    stop?.();
    const logged = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logged).toContain("Cloud report started: reporting to https://cloud.example.com as server-a, mode cap dry-run");
    expect(logged).not.toContain("secret-token");
  });
});
