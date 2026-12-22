import { execFile } from "node:child_process";
import { statfsSync } from "node:fs";
import { freemem, loadavg, totalmem } from "node:os";
import {
  DEFAULT_MODE,
  isCommandAction,
  OUTPUT_LIMIT,
  REPORT_PATH,
  strictestMode,
  type Command,
  type CommandResult,
  type Report,
  type ReportedDestroy,
  type ReportedProject,
  type ReportResponse,
  type ServerMode,
  type SystemStats,
} from "@ppreview/protocol";
import { getProjects, getScheduledDestroys, markProjectStopped } from "../utils/db.js";
import { MIN_CLOUD_INTERVAL } from "../utils/config.js";
import type { AgentConfig, CloudConfig } from "../types.js";

declare const __VERSION__: string;

// The mode of the config is written out in types.ts: keep it the same as the protocol
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameMode: Same<CloudConfig["mode"], ServerMode> = true;
void sameMode;

/** A DDEV project name, as DDEV accepts it. */
const PROJECT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/;

const MINUTE = 60_000;

/** Time limit of a report request. */
const REPORT_TIMEOUT_MS = 15_000;

/** Most seconds between two reports, whatever the control plane asks. */
const MAX_INTERVAL = 3600;

/** The program and arguments of a step, e.g. ["ddev", "stop", "my-app"]. */
export type Argv = [string, ...string[]];

/** One program to run, with its time limit. */
export interface Step {
  argv: Argv;
  timeoutMs: number;
  /**
   * The project to record as stopped after the step succeeds. A start goes
   * through `ppreview agent start-project`, which records its own status.
   */
  stops?: string;
}

/** A project the agent knows, from its database. */
export interface KnownProject {
  name: string;
  status: string;
  lastAccess: number;
}

/** The state of the agent that a report carries. */
export interface AgentState {
  projects: ReportedProject[];
  scheduledDestroys: ReportedDestroy[];
}

/** Statuses of a project that another process is changing. */
const BUSY = new Set(["starting", "destroying"]);

/** Read the projects and scheduled removals from the open agent database. */
export function readAgentState(): AgentState {
  return {
    projects: getProjects().map(({ name, status, lastAccess }) => ({ name, status, lastAccess: Number(lastAccess) })),
    scheduledDestroys: getScheduledDestroys().map(({ name, destroyAt, backup, removing }) => ({
      name,
      destroyAt,
      backup,
      removing,
    })),
  };
}

/** Disk usage of `diskPath` (the projects directory), memory and load. */
export function readSystemStats(diskPath: string): SystemStats {
  const fs = statfsSync(diskPath);

  return {
    disk: { path: diskPath, total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize },
    memory: { total: totalmem(), free: freemem() },
    loadavg: loadavg(),
  };
}

/**
 * Turn a command of the control plane into the steps to run, or explain why
 * it is refused. The allowlist lives here, in the agent: the control plane
 * can only pick an action, and a project that the agent knows.
 *
 * A start goes through `ppreview agent start-project`, like `ppreview
 * deploy`: it respects max_running_projects, waits for a start already
 * running (the waiting page) and records the status. A restart is a stop,
 * then that start.
 */
export function toSteps(
  command: Command,
  known: readonly KnownProject[],
  configPath?: string,
): { ok: true; steps: Step[] } | { ok: false; reason: string } {
  if (!isCommandAction(command.action)) {
    return { ok: false, reason: `action not allowed: ${String(command.action)}` };
  }

  // `ddev start <project>` makes DDEV rebuild the router from its own config,
  // with the ppreview override; `docker restart ddev-router` would keep a
  // stale container. It uses the most recently accessed running project, so
  // that it starts no stopped project. When none runs, the router still
  // matters (the waiting page goes through it): the most recently accessed
  // project starts, and the idle sweep stops it later.
  if (command.action === "restart-router") {
    const byAccess = [...known].sort((a, b) => b.lastAccess - a.lastAccess);
    const project = byAccess.find((p) => p.status === "running") ?? byAccess[0];

    return project
      ? { ok: true, steps: [{ argv: ["ddev", "start", project.name], timeoutMs: 5 * MINUTE }] }
      : { ok: false, reason: "no project to start the router with" };
  }

  const project = typeof command.project === "string" ? command.project : "";

  if (!PROJECT_NAME.test(project)) {
    return { ok: false, reason: `invalid project name: ${JSON.stringify(command.project ?? null)}` };
  }

  const record = known.find((p) => p.name === project);

  if (!record) {
    return { ok: false, reason: `unknown project: ${project}` };
  }

  // Another process is starting or removing it: a `ddev stop` would break
  // that start, or the backup of the removal. A start waits for it on its own.
  if ((command.action === "stop" || command.action === "restart") && BUSY.has(record.status)) {
    return { ok: false, reason: `${project} is ${record.status}: try again when it is done` };
  }

  const start: Step = {
    argv: ["ppreview", "agent", "start-project", project, ...(configPath ? ["--config", configPath] : [])],
    timeoutMs: 10 * MINUTE,
  };
  const stop: Step = { argv: ["ddev", "stop", project], timeoutMs: 3 * MINUTE, stops: project };

  switch (command.action) {
    case "start":
      return { ok: true, steps: [start] };
    case "stop":
      return { ok: true, steps: [stop] };
    case "restart":
      return { ok: true, steps: [stop, start] };
  }
}

/** Runs the steps of an allowed command, one after the other. */
export type Executor = (steps: Step[]) => Promise<{ ok: boolean; output: string }>;

const line = (steps: Step[]): string => steps.map((step) => step.argv.join(" ")).join(" && ");

/** Logs the steps it would run and reports success. */
export const dryRunExecutor: Executor = async (steps) => {
  console.log(`[cloud] [dry-run] ${line(steps)}`);
  return { ok: true, output: `dry-run: ${line(steps)}` };
};

/** The end of an output, without terminal colors, at most `limit` characters. */
export function tail(output: string, limit = OUTPUT_LIMIT): string {
  // eslint-disable-next-line no-control-regex
  const clean = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r(?!\n)/g, "\n").trim();
  return clean.length > limit ? `…${clean.slice(-(limit - 1))}` : clean;
}

/** Runs a program without a shell: its exit code and output. */
export type Run = (
  argv: Argv,
  timeoutMs: number,
) => Promise<{ code: number | null; output: string; timedOut: boolean }>;

/**
 * The real runner. `ppreview` is this very binary, run with this Node.js, so
 * a start uses the agent version that runs the service.
 */
export const nodeRun: Run = (argv, timeoutMs) =>
  new Promise((resolve) => {
    const [program, ...args] =
      argv[0] === "ppreview" && process.argv[1] ? [process.execPath, process.argv[1], ...argv.slice(1)] : argv;

    execFile(
      program!,
      args,
      {
        timeout: timeoutMs,
        killSignal: "SIGTERM",
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, DDEV_NONINTERACTIVE: "true" },
      },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
        const timedOut = !!failure?.killed;
        const code = failure ? (typeof failure.code === "number" ? failure.code : null) : 0;
        const output = `${stdout}${stderr}${failure && code === null && !timedOut ? failure.message : ""}`;
        resolve({ code, output, timedOut });
      },
    );
  });

/**
 * Runs the steps for real, as the user of the service. Stops at the first
 * step that fails or times out. The output is the end of what the steps
 * printed.
 */
export function createExecutor(
  run: Run = nodeRun,
  markStopped: (project: string) => void = markProjectStopped,
): Executor {
  return async (steps) => {
    const outputs: string[] = [];

    for (const step of steps) {
      console.log(`[cloud] [execute] ${step.argv.join(" ")}`);
      const result = await run(step.argv, step.timeoutMs);
      outputs.push(`$ ${step.argv.join(" ")}\n${result.output.trim()}`);

      if (result.timedOut || result.code !== 0) {
        const why = result.timedOut
          ? `timed out after ${step.timeoutMs / 1000} s`
          : `exited with code ${result.code ?? "unknown"}`;
        outputs.push(`${step.argv[0]} ${why}`);
        return { ok: false, output: tail(outputs.join("\n")) };
      }

      if (step.stops) {
        try {
          markStopped(step.stops);
        } catch (error) {
          // DDEV stopped it, but the record keeps the old status
          outputs.push(
            `${step.argv.join(" ")} succeeded, but the agent database still has the old status of ${step.stops}: ${(error as Error).message}`,
          );
          return { ok: false, output: tail(outputs.join("\n")) };
        }
      }
    }

    return { ok: true, output: tail(outputs.join("\n")) };
  };
}

/** The executors of each mode. Read-only refuses before reaching one. */
export interface Executors {
  "dry-run": Executor;
  execute?: Executor;
}

/**
 * Run one command in a mode: refuse it in read-only mode, or when the agent
 * has no real executor, else run its steps. A refused or failed command is a
 * result with `ok: false`, never an exception.
 */
export async function runCommand(
  command: Command,
  known: readonly KnownProject[],
  mode: ServerMode,
  executors: Executors,
  configPath?: string,
): Promise<CommandResult> {
  if (mode === "read-only") {
    return { id: command.id, ok: false, output: "refused: the server is read-only" };
  }

  const parsed = toSteps(command, known, configPath);

  if (!parsed.ok) {
    return { id: command.id, ok: false, output: `refused: ${parsed.reason}` };
  }

  const execute = mode === "execute" ? executors.execute : executors["dry-run"];

  if (!execute) {
    return { id: command.id, ok: false, output: "refused: this agent has no executor for the execute mode" };
  }

  try {
    const { ok, output } = await execute(parsed.steps);
    return { id: command.id, ok, output };
  } catch (error) {
    return { id: command.id, ok: false, output: tail((error as Error).message) };
  }
}

/** The mode a command runs in: the stricter of the agent cap and the control plane. */
export function effectiveMode(cap: ServerMode, response: Pick<ReportResponse, "mode">): ServerMode {
  return strictestMode(cap, response.mode ?? DEFAULT_MODE);
}

/**
 * Runs the commands one at a time, in the background, and keeps their
 * results until a report carries them. A `ddev start` can take minutes: the
 * reports go on meanwhile, so the server does not look silent.
 */
export class CommandQueue {
  private results: CommandResult[] = [];
  private readonly seen = new Set<string>();
  /** The mode of the last response: a waiting command never runs in a looser one. */
  private latestMode: ServerMode | undefined;
  private tail: Promise<void> = Promise.resolve();

  private readonly options: { executors: Executors; readState: () => AgentState; configPath?: string };
  private readonly onResult: () => void;

  constructor(
    options: { executors: Executors; readState: () => AgentState; configPath?: string },
    onResult: () => void = () => {},
  ) {
    this.options = options;
    this.onResult = onResult;
  }

  /** The mode of the latest response, also for the commands already waiting. */
  setMode(mode: ServerMode): void {
    this.latestMode = mode;
  }

  /** Queue commands in a mode. A command already queued is skipped. */
  push(commands: Command[], mode: ServerMode): void {
    this.latestMode = mode;

    for (const command of commands) {
      if (this.seen.has(command.id)) continue;
      this.seen.add(command.id);

      this.tail = this.tail.then(async () => {
        // The mode can have changed while earlier commands ran: the stricter wins
        const now = strictestMode(mode, this.latestMode ?? mode);
        let result: CommandResult;

        try {
          result = await runCommand(command, this.options.readState().projects, now, this.options.executors, this.options.configPath);
        } catch (error) {
          // The database could not be read
          result = { id: command.id, ok: false, output: tail((error as Error).message) };
        }

        console.log(
          `[cloud] ${command.action}${command.project ? ` ${command.project}` : ""}: ${result.ok ? "done" : "failed"}`,
        );
        this.results.push(result);
        this.onResult();
      });
    }
  }

  /** Take the results to send. */
  take(): CommandResult[] {
    const taken = this.results;
    this.results = [];
    return taken;
  }

  /** Put back results whose report failed. */
  giveBack(results: CommandResult[]): void {
    this.results = [...results, ...this.results];
  }

  /** Resolves when every queued command has run. */
  idle(): Promise<void> {
    return this.tail;
  }
}

export class ReportError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The effects of the report task, injected so tests can drive them. */
export interface CloudDeps {
  fetch: typeof fetch;
  readState: () => AgentState;
  readSystem: (diskPath: string) => SystemStats;
  executors: Executors;
  /** Fewest seconds between two reports. */
  minInterval: number;
}

/** The real effects, for the mode cap of the config. */
export function nodeCloudDeps(cloud: CloudConfig): CloudDeps {
  return {
    fetch: (...args) => fetch(...args),
    readState: readAgentState,
    // A missing projects directory must not stop the reports
    readSystem: (diskPath) => {
      try {
        return readSystemStats(diskPath);
      } catch {
        return readSystemStats("/");
      }
    },
    // No real executor unless the cap allows it
    executors: { "dry-run": dryRunExecutor, ...(cloud.mode === "execute" ? { execute: createExecutor() } : {}) },
    minInterval: MIN_CLOUD_INTERVAL,
  };
}

/** Build a report from the agent database and the system. */
export function buildReport(
  config: AgentConfig & { cloud: CloudConfig },
  results: CommandResult[],
  deps: Pick<CloudDeps, "readState" | "readSystem">,
): Report {
  const state = deps.readState();

  return {
    server: config.cloud.server,
    agentVersion: __VERSION__,
    ...(config.tld ? { tld: config.tld } : {}),
    mode: config.cloud.mode,
    reportedAt: Date.now(),
    projects: state.projects,
    scheduledDestroys: state.scheduledDestroys,
    system: deps.readSystem(config.projectsDir),
    results,
  };
}

/** POST a report. The response carries the pending commands. */
export async function sendReport(
  cloud: Pick<CloudConfig, "url" | "token">,
  report: Report,
  fetchFn: typeof fetch = fetch,
): Promise<ReportResponse> {
  const response = await fetchFn(new URL(REPORT_PATH, cloud.url), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cloud.token}` },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new ReportError(response.status, `report refused: ${response.status} ${(await response.text()).slice(0, 200)}`);
  }

  return parseResponse(await response.json());
}

/**
 * Read a response of the control plane. A command without an id cannot get
 * a result, so it is dropped; an unknown action is kept, and refused with a
 * result.
 */
export function parseResponse(body: unknown): ReportResponse {
  const raw = (body !== null && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const commands = Array.isArray(raw.commands) ? raw.commands : [];

  return {
    commands: commands.filter(
      (command): command is Command =>
        command !== null && typeof command === "object" && typeof (command as Command).id === "string",
    ),
    interval: typeof raw.interval === "number" && Number.isFinite(raw.interval) ? raw.interval : Number.NaN,
    ...(raw.mode !== undefined ? { mode: raw.mode as ServerMode } : {}),
  };
}

/**
 * Report every interval until `signal` aborts, and at once when a command
 * ends. A failed report is logged and retried at the next tick: the previews
 * keep working when the control plane is down.
 */
export async function runCloudReporter(
  config: AgentConfig & { cloud: CloudConfig },
  deps: CloudDeps,
  signal?: AbortSignal,
  configPath?: string,
): Promise<void> {
  const clamp = (seconds: number): number => Math.min(Math.max(seconds, deps.minInterval), MAX_INTERVAL);
  let interval = clamp(config.cloud.interval);
  let wake: (() => void) | undefined;
  const queue = new CommandQueue({ executors: deps.executors, readState: deps.readState, configPath }, () => wake?.());

  while (!signal?.aborted) {
    const results = queue.take();

    try {
      const response = await sendReport(config.cloud, buildReport(config, results, deps), deps.fetch);

      if (!Number.isNaN(response.interval)) {
        interval = clamp(response.interval);
      }

      queue.push(response.commands, effectiveMode(config.cloud.mode, response));
    } catch (error) {
      queue.giveBack(results);
      console.error(`[cloud] ${(error as Error).message}`);
    }

    if (signal?.aborted) break;

    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        wake = undefined;
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, interval * 1000);
      wake = done;
      signal?.addEventListener("abort", done, { once: true });
    });
  }
}

/**
 * Start the report task when the config has a [cloud] section. The database
 * must be open. Returns a function that stops it, or undefined without
 * [cloud].
 */
export function startCloudReporter(
  config: AgentConfig,
  configPath?: string,
  deps?: CloudDeps,
): (() => void) | undefined {
  const { cloud } = config;

  if (!cloud) {
    return undefined;
  }

  const controller = new AbortController();

  console.log(`Cloud report started: reporting to ${new URL(cloud.url).origin} as ${cloud.server}, mode cap ${cloud.mode}`);

  void runCloudReporter({ ...config, cloud }, deps ?? nodeCloudDeps(cloud), controller.signal, configPath).catch(
    (error: unknown) => console.error("[cloud] report task stopped:", error),
  );

  return () => controller.abort();
}
