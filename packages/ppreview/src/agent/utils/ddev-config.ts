import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Read the hostnames of a DDEV project from its `.ddev/config*.yaml` files.
 *
 * The agent does not depend on a YAML library: smol-toml is its only runtime
 * dependency. DDEV's config files are YAML of any shape, but the agent needs
 * only a few top-level keys, so this reads those and skips the rest. It is not
 * a YAML parser.
 */

/** A top-level value: a scalar, a list of scalars, or null. */
export type TopLevelValue = string | string[] | null;

/** A key at column 0, e.g. `name: my-app` or `additional_hostnames:`. */
const KEY_LINE = /^([A-Za-z_][\w-]*)\s*:(?:\s+(.*))?$/;

/** A block list item, e.g. `  - foo` or `- foo`. */
const ITEM_LINE = /^\s*-(?:\s+(.*))?$/;

/**
 * Remove a comment at the end of a value: ` #` outside quotes.
 */
function stripComment(value: string): string {
  let quote: string | null = null;

  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;

    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#" && (i === 0 || /\s/.test(value[i - 1]!))) {
      return value.slice(0, i).trim();
    }
  }

  return value.trim();
}

/** Read one scalar: quotes removed, `~` and `null` read as null. */
export function readScalar(raw: string): string | null {
  const value = raw.trim();

  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }

  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }

  if (value === "" || value === "~" || value === "null" || value === "Null" || value === "NULL") {
    return null;
  }

  return value;
}

/** Split the inside of a flow list on the commas outside quotes. */
function splitFlowList(inner: string): string[] {
  const items: string[] = [];
  let quote: string | null = null;
  let current = "";

  for (const char of inner) {
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ",") {
      items.push(current);
      current = "";
      continue;
    }

    current += char;
  }

  items.push(current);

  return items.map((item) => readScalar(item)).filter((item): item is string => item !== null);
}

/**
 * Read the top-level keys of a YAML document.
 *
 * Reads scalars (`key: value`, quoted or not), flow lists (`key: [a, "b"]`,
 * also over several lines) and block lists (`key:` then `- a` lines). A key
 * whose value is a nested mapping, or anything else this does not read, is
 * left out. When a key occurs twice, the last one wins.
 */
export function readTopLevelKeys(content: string): Map<string, TopLevelValue> {
  const result = new Map<string, TopLevelValue>();
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const match = KEY_LINE.exec(lines[i]!);

    if (!match) continue;

    const key = match[1]!;
    let value = stripComment(match[2] ?? "");

    if (value.startsWith("[")) {
      // A flow list can go on over the next lines until its bracket closes
      while (!value.includes("]") && i + 1 < lines.length) {
        value += " " + stripComment(lines[++i]!);
      }

      const end = value.lastIndexOf("]");
      result.set(key, end === -1 ? null : splitFlowList(value.slice(1, end)));
      continue;
    }

    if (value !== "") {
      // A nested flow mapping is not something the agent reads
      if (!value.startsWith("{")) result.set(key, readScalar(value));
      continue;
    }

    // No value on the line: a block list, a nested mapping, or null
    const items: string[] = [];
    let mapping = false;

    while (i + 1 < lines.length) {
      const next = lines[i + 1]!;

      if (!next.trim() || next.trimStart().startsWith("#")) {
        i++;
        continue;
      }

      const item = ITEM_LINE.exec(next);

      if (item) {
        const scalar = readScalar(stripComment(item[1] ?? ""));
        if (scalar !== null) items.push(scalar);
        i++;
        continue;
      }

      if (/^\s/.test(next)) {
        // An indented line that is not a list item belongs to a mapping
        mapping = true;
        i++;
        continue;
      }

      break;
    }

    if (!mapping) {
      result.set(key, items.length > 0 ? items : null);
    }
  }

  return result;
}

/** What the agent reads from a DDEV project config. */
export interface DdevHostConfig {
  /** `name`, when a file sets it */
  name?: string;
  /** `project_tld`, when a file sets it to something other than empty */
  projectTld?: string;
  additionalHostnames: string[];
  additionalFqdns: string[];
}

/**
 * The config files DDEV reads for a project, in its order: `config.yaml`,
 * then each `config.*.y*ml` in lexicographic order (Go's `filepath.Glob`).
 * Empty when `config.yaml` does not exist: DDEV then has no project there.
 */
export function ddevConfigFiles(approot: string): string[] {
  const dir = join(approot, ".ddev");
  let names: string[];

  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }

  if (!names.includes("config.yaml")) {
    return [];
  }

  const overrides = names
    .filter((name) => /^config\..+\.y.*ml$/.test(name))
    // Byte order, as Go sorts; localeCompare would not
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return [join(dir, "config.yaml"), ...overrides.map((name) => join(dir, name))];
}

/**
 * Merge the config files in DDEV's order, the way DDEV does:
 *
 * - `config.yaml` gives the base.
 * - Each later file replaces the scalars it sets, and adds its list items to
 *   the lists (`additional_hostnames`, `additional_fqdns`).
 * - A file with `override_config: true` replaces the lists it sets instead.
 *   The keys it does not set keep their value.
 * - The lists have no duplicates at the end.
 */
export function mergeDdevConfigs(contents: string[]): DdevHostConfig {
  let name: string | null = null;
  let projectTld: string | null = null;
  let hostnames: string[] = [];
  let fqdns: string[] = [];

  contents.forEach((content, position) => {
    const keys = readTopLevelKeys(content);
    // config.yaml is the base: its own override_config changes nothing
    const replace = position === 0 || keys.get("override_config") === "true" ||
      keys.get("override_config") === "True" || keys.get("override_config") === "TRUE";

    const scalar = (key: string, current: string | null): string | null => {
      if (!keys.has(key)) return current;
      const value = keys.get(key);
      return typeof value === "string" ? value : null;
    };

    const list = (key: string, current: string[]): string[] => {
      if (!keys.has(key)) return current;
      const value = keys.get(key);
      const items = Array.isArray(value) ? value : [];
      return replace ? items : [...current, ...items];
    };

    name = scalar("name", name);
    projectTld = scalar("project_tld", projectTld);
    hostnames = list("additional_hostnames", hostnames);
    fqdns = list("additional_fqdns", fqdns);
  });

  return {
    ...(name ? { name } : {}),
    ...(projectTld ? { projectTld } : {}),
    additionalHostnames: [...new Set(hostnames)],
    additionalFqdns: [...new Set(fqdns)],
  };
}

/**
 * Read and merge the DDEV config of the project in `approot`. Undefined when
 * the project has no `.ddev/config.yaml` or a file cannot be read.
 */
export function readDdevHostConfig(approot: string): DdevHostConfig | undefined {
  const files = ddevConfigFiles(approot);

  if (files.length === 0) {
    return undefined;
  }

  try {
    return mergeDdevConfigs(files.map((path) => readFileSync(path, "utf-8")));
  } catch (error) {
    console.warn(`Could not read the DDEV config in ${approot}:`, error);
    return undefined;
  }
}

/**
 * A value that changes when a config file of the project is added, removed
 * or changed: the names, modification times and sizes of the files.
 */
export function ddevConfigFingerprint(approot: string): string {
  return ddevConfigFiles(approot)
    .map((path) => {
      const stat = statSync(path, { throwIfNoEntry: false });
      return stat ? `${path}:${stat.mtimeMs}:${stat.size}` : path;
    })
    .join("|");
}

/** One label of a hostname. */
const LABEL = "[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?";

/** A hostname, with an optional `*.` in front of it. */
const HOSTNAME = new RegExp(`^(?:\\*\\.)?${LABEL}(?:\\.${LABEL})*$`);

/** Whether `hostname` is a hostname, or `*.` and a hostname. */
export function isHostname(hostname: string): boolean {
  return hostname.length <= 253 && HOSTNAME.test(hostname);
}

/**
 * The hostnames of a project, as DDEV builds them (`GetHostnames`):
 *
 * - `<name>.<tld>`
 * - `<h>.<tld>` for each `additional_hostnames` entry `h`
 * - each `additional_fqdns` entry as it is
 *
 * `<tld>` is the project's `project_tld`, or the global one. An entry can
 * start with `*.`: it then stands for any one label in that place. Entries
 * that are not hostnames are left out.
 */
export function projectHostnames(
  listName: string,
  config: DdevHostConfig | undefined,
  globalTld: string,
): string[] {
  const tld = (config?.projectTld ?? globalTld).toLowerCase();
  const name = (config?.name ?? listName).toLowerCase();

  const hostnames = [
    `${name}.${tld}`,
    ...(config?.additionalHostnames ?? []).map((h) => `${h.toLowerCase()}.${tld}`),
    ...(config?.additionalFqdns ?? []).map((h) => h.toLowerCase()),
  ];

  return [...new Set(hostnames)].filter(isHostname);
}
