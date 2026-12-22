import { chmodSync, chownSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse } from "smol-toml";
import { DEFAULT_MODE } from "@ppreview/protocol";
import { escapeTomlString } from "./agent.js";
import { exec } from "./steps.js";
import { DEFAULT_CLOUD_INTERVAL, readCloudConfig, validateCloudConfig } from "../utils/config.js";
import type { CloudConfig } from "../types.js";

/** The config that `ppreview agent cloud` changes when no --config is given. */
export const DEFAULT_AGENT_CONFIG = "/etc/ppreview/config.toml";

/** The first comment line of the [cloud] section that the agent writes. */
const SECTION_COMMENT = "# Report to a control plane";

/** First comment lines that the agent (and migration 0028) write above [cloud]. */
const OWN_COMMENTS = [SECTION_COMMENT, "# Report to the control plane"];

/** A table header line: `[name]` or `[[name]]`, with an optional comment. */
const TABLE_HEADER = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/;

/** Whether a table name is `cloud` or one of its sub-tables. */
const isCloudTable = (name: string): boolean => /^"?cloud"?(\s*\..*)?$/.test(name);

/**
 * Remove the [cloud] section from a TOML text: its header, its keys and its
 * sub-tables, up to the next other table. The comment lines that the agent
 * writes above it go too; every other line stays as it is.
 */
export function removeCloudSection(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let inCloud = false;

  for (const line of lines) {
    const header = TABLE_HEADER.exec(line);

    if (header) {
      inCloud = isCloudTable(header[1]!);

      if (inCloud) {
        // The comment lines that the agent wrote right above the header
        let start = kept.length;
        while (start > 0 && kept[start - 1]!.trim().startsWith("#")) start--;
        const own = kept.slice(start).findIndex((l) => OWN_COMMENTS.some((comment) => l.startsWith(comment)));
        if (own >= 0) kept.splice(start + own);
        continue;
      }
    }

    if (!inCloud) {
      kept.push(line);
    }
  }

  return kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n");
}

/** The [cloud] section for these settings. `interval` is written only when it is not the default. */
export function buildCloudSection(cloud: Pick<CloudConfig, "url" | "token" | "server" | "mode"> & { interval?: number }): string {
  const interval = cloud.interval !== undefined && cloud.interval !== DEFAULT_CLOUD_INTERVAL ? `interval = ${cloud.interval}\n` : "";

  return `${SECTION_COMMENT}: see ppreview agent cloud connect
[cloud]
url = "${escapeTomlString(cloud.url)}"
token = "${escapeTomlString(cloud.token)}"
server = "${escapeTomlString(cloud.server)}"
${interval}mode = "${escapeTomlString(cloud.mode)}"
`;
}

/** Replace the [cloud] section of a TOML text, or add one at its end. */
export function setCloudSection(text: string, cloud: Parameters<typeof buildCloudSection>[0]): string {
  const rest = removeCloudSection(text).replace(/\n*$/, "");
  return `${rest ? `${rest}\n\n` : ""}${buildCloudSection(cloud)}`;
}

/** What `ppreview agent cloud connect` was given. Missing mode and interval keep the current ones. */
export interface ConnectOptions {
  url: string;
  token: string;
  server: string;
  mode?: string;
}

/** The effects of connect and disconnect, injected so tests can drive them. */
export interface CloudConfigIo {
  exists(path: string): boolean;
  readFile(path: string): string;
  /** Replace a file at once, with the owner and the permissions of the old one, never readable by others. */
  replaceFile(path: string, content: string): void;
  /** Restart the agent service. */
  restart(): void;
}

/**
 * Write the content to a file next to the target, with the owner and the
 * mode of the target (without any permission for others: the file holds a
 * token), then rename it over the target. A reader sees the old file or the
 * new one, never half of one.
 */
export function replaceFileAtomically(path: string, content: string): void {
  const stat = statSync(path);
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);

  try {
    writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
    chownSync(temp, stat.uid, stat.gid);
    chmodSync(temp, stat.mode & 0o770);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export const nodeCloudConfigIo: CloudConfigIo = {
  exists: existsSync,
  readFile: (path) => readFileSync(path, "utf-8"),
  replaceFile: replaceFileAtomically,
  restart: () => {
    exec("systemctl restart ppreview-agent");
  },
};

/** A config text, read. Throws on a config that is not TOML. */
function parseConfig(text: string, path: string): Record<string, unknown> {
  try {
    return parse(text) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`${path} is not valid TOML, fix it first: ${(error as Error).message}`);
  }
}

/** The [cloud] table of a config text, or undefined. */
function currentCloud(text: string, path: string): Record<string, unknown> | undefined {
  const cloud = parseConfig(text, path).cloud;
  return cloud !== null && typeof cloud === "object" ? (cloud as Record<string, unknown>) : undefined;
}

/** Whether two config texts say the same outside of [cloud]. */
function sameOutsideCloud(a: string, b: string, path: string): boolean {
  const { cloud: _a, ...restA } = parseConfig(a, path);
  const { cloud: _b, ...restB } = parseConfig(b, path);
  return JSON.stringify(restA) === JSON.stringify(restB);
}

/**
 * Connect the agent to a control plane: check the values as the agent does,
 * write or replace the [cloud] section of the config, then restart the agent.
 * A [cloud] section that exists keeps its mode and interval unless a mode is
 * given. Returns the section written, without the token.
 */
export function connectCloud(
  options: ConnectOptions,
  configPath: string,
  io: CloudConfigIo = nodeCloudConfigIo,
  restart = true,
): Omit<CloudConfig, "token"> {
  if (!io.exists(configPath)) {
    throw new Error(`${configPath} does not exist: set the server up first (ppreview agent setup)`);
  }

  const text = io.readFile(configPath);
  const existing = currentCloud(text, configPath);
  const cloud = readCloudConfig({
    url: options.url,
    token: options.token,
    server: options.server,
    interval: existing?.interval ?? DEFAULT_CLOUD_INTERVAL,
    mode: options.mode ?? existing?.mode ?? DEFAULT_MODE,
  })!;
  const errors = validateCloudConfig(cloud);

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }

  const next = setCloudSection(text, cloud);

  // The agent reads back exactly what was asked for, and the rest of the config as before
  const written = readCloudConfig(currentCloud(next, configPath));
  if (JSON.stringify(written) !== JSON.stringify(cloud) || !sameOutsideCloud(text, next, configPath)) {
    throw new Error(`could not write the [cloud] section of ${configPath}: it reads back differently`);
  }

  io.replaceFile(configPath, next);

  if (restart) {
    io.restart();
  }

  return { url: cloud.url, server: cloud.server, interval: cloud.interval, mode: cloud.mode };
}

/**
 * Disconnect the agent from its control plane: remove the [cloud] section,
 * then restart the agent. Returns false when there was no section, and then
 * changes nothing.
 */
export function disconnectCloud(
  configPath: string,
  io: CloudConfigIo = nodeCloudConfigIo,
  restart = true,
): boolean {
  if (!io.exists(configPath)) {
    throw new Error(`${configPath} does not exist`);
  }

  const text = io.readFile(configPath);

  if (!currentCloud(text, configPath)) {
    return false;
  }

  const next = removeCloudSection(text);

  if (currentCloud(next, configPath) || !sameOutsideCloud(text, next, configPath)) {
    throw new Error(`could not remove the [cloud] section of ${configPath}`);
  }

  io.replaceFile(configPath, next);

  if (restart) {
    io.restart();
  }

  return true;
}
