import { basename, dirname } from "node:path";
import { parse } from "smol-toml";
import { DEFAULT_MODE } from "@ppreview/protocol";
import { escapeTomlString } from "../agent.js";
import { nodeIo, type SetupIo } from "../io.js";
import { info, success, warn } from "../steps.js";
import { DEFAULT_CLOUD_INTERVAL, readCloudConfig, validateCloudConfig } from "../../utils/config.js";
import type { Migration } from "../types.js";

/** The agent config that receives the [cloud] section. */
export const AGENT_CONFIG = "/etc/ppreview/config.toml";

/**
 * Units of the reporter that servers ran next to the agent before the agent
 * had its report task, under the current and the former name.
 */
export const REPORTER_UNITS = [
  "/etc/systemd/system/ppreview-reporter.service",
  "/etc/systemd/system/trafic-reporter.service",
];

/** Directories of a reporter install, the only ones the migration removes. */
const REPORTER_DIRS = new Set(["ppreview-reporter", "trafic-reporter"]);

/**
 * Migration 0028: the agent reports to the control plane itself.
 *
 * Before the [cloud] section, a separate `ppreview-reporter` service read
 * the agent database and reported to the control plane, with its settings
 * in an environment file (`CLOUD_URL`, `CLOUD_TOKEN`, `SERVER_NAME`,
 * `REPORTER_MODE`). This migration writes them as a [cloud] section of the
 * agent config, then stops and removes that service, its drop-ins and its
 * files. The agent reads the section when `ppreview agent upgrade` restarts
 * it, right after the migrations.
 *
 * Idempotent: a server without the reporter unit is left alone. A config
 * that has a [cloud] section already keeps it. When the environment file
 * lacks a value, or holds one that the agent would refuse, the reporter
 * keeps running and the config is not changed: the agent would not start
 * with a bad [cloud] section.
 */
export const migration0028CloudReporterToAgent: Migration = {
  id: "0028__cloud_reporter_to_agent",
  description: "Report to the control plane from the agent ([cloud]), remove the reporter service",

  run(): void {
    runCloudReporterMigration();
  },
};

/** Read KEY=VALUE lines, as systemd reads an EnvironmentFile. */
export function parseEnvFile(content: string): Record<string, string> {
  const env: Record<string, string> = {};

  for (const raw of content.split("\n")) {
    const line = raw.trim();

    if (!line || line.startsWith("#") || line.startsWith(";")) continue;

    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);

    if (!match) continue;

    let value = match[2]!;

    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]!)) {
      value = value.slice(1, -1);
    }

    env[match[1]!] = value;
  }

  return env;
}

/** The EnvironmentFile of a unit, without systemd's "-" prefix. */
export function environmentFileOf(unit: string): string | undefined {
  const match = /^EnvironmentFile=-?(.+)$/m.exec(unit);
  return match?.[1]?.trim();
}

/** The [cloud] section for the settings of a reporter. */
export function buildCloudSection(settings: { url: string; token: string; server: string; mode: string }): string {
  return `
# Report to the control plane (moved from the reporter service by migration 0028)
[cloud]
url = "${escapeTomlString(settings.url)}"
token = "${escapeTomlString(settings.token)}"
server = "${escapeTomlString(settings.server)}"
mode = "${escapeTomlString(settings.mode)}"
`;
}

/** Whether the agent config has a [cloud] section already. */
function hasCloudSection(config: string): boolean {
  try {
    return (parse(config) as Record<string, unknown>).cloud !== undefined;
  } catch {
    // An unreadable config: fall back on the header
    return /^\s*\[cloud\]/m.test(config);
  }
}

/**
 * Move the settings of one reporter unit to the agent config. Returns
 * whether the unit can go: its settings are in the config, now or before.
 */
function moveSettings(unitPath: string, io: SetupIo): boolean {
  if (!io.fileExists(AGENT_CONFIG)) {
    warn(`${basename(unitPath)} kept: ${AGENT_CONFIG} does not exist`);
    return false;
  }

  const config = io.readFile(AGENT_CONFIG);

  if (hasCloudSection(config)) {
    info(`${AGENT_CONFIG} has a [cloud] section already: kept`);
    return true;
  }

  const envFile = environmentFileOf(io.readFile(unitPath));
  const env = envFile && io.fileExists(envFile) ? parseEnvFile(io.readFile(envFile)) : {};
  const settings = {
    url: env.CLOUD_URL ?? "",
    token: env.CLOUD_TOKEN ?? "",
    server: env.SERVER_NAME ?? "",
    mode: env.REPORTER_MODE || DEFAULT_MODE,
  };
  const errors = validateCloudConfig(readCloudConfig({ ...settings, interval: DEFAULT_CLOUD_INTERVAL }));

  if (errors.length > 0) {
    warn(`${basename(unitPath)} kept: its settings${envFile ? ` in ${envFile}` : ""} cannot become a [cloud] section`);
    for (const error of errors) {
      warn(`  ${error}`);
    }
    warn(`Add a [cloud] section to ${AGENT_CONFIG} (see the [cloud] docs), then remove the service`);
    return false;
  }

  io.writeFile(AGENT_CONFIG, `${config.replace(/\n*$/, "\n")}${buildCloudSection(settings)}`);
  success(`[cloud] added to ${AGENT_CONFIG}: ${settings.server}, mode ${settings.mode}`);
  return true;
}

/** Quote a path for the shell. */
const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** Stop, disable and remove a reporter unit, its drop-ins and its install directory. */
function removeReporter(unitPath: string, io: SetupIo): void {
  const name = basename(unitPath);
  const envFile = environmentFileOf(io.readFile(unitPath));

  // A unit that is stopped or failed already is not an error
  io.execSilent(`systemctl disable --now ${name}`);
  io.exec(`rm -rf ${quote(unitPath)} ${quote(`${unitPath}.d`)}`);
  io.exec("systemctl daemon-reload");
  io.execSilent(`systemctl reset-failed ${name}`);

  // The install directory holds a copy of the token: remove it, but only a
  // directory that is clearly the reporter's
  const dir = envFile ? dirname(envFile) : undefined;

  if (dir && dir !== "/" && REPORTER_DIRS.has(basename(dir)) && io.fileExists(dir)) {
    io.exec(`rm -rf ${quote(dir)}`);
  }

  success(`${name} removed: the agent reports to the control plane`);
}

/** The migration body, with its effects injected so tests can drive it. */
export function runCloudReporterMigration(io: SetupIo = nodeIo): void {
  for (const unitPath of REPORTER_UNITS) {
    if (!io.fileExists(unitPath)) continue;

    if (moveSettings(unitPath, io)) {
      removeReporter(unitPath, io);
    }
  }
}
