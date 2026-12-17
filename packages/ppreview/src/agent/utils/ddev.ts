import { readFileSync, existsSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { execFile, spawn } from "node:child_process";
import type { DdevProject } from "../types.js";
import { HostnameIndex, type HostnameSources } from "./hostnames.js";

/** Strip a single pair of surrounding quotes. */
function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }

  return value;
}

/** A project name at the start of a line, e.g. `my-project:` */
const PROJECT_LINE = /^(\S[^:]*):\s*$/;

/** An indented `approot: /path` belonging to the project above it */
const APPROOT_LINE = /^\s+approot:\s*(.+?)\s*$/;

/**
 * Load projects from DDEV's project_list.yaml
 * Returns a map of project name -> app root path
 *
 * The file nests the path under the project name:
 *
 *   my-app:
 *       approot: /home/ddev/www/my-app
 *
 * Indentation therefore has to be read. A flat key/value pass produces one
 * entry per line instead: the project mapped to an empty string, plus a
 * phantom project called `approot`. Both did damage — the empty path meant
 * `loadProjectConfig` looked for `.ddev/config.ppreview.yaml` relative to the
 * working directory and never found it, so per-project settings were silently
 * ignored, and the phantom entered the hostname index, where the TLS ask
 * endpoint would vouch for `approot.<tld>` and have a certificate issued for
 * a project that does not exist.
 */
export function loadProjectList(
  projectListPath: string,
): Map<string, string> {
  if (!existsSync(projectListPath)) {
    return new Map();
  }

  const projects = new Map<string, string>();
  let current: string | undefined;

  for (const line of readFileSync(projectListPath, "utf-8").split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) {
      continue;
    }

    const project = PROJECT_LINE.exec(line);

    if (project) {
      current = unquote(project[1]!.trim());
      // Recorded now so a project keeps its hostname even if DDEV writes no
      // approot for it
      projects.set(current, "");
      continue;
    }

    const approot = APPROOT_LINE.exec(line);

    if (approot && current) {
      projects.set(current, unquote(approot[1]!));
    }
  }

  return projects;
}

/**
 * Build a hostname -> project name index from the DDEV config of each
 * project: its own TLD, additional hostnames and FQDNs, wildcards included.
 * See HostnameIndex.
 */
export function buildHostnameIndex(
  projects: Map<string, string>,
  tld: string,
  sources: Partial<HostnameSources> = {},
): HostnameIndex {
  return new HostnameIndex(projects, tld, sources);
}

/**
 * Get project name from hostname
 */
export function getProjectFromHostname(
  hostname: string,
  index: Map<string, string>,
): string | undefined {
  return index.get(hostname);
}

/**
 * Watch project_list.yaml for changes
 *
 * Watches the directory, not the file. DDEV writes a new file and renames it
 * over the old one, and a watch on the file follows the old inode: it saw the
 * first replacement as a "rename" event, which was ignored, then never fired
 * again. The agent kept the project list of the day it started, so a new
 * preview was unknown to forward auth and got the default policy (seen on a
 * real server: a project with `auth_policy: allow` answered 401).
 */
export function watchProjectList(
  projectListPath: string,
  onChange: () => void,
): FSWatcher | undefined {
  if (!existsSync(projectListPath)) {
    console.warn(`Project list not found: ${projectListPath}`);
    return undefined;
  }

  const name = basename(projectListPath);

  const watcher = watch(dirname(projectListPath), (_eventType, filename) => {
    // Some platforms give no file name: reloading once too often is harmless
    if (!filename || filename === name) {
      onChange();
    }
  });

  // An "error" event without a listener would stop the agent
  watcher.on("error", (error) => {
    console.error(`Watch on ${projectListPath} failed:`, error);
  });

  return watcher;
}

/**
 * Run a ddev command without blocking the event loop.
 *
 * The agent is single-threaded and serves forward auth for every project, so
 * an `execSync` here stops the whole server for the duration of the command.
 * `ddev start` takes over a minute, which froze auth for every unrelated
 * project and produced request timeouts on a live server. Nothing about
 * "background" work with setTimeout helps: the timer callback still runs on
 * the same thread.
 */
export interface DdevResult {
  ok: boolean;
  stdout: string;
}

/**
 * Runs a ddev command. Injected so tests drive the outcome directly instead
 * of replacing node:child_process for the whole module.
 *
 * `cwd` is for the commands that act on the project in that directory rather
 * than on a project named in `args`.
 */
export type DdevRunner = (
  args: string[],
  timeoutMs: number,
  cwd?: string,
) => Promise<DdevResult>;

/** The real runner, used unless a caller passes its own. */
export const nodeDdevRunner: DdevRunner = (args, timeoutMs, cwd) =>
  new Promise((resolve) => {
    execFile(
      "ddev",
      args,
      { encoding: "utf-8", timeout: timeoutMs, cwd },
      (error, stdout) => {
        if (error) {
          console.error(`ddev ${args.join(" ")} failed:`, error.message);
          resolve({ ok: false, stdout: stdout ?? "" });
          return;
        }

        resolve({ ok: true, stdout: stdout ?? "" });
      },
    );
  });

/**
 * Get detailed project info using ddev describe
 */
export async function getProjectInfo(
  name: string,
  run: DdevRunner = nodeDdevRunner,
): Promise<DdevProject | undefined> {
  const { ok, stdout } = await run(["describe", name, "-j"], 10000);

  if (!ok) {
    return undefined;
  }

  try {
    const data = JSON.parse(stdout);

    if (!data.raw) return undefined;

    const raw = data.raw;
    return {
      name: raw.name,
      status: raw.status,
      appRoot: raw.approot,
      httpURLs: raw.httpURLs ?? [],
      httpsURLs: raw.httpsURLs ?? [],
      type: raw.type,
      phpVersion: raw.php_version,
      // DDEV only describes a database when the project has one
      dbType: raw.dbinfo?.database_type,
      routerStatus: raw.router_status,
    };
  } catch {
    return undefined;
  }
}

/**
 * Start a DDEV project.
 *
 * Resolves when the project is up. Callers in the request path must not await
 * it — respond first, then let this settle and record the outcome.
 */
export async function startProject(
  name: string,
  run: DdevRunner = nodeDdevRunner,
): Promise<boolean> {
  const { ok } = await run(["start", name], 120000);
  return ok;
}

/**
 * Run `ddev start` in a project directory, with its output on this process's
 * stdout and stderr, and without a time limit.
 *
 * For `ppreview agent start-project`, which a deploy runs over SSH: the CI
 * log shows what DDEV does, and a first start can pull images for many
 * minutes. The directory works also for a project that DDEV does not list
 * yet. Resolves whether the start succeeded.
 */
export function startProjectInDir(dir: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("ddev", ["start"], {
      cwd: dir,
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, DDEV_NONINTERACTIVE: "true" },
    });

    child.on("error", (error) => {
      console.error(`ddev start failed: ${error.message}`);
      resolve(false);
    });
    child.on("close", (code) => resolve(code === 0));
  });
}

/**
 * Stop a DDEV project
 */
export async function stopProject(
  name: string,
  run: DdevRunner = nodeDdevRunner,
): Promise<boolean> {
  const { ok } = await run(["stop", name], 60000);
  return ok;
}

/**
 * List all DDEV projects with their live status.
 *
 * `ddev list -j` asks Docker, so a project started or stopped outside the
 * agent (by `ddev start` by hand, say) shows its real state here. It wraps the
 * entries in a `raw` array.
 */
export async function listProjects(
  run: DdevRunner = nodeDdevRunner,
): Promise<DdevProject[]> {
  try {
    return await listDdevProjects(run);
  } catch {
    return [];
  }
}

/**
 * List all DDEV projects with their live status, like `listProjects`, but
 * throw when `ddev list` fails or its output cannot be read.
 *
 * For a caller that shows the list: an empty list there says that DDEV has
 * no project, which is false when DDEV did not answer.
 */
export async function listDdevProjects(
  run: DdevRunner = nodeDdevRunner,
): Promise<DdevProject[]> {
  const { ok, stdout } = await run(["list", "-j"], 30000);

  if (!ok) {
    throw new Error("ddev list failed");
  }

  // One JSON object per line: log lines can come before the result, which
  // is the line with `raw`
  const objects = stdout.split("\n").flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return value !== null && typeof value === "object" ? [value as { raw?: unknown }] : [];
    } catch {
      return [];
    }
  });

  if (objects.length === 0) {
    throw new Error("cannot read the output of ddev list");
  }

  const raw = objects.find((object) => Array.isArray(object.raw))?.raw as Record<string, unknown>[] | undefined;

  // `ddev list -j` gives no `raw` array when there is no project
  if (raw === undefined) return [];

  return raw.map((p) => ({
    name: p.name as string,
    status: p.status as DdevProject["status"],
    appRoot: p.approot as string,
    httpURLs: (p.httpURLs as string[]) ?? [],
    httpsURLs: (p.httpsURLs as string[]) ?? [],
    type: p.type as string,
  }));
}
