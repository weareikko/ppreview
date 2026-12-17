import { execSync, spawnSync } from "node:child_process";
import { existsSync, openSync, readFileSync } from "node:fs";
import { step, success, info, warn, exec, isRoot } from "./steps.js";
import { runPendingMigrations } from "./migrations/index.js";
import { applyTlsStore, findRunningProjects } from "./ddev.js";
import { loadConfig } from "../utils/config.js";
import {
  closeDb,
  getProject,
  initDb,
  releaseStaleStatuses,
  setProjectStatus,
} from "../utils/db.js";
import type { ProjectRecord } from "../types.js";

declare const __VERSION__: string;

/** A stable version: major, minor, patch. */
export type Version = [number, number, number];

const STABLE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/**
 * Parse a stable `MAJOR.MINOR.PATCH` version. Returns null for a prerelease
 * or a malformed version.
 */
export function parseVersion(value: string): Version | null {
  const match = STABLE_VERSION.exec(value.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer. */
export function compareVersions(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * Select the highest stable candidate that is newer than `current`, or null.
 *
 * With `auto`, the candidate must also have the same major number, or the
 * same minor number on 0.x: on 0.x, a breaking change gives a minor bump.
 * `toSemver` gives the `MAJOR.MINOR.PATCH` part of a version string, for apt
 * versions. The returned value is the candidate string as given.
 */
export function selectVersion(
  current: string,
  candidates: string[],
  auto: boolean,
  toSemver: (version: string) => string = (version) => version,
): string | null {
  const base = parseVersion(toSemver(current));

  if (!base) {
    return null;
  }

  let selected: { value: string; version: Version } | null = null;

  for (const value of candidates) {
    const version = parseVersion(toSemver(value));

    if (!version || compareVersions(version, base) <= 0) continue;
    if (auto && !isSameLine(base, version)) continue;
    if (selected && compareVersions(version, selected.version) <= 0) continue;

    selected = { value, version };
  }

  return selected?.value ?? null;
}

/** Same major on 1.x and later, same major and minor on 0.x. */
function isSameLine(current: Version, next: Version): boolean {
  if (next[0] !== current[0]) return false;
  return current[0] !== 0 || next[1] === current[1];
}

/**
 * The upstream part of an apt version: the version without its epoch
 * (`1:1.24.3` gives `1.24.3`). A Debian revision stays, so a version with
 * one is not a stable version and is never selected.
 */
export function aptUpstreamVersion(version: string): string {
  return version.replace(/^\d+:/, "");
}

/**
 * All the published versions of ppreview, from the npm registry.
 * Returns null when the registry cannot be reached.
 */
export function listAgentVersions(): string[] | null {
  try {
    const output = execSync("npm view ppreview versions --json", {
      encoding: "utf-8",
      stdio: "pipe",
    });
    const versions = JSON.parse(output) as unknown;
    // npm gives a string, not an array, when the package has one version
    return ([] as unknown[]).concat(versions).filter((v): v is string => typeof v === "string");
  } catch {
    return null;
  }
}

/**
 * Install this exact version of ppreview globally. Throws when npm fails.
 * Uses --prefer-online to bypass the local npm cache.
 */
export function installAgentVersion(version: string, dryRun: boolean): void {
  exec(`npm install -g ppreview@${version} --prefer-online`, { silent: !dryRun });
}

/**
 * Read the actual installed version of ppreview from its
 * package.json on disk — not from __VERSION__ which is baked in at build time.
 *
 * Resolves the package root by walking up from the ppreview agent binary:
 *   /usr/bin/ppreview -> /usr/lib/node_modules/ppreview/dist/cli.js
 *   -> /usr/lib/node_modules/ppreview/package.json
 *
 * Returns null if the file can't be read.
 */
export function getInstalledVersion(): string | null {
  try {
    // Resolve the real path of the binary (follow symlinks)
    const realBinary = execSync("readlink -f $(which ppreview)", {
      encoding: "utf-8",
      stdio: "pipe",
    }).trim();
    // dist/cli.js -> up two dirs -> package root
    const pkgJson = `${realBinary.replace(/\/dist\/cli\.js$/, "")}/package.json`;
    const pkg = JSON.parse(readFileSync(pkgJson, "utf-8")) as { version: string };
    return pkg.version;
  } catch {
    return null;
  }
}

/**
 * Re-exec the newly installed ppreview agent binary with the same arguments.
 * Used after a self-update so the new binary runs its own migrations.
 * This function never returns — it replaces the current process.
 */
export function reExecNewBinary(args: string[]): never {
  const binary = execSync("which ppreview", { encoding: "utf-8", stdio: "pipe" }).trim();
  const result = spawnSync(binary, args, {
    stdio: "inherit",
    env: { ...process.env, PPREVIEW_UPGRADE_REEXEC: "1" },
  });
  process.exit(result.status ?? 0);
}

/**
 * Restart the ppreview-agent systemd service.
 */
export function restartAgentService(dryRun: boolean): void {
  exec("systemctl restart ppreview-agent", { silent: !dryRun });
}

/**
 * The installed apt package version of DDEV, or null when it cannot be read.
 *
 * Reads the version in dry-run mode too, to show the selected version.
 */
export function ddevVersion(): string | null {
  try {
    return (
      execSync("dpkg-query --show --showformat='${Version}' ddev", {
        encoding: "utf-8",
        stdio: "pipe",
      }).trim() || null
    );
  } catch {
    return null;
  }
}

/**
 * The DDEV versions that the apt repositories have, from
 * `apt-cache madison ddev`. Returns null when apt fails.
 *
 * Refreshes the apt lists first, except in dry-run mode: a dry run changes
 * nothing, and reads the lists as they are.
 */
export function listDdevVersions(dryRun: boolean): string[] | null {
  try {
    if (!dryRun) {
      execSync("DEBIAN_FRONTEND=noninteractive apt-get update", { stdio: "pipe" });
    }

    // Each line is "ddev | 1.24.3 | https://... Packages"
    return execSync("apt-cache madison ddev", { encoding: "utf-8", stdio: "pipe" })
      .split("\n")
      .map((line) => line.split("|")[1]?.trim() ?? "")
      .filter((version) => version !== "");
  } catch {
    return null;
  }
}

/**
 * Install this exact DDEV package version. Throws when apt fails.
 *
 * DDEV is left out of unattended-upgrades on purpose — a major landing on its
 * own can break running previews — so it is updated here, at a version that
 * the upgrade selected.
 */
export function installDdevVersion(version: string, dryRun: boolean): void {
  exec(
    `DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get install -y ddev=${version}`,
    { silent: !dryRun },
  );
}

/** The lock file that an upgrade holds while it runs. */
export const UPGRADE_LOCK = "/run/ppreview-upgrade.lock";

/**
 * Take the upgrade lock, so that two upgrades never run at the same time.
 * Returns false when another process holds it. Throws when `flock` fails.
 *
 * `flock` locks the file descriptor that it gets from this process. The lock
 * belongs to the open file, which this process keeps open: the lock stays
 * after `flock` exits, and the kernel releases it when this process exits,
 * also when it is killed. The re-executed binary does not get the file
 * descriptor, so it does not take the lock again: its parent holds it.
 */
export function acquireUpgradeLock(): boolean {
  const fd = openSync(UPGRADE_LOCK, "w", 0o600);
  const result = spawnSync("flock", ["--nonblock", "3"], {
    stdio: ["ignore", "ignore", "pipe", fd],
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status === 0) {
    return true;
  }

  // flock exits with 1 when the lock is taken
  if (result.status === 1) {
    return false;
  }

  throw new Error(`flock failed: ${result.stderr.toString().trim()}`);
}

/**
 * A project name that is safe in a shell command. DDEV accepts hostname
 * labels only, so a name that fails this check does not come from DDEV.
 */
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

/** Return the name, or throw when it is not safe in a shell command. */
function checkProjectName(name: string): string {
  if (!PROJECT_NAME.test(name)) {
    throw new Error(`Invalid project name: "${name}"`);
  }

  return name;
}

/**
 * Download the images that the installed DDEV uses for these projects.
 * Throws when DDEV fails.
 *
 * DDEV refuses to run as root, so the command runs as the ddev user.
 */
export function downloadDdevImages(projects: string[]): void {
  const names = projects.map(checkProjectName).join(" ");
  exec(`su - ddev -c 'DDEV_NONINTERACTIVE=true ddev utility download-images ${names}'`, {
    silent: true,
  });
}

/**
 * Stop and start one DDEV project, so that it runs on the images of the
 * installed DDEV. Throws when DDEV fails.
 */
export function restartProject(name: string): void {
  exec(`su - ddev -c 'DDEV_NONINTERACTIVE=true ddev restart ${checkProjectName(name)}'`, {
    silent: true,
  });
}

/**
 * The project statuses in the agent database, which the running service
 * reads too.
 */
export interface ProjectStatuses {
  get: (name: string) => ProjectRecord["status"] | undefined;
  set: (name: string, status: "starting" | "running") => void;
  close: () => void;
}

/**
 * Open the agent database. Throws when the config or the database cannot
 * be opened.
 *
 * The upgrade runs as root, and the database belongs to the ddev user. When
 * root creates the journal files, SQLite gives them the owner of the
 * database. But `initDb` would create a missing database owned by root, which
 * the service could then not write: a missing database is an error here.
 *
 * The statuses that a killed process left behind are released first, so
 * that a project is not skipped for a start or a removal that no longer runs.
 */
export function openProjectStatuses(): ProjectStatuses {
  const { dbPath } = loadConfig();

  if (!existsSync(dbPath)) {
    throw new Error(`${dbPath} does not exist`);
  }

  initDb(dbPath);
  releaseStaleStatuses();

  return {
    get: (name) => getProject(name)?.status,
    set: (name, status) => setProjectStatus(name, status),
    close: closeDb,
  };
}

/**
 * What the upgrade sequence needs from the outside world.
 *
 * Injected so the orchestration can be tested without reaching npm, writing
 * to the filesystem or replacing the running process — the last of which is
 * why `reExecNewBinary` is here rather than called directly.
 */
export interface UpgradeIo {
  /** The version of the process running the upgrade. */
  currentVersion: string;
  /** Whether an earlier run already re-execed, guarding against a loop. */
  alreadyReExeced: boolean;
  isRoot: () => boolean;
  /** Take the upgrade lock. False when another upgrade holds it. */
  acquireLock: () => boolean;
  /** The published versions of ppreview, or null when npm fails. */
  listAgentVersions: () => string[] | null;
  installAgentVersion: (version: string, dryRun: boolean) => void;
  getInstalledVersion: () => string | null;
  reExecNewBinary: (args: string[]) => never;
  restartAgentService: (dryRun: boolean) => void;
  runPendingMigrations: (dryRun: boolean) => void;
  /** Write the default TLS store again when `[tls] domains` changed. */
  applyTlsStore: (dryRun: boolean) => void;
  /** The installed DDEV version, or null when DDEV is absent. */
  ddevVersion: () => string | null;
  /** The DDEV versions in the apt repositories, or null when apt fails. */
  listDdevVersions: (dryRun: boolean) => string[] | null;
  installDdevVersion: (version: string, dryRun: boolean) => void;
  /** Names of the running DDEV projects. */
  listRunningProjects: () => string[];
  downloadDdevImages: (projects: string[]) => void;
  restartProject: (name: string) => void;
  openProjectStatuses: () => ProjectStatuses;
}

/** The real collaborators, used unless a caller passes their own. */
export function nodeUpgradeIo(): UpgradeIo {
  return {
    currentVersion: __VERSION__,
    alreadyReExeced: process.env["PPREVIEW_UPGRADE_REEXEC"] === "1",
    isRoot,
    acquireLock: acquireUpgradeLock,
    listAgentVersions,
    installAgentVersion,
    getInstalledVersion,
    reExecNewBinary,
    restartAgentService,
    runPendingMigrations,
    applyTlsStore: (dryRun) => {
      // DDEV's global config is read through `su - ddev`, which asks for a
      // password when the caller is not root
      if (dryRun && !isRoot()) {
        info("Would apply a changed [tls] domains list");
        return;
      }

      applyTlsStore(undefined, undefined, dryRun);
    },
    ddevVersion,
    listDdevVersions,
    installDdevVersion,
    listRunningProjects: () => findRunningProjects(),
    downloadDdevImages,
    restartProject,
    openProjectStatuses,
  };
}

export interface UpgradeOptions {
  dryRun?: boolean;
  /**
   * Select only the versions without breaking changes: the same major
   * number, or the same minor number on 0.x. For the systemd timer.
   */
  auto?: boolean;
}

/**
 * How the upgrade ended:
 * - "done": all steps ran
 * - "locked": another upgrade holds the lock, nothing changed
 * - "failed": all steps ran, but a project did not restart
 */
export type UpgradeResult = "done" | "locked" | "failed";

/**
 * Full upgrade sequence:
 *  1. Select a newer ppreview version from npm
 *  2. Install it at this exact version — then re-exec the new binary so that
 *     steps 3 and 4 run with the new migration registry
 *  3. Run pending migrations, then apply a changed `[tls] domains` list
 *  4. Select and install a newer DDEV version from apt
 *  5. Restart the running DDEV projects, when the DDEV version changed
 *  6. Restart the systemd service
 *
 * Without `auto`, the highest stable version is selected. With `auto`, only
 * a version with the same major number (the same minor number on 0.x).
 */
export function runUpgrade(
  { dryRun = false, auto = false }: UpgradeOptions = {},
  io: UpgradeIo = nodeUpgradeIo(),
): UpgradeResult {
  if (!io.isRoot() && !dryRun) {
    console.error("    \x1b[31m✗\x1b[0m This command must be run as root");
    console.log("  Run: sudo ppreview agent upgrade");
    process.exit(1);
  }

  // Guard against infinite re-exec loops: only re-exec once per upgrade run.
  const alreadyReExeced = io.alreadyReExeced;

  // A re-executed binary runs under the lock of its parent. A dry run
  // changes nothing, so it does not need the lock.
  if (!dryRun && !alreadyReExeced && !io.acquireLock()) {
    warn(`Another upgrade is running (${UPGRADE_LOCK}) — nothing to do`);
    return "locked";
  }

  // ── Step 1: Check for updates ─────────────────────────────────────────────
  step("Check for updates");

  const current = io.currentVersion;
  info(`Current version: ${current}`);

  const versions = io.listAgentVersions();
  const next = versions && selectVersion(current, versions, auto);

  if (!versions) {
    warn("Could not reach npm registry — skipping version check");
  } else if (!next) {
    success(`Already up to date (${current})`);
  } else {
    success(`New version available: ${next}`);

    // ── Step 2: Install ───────────────────────────────────────────────────
    step(`Install ppreview@${next}`);
    installAgentStep(next, dryRun, auto, alreadyReExeced, io);
  }

  // ── Step 3: Run pending migrations ───────────────────────────────────────
  step("Run pending migrations");
  io.runPendingMigrations(dryRun);

  // ── Step 3b: Apply the TLS settings ──────────────────────────────────────
  // After the migrations: 0016 writes the TLS store the first time
  step("Apply the TLS settings");

  try {
    io.applyTlsStore(dryRun);
  } catch (err) {
    // A failure here must not cost the server its DDEV update and restart
    warn(`Could not apply the TLS settings: ${errorMessage(err)}`);
  }

  // ── Step 4: Update DDEV ──────────────────────────────────────────────────
  step("Update DDEV");
  const ddevUpdated = upgradeDdevStep(dryRun, auto, io);

  // ── Step 5: Restart running projects ─────────────────────────────────────
  step("Restart running projects");
  const failed = restartProjectsStep(dryRun, ddevUpdated, io);

  // ── Step 6: Restart service ───────────────────────────────────────────────
  step("Restart ppreview-agent service");
  io.restartAgentService(dryRun);
  if (!dryRun) {
    success("Service restarted");
  }

  return failed.length > 0 ? "failed" : "done";
}

/**
 * Install the selected ppreview version, then re-exec the new binary.
 *
 * A failed install must not stop the migrations that are already due, so
 * the error is warned about and the upgrade carries on.
 */
function installAgentStep(
  version: string,
  dryRun: boolean,
  auto: boolean,
  alreadyReExeced: boolean,
  io: UpgradeIo,
): void {
  try {
    io.installAgentVersion(version, dryRun);
  } catch (err) {
    warn(`ppreview install failed: ${errorMessage(err)}`);
    return;
  }

  if (dryRun) {
    return;
  }

  // Verify the installed version before re-execing: npm can serve a stale
  // cache and leave the old binary in place
  const installedVersion = io.getInstalledVersion();

  if (installedVersion) {
    success(`Installed ppreview@${installedVersion}`);
  }

  if (!alreadyReExeced && installedVersion === version) {
    // Re-exec the newly installed binary so steps 3 and 4 run with the new
    // migration registry — the current process only knows about migrations
    // that existed at the time it was compiled.
    io.reExecNewBinary(["agent", "upgrade", ...(auto ? ["--auto"] : [])]);
  }
}

/**
 * Select and install a newer DDEV version, reporting the version on either
 * side of the apt call. Returns whether the DDEV version changed, which
 * dry-run mode cannot know.
 *
 * A failed apt run must not cost the server its service restart, so the
 * error is warned about and the upgrade carries on.
 */
function upgradeDdevStep(dryRun: boolean, auto: boolean, io: UpgradeIo): boolean {
  const before = io.ddevVersion();

  // Only an installed DDEV is upgraded: this never adds DDEV to a server
  if (before === null) {
    info("DDEV is not installed — skipping");
    return false;
  }

  info(`Current: ${before}`);

  const candidates = io.listDdevVersions(dryRun);

  if (!candidates) {
    warn("Could not read the DDEV versions from apt — skipping");
    return false;
  }

  const next = selectVersion(before, candidates, auto, aptUpstreamVersion);

  if (!next) {
    success("DDEV up to date");
    return false;
  }

  info(`Selected: ${next}`);

  try {
    io.installDdevVersion(next, dryRun);
  } catch (err) {
    warn(`DDEV update failed: ${errorMessage(err)}`);
    return false;
  }

  if (dryRun) {
    return false;
  }

  const after = io.ddevVersion();
  if (after && after !== before) {
    success(`DDEV updated: ${after}`);
    return true;
  }

  success("DDEV up to date");
  return false;
}

/**
 * Restart the running DDEV projects after a DDEV update.
 *
 * A running project keeps the containers of the DDEV that started it, and so
 * the old webserver image and its PHP, until it stops. Stopped and paused
 * projects get the new images at their next start, so only the running ones
 * restart, and never with `ddev start --all`.
 *
 * The images are downloaded first, while the projects still run. Then the
 * projects restart one at a time, so only one of them is down at a time.
 *
 * The running service keeps serving requests meanwhile. Each project is
 * marked "starting" during its restart: the idle sweep and
 * max_running_projects never stop a project with that status, and the
 * waiting page does not start it a second time. When this process is killed,
 * the service sets the status back (releaseStaleStatuses).
 *
 * A failed restart does not stop the upgrade: the service restart that
 * follows matters more. The failures are listed at the end, and returned so
 * that the upgrade can exit with an error.
 */
function restartProjectsStep(dryRun: boolean, ddevUpdated: boolean, io: UpgradeIo): string[] {
  if (!dryRun && !ddevUpdated) {
    info("DDEV did not change — skipping");
    return [];
  }

  // `ddev list` runs as the ddev user through `su`, which asks for a
  // password when the caller is not root
  if (dryRun && !io.isRoot()) {
    info("Would restart the running projects if the DDEV version changes");
    return [];
  }

  const projects = io.listRunningProjects();

  if (projects.length === 0) {
    info("No project is running");
    return [];
  }

  if (dryRun) {
    info(`Would restart these projects if the DDEV version changes: ${projects.join(", ")}`);
    return [];
  }

  info(`Download the new DDEV images for ${projects.length} project(s)`);

  try {
    io.downloadDdevImages(projects);
  } catch (err) {
    // `ddev restart` downloads what is missing itself, only with the
    // project down meanwhile
    warn(`Image download failed: ${errorMessage(err)}`);
  }

  let statuses: ProjectStatuses | null = null;

  try {
    statuses = io.openProjectStatuses();
  } catch (err) {
    warn(
      `Could not open the agent database, the service can stop or start a project during its restart: ${errorMessage(err)}`,
    );
  }

  const failed: string[] = [];
  let restarted = 0;

  try {
    for (const name of projects) {
      const status = statuses?.get(name);

      // The waiting page is starting it, or ppreview agent destroy is
      // removing it: a restart now would fight that process
      if (status === "starting" || status === "destroying") {
        info(`Skip ${name}: its status is "${status}"`);
        continue;
      }

      info(`Restart ${name}`);

      try {
        restartOneProject(name, statuses, io);
        restarted++;
      } catch (err) {
        warn(`Could not restart ${name}: ${errorMessage(err)}`);
        failed.push(name);
      }
    }
  } finally {
    statuses?.close();
  }

  if (restarted > 0) {
    success(`Restarted ${restarted} project(s)`);
  }

  if (failed.length > 0) {
    warn(`Failed to restart: ${failed.join(", ")}`);
  }

  return failed;
}

/**
 * Restart one project, marked "starting" while DDEV works on it.
 *
 * The status goes back to "running" after a failure too. The project ran
 * before, and "running" is also what releaseStaleStatuses sets: the idle
 * sweep checks the project against DDEV and records it as stopped when it is
 * down, and a request to a project that is down reaches the waiting page,
 * which starts it. "stopped" would be wrong for a project that a failed
 * restart left up.
 */
function restartOneProject(name: string, statuses: ProjectStatuses | null, io: UpgradeIo): void {
  statuses?.set(name, "starting");

  try {
    io.restartProject(name);
  } finally {
    statuses?.set(name, "running");
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
