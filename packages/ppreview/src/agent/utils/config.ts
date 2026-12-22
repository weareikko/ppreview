import { readFileSync, existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { parse } from "smol-toml";
import { DEFAULT_MODE, isServerMode, SERVER_MODES, type ServerMode } from "@ppreview/protocol";
import type { AgentConfig, AuthConfig, AuthRule, BackupConfig, CloudConfig, TlsConfig } from "../types.js";
import { isInside } from "./paths.js";

const DEFAULT_CONFIG_PATHS = [
  "/etc/ppreview/config.toml",
  "./config.toml",
  "./ppreview.toml",
];

const DEFAULT_CONFIG: AgentConfig = {
  tld: "",
  port: 9876,
  dbPath: "/var/lib/ppreview/db.sqlite",
  projectListPath: "/home/ddev/.ddev/project_list.yaml",
  projectsDir: "/home/ddev/www",
  idleTimeout: "30m",
  idleCheckInterval: "5m",
  maxRunningProjects: 0,
  auth: {
    defaultPolicy: "basic",
    allowedIps: [],
    tokens: [],
    basicAuth: [],
    rules: [],
    trustedProxyHops: 1,
  },
  tls: {
    dnsEnv: {},
  },
  backup: {
    dir: "/var/backups/ppreview",
    retainDays: 14,
  },
};

/**
 * Parse a duration string (e.g., "30m", "1h", "2h30m") to milliseconds
 */
export function parseDuration(duration: string): number {
  const regex = /(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/;
  const match = duration.match(regex);
  if (!match) return 0;

  const hours = parseInt(match[1] ?? "0", 10);
  const minutes = parseInt(match[2] ?? "0", 10);
  const seconds = parseInt(match[3] ?? "0", 10);

  return (hours * 3600 + minutes * 60 + seconds) * 1000;
}

/** Duration suffixes accepted in a timeout, in milliseconds. */
const TIMEOUT_UNITS: Record<string, number> = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000 };

/**
 * Parse a command-line timeout such as "10m", "90s" or "1h"; a bare number
 * is minutes. The grammar is the one of `ppreview --timeout`, which the CLI
 * passes on as is. Returns undefined for anything else, or for zero.
 */
export function parseTimeout(value: string): number | undefined {
  const match = /^(\d+)([smh])?$/.exec(value.trim());

  if (!match || Number(match[1]) <= 0) {
    return undefined;
  }

  return Number(match[1]) * TIMEOUT_UNITS[match[2] ?? "m"]!;
}

/**
 * Load configuration from TOML file
 */
export function loadConfig(configPath?: string): AgentConfig {
  // Find config file
  let path = configPath;
  if (!path) {
    path = DEFAULT_CONFIG_PATHS.find((p) => existsSync(p));
  }

  if (!path || !existsSync(path)) {
    console.warn("No config file found, using defaults");
    return DEFAULT_CONFIG;
  }

  const content = readFileSync(path, "utf-8");
  const parsed = parse(content) as Record<string, unknown>;

  // Merge with defaults
  const auth = mergeAuthConfig(parsed.auth as Record<string, unknown>);
  const tls = mergeTlsConfig(parsed.tls as Record<string, unknown>);
  const backup = mergeBackupConfig(parsed.backup as Record<string, unknown>);
  const cloud = readCloudConfig(parsed.cloud);

  return {
    tld: (parsed.tld as string) ?? DEFAULT_CONFIG.tld,
    port: (parsed.port as number) ?? DEFAULT_CONFIG.port,
    dbPath: (parsed.db_path as string) ?? DEFAULT_CONFIG.dbPath,
    projectListPath:
      (parsed.project_list_path as string) ?? DEFAULT_CONFIG.projectListPath,
    projectsDir: (parsed.projects_dir as string) ?? DEFAULT_CONFIG.projectsDir,
    idleTimeout:
      (parsed.idle_timeout as string) ?? DEFAULT_CONFIG.idleTimeout,
    idleCheckInterval:
      (parsed.idle_check_interval as string) ??
      DEFAULT_CONFIG.idleCheckInterval,
    maxRunningProjects:
      (parsed.max_running_projects as number) ??
      DEFAULT_CONFIG.maxRunningProjects,
    auth,
    tls,
    backup,
    ...(cloud ? { cloud } : {}),
  };
}

/** Seconds between reports when `[cloud] interval` is not set. */
export const DEFAULT_CLOUD_INTERVAL = 10;

/** Fewest seconds between two reports. */
export const MIN_CLOUD_INTERVAL = 5;

/**
 * Read the [cloud] section, or undefined without one: the report task runs
 * only when it exists. Values are kept as read, and validateConfig reports a
 * bad one rather than the agent reporting with a default.
 */
export function readCloudConfig(raw: unknown): CloudConfig | undefined {
  if (raw === undefined) return undefined;

  const section = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  return {
    url: section.url as string,
    token: section.token as string,
    server: section.server as string,
    interval: (section.interval as number | undefined) ?? DEFAULT_CLOUD_INTERVAL,
    mode: (section.mode as ServerMode | undefined) ?? DEFAULT_MODE,
  };
}

/** Whether a host name is this machine, where plain HTTP stays local. */
function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Check the [cloud] section. The token travels in each report, so the URL
 * must be HTTPS, except on this machine.
 */
export function validateCloudConfig(cloud: CloudConfig | undefined): string[] {
  if (!cloud) return [];

  const errors: string[] = [];
  let url: URL | undefined;

  try {
    url = typeof cloud.url === "string" ? new URL(cloud.url) : undefined;
  } catch {
    // Reported below
  }

  if (!url) {
    errors.push("cloud.url must be a URL, e.g. https://cloud.example.com");
  } else if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    errors.push("cloud.url must use https (http only for localhost)");
  }

  if (typeof cloud.token !== "string" || cloud.token.trim() === "") {
    errors.push("cloud.token is required");
  }

  if (typeof cloud.server !== "string" || cloud.server.trim() === "") {
    errors.push("cloud.server is required: the name of this server in the control plane");
  }

  if (typeof cloud.interval !== "number" || !Number.isFinite(cloud.interval) || cloud.interval < MIN_CLOUD_INTERVAL) {
    errors.push(`cloud.interval must be a number of seconds, ${MIN_CLOUD_INTERVAL} or more`);
  }

  if (!isServerMode(cloud.mode)) {
    errors.push(`cloud.mode must be one of ${SERVER_MODES.map((mode) => `"${mode}"`).join(", ")}`);
  }

  return errors;
}

/**
 * Read the [backup] section. validateConfig reports a bad value.
 */
function mergeBackupConfig(raw?: Record<string, unknown>): BackupConfig {
  if (!raw) return DEFAULT_CONFIG.backup;

  return {
    dir: (raw.dir as string | undefined) ?? DEFAULT_CONFIG.backup.dir,
    retainDays:
      (raw.retain_days as number | undefined) ?? DEFAULT_CONFIG.backup.retainDays,
  };
}

/**
 * Read the [tls] section.
 *
 * `dns_env` holds provider credentials, so its values are taken as-is and
 * only checked for being strings — validateConfig reports the rest.
 */
function mergeTlsConfig(raw?: Record<string, unknown>): TlsConfig {
  if (!raw) return DEFAULT_CONFIG.tls;

  const env = (raw.dns_env as Record<string, unknown> | undefined) ?? {};
  const dnsEnv: Record<string, string> = {};

  for (const [key, value] of Object.entries(env)) {
    // Kept as read: a number or a boolean here is a config mistake, and
    // validateConfig says so rather than coercing it into a credential
    dnsEnv[key] = value as string;
  }

  return {
    dnsProvider: (raw.dns_provider as string | undefined) || undefined,
    caServer: (raw.ca_server as string | undefined) || undefined,
    dnsEnv,
    // Kept as read: validateConfig reports a value that is not a list of
    // domain names
    ...(raw.domains !== undefined ? { domains: raw.domains as string[] } : {}),
  };
}

/**
 * Parse basic_auth entries from TOML.
 * Accepts either plain strings ("user:pass") or objects ({username, password}).
 */
function parseBasicAuthEntries(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.map((entry) => {
    if (typeof entry === "string") return entry;
    if (typeof entry === "object" && entry !== null) {
      const { username, password } = entry as Record<string, unknown>;
      return `${username}:${password}`;
    }
    return String(entry);
  });
}

function mergeAuthConfig(raw?: Record<string, unknown>): AuthConfig {
  if (!raw) return DEFAULT_CONFIG.auth;

  const rules = (raw.rules as Array<Record<string, unknown>>) ?? [];

  return {
    defaultPolicy:
      (raw.default_policy as AuthConfig["defaultPolicy"]) ??
      DEFAULT_CONFIG.auth.defaultPolicy,
    allowedIps:
      (raw.allowed_ips as string[]) ?? DEFAULT_CONFIG.auth.allowedIps,
    tokens: (raw.tokens as string[]) ?? DEFAULT_CONFIG.auth.tokens,
    basicAuth: parseBasicAuthEntries(raw.basic_auth) ?? DEFAULT_CONFIG.auth.basicAuth,
    rules: rules.map(
      (r): AuthRule => ({
        match: r.match as string,
        policy: r.policy as AuthRule["policy"],
        tokens: r.tokens as string[] | undefined,
        allowedIps: r.allowed_ips as string[] | undefined,
      }),
    ),
    trustedProxyHops: parseTrustedProxyHops(raw.trusted_proxy_hops),
  };
}

/**
 * Parse trusted_proxy_hops, ignoring values that cannot be a hop count.
 *
 * A bad value falls back to the default rather than 0, because 0 would read
 * the socket peer — always the proxy — and quietly stop the IP allowlist and
 * per-hostname IP rules from ever matching.
 */
function parseTrustedProxyHops(raw: unknown): number {
  const hops = typeof raw === "number" ? raw : Number(raw);

  if (!Number.isInteger(hops) || hops < 1) {
    return DEFAULT_CONFIG.auth.trustedProxyHops;
  }

  return hops;
}

/** A domain name: labels of letters, digits and hyphens, at least two. */
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Check `tls.domains`: a list of domain names, without `*.` (the agent adds
 * the wildcard), and only with a DNS provider, which is what issues them.
 */
function validateTlsDomains(config: AgentConfig): string[] {
  const domains: unknown = config.tls.domains;

  if (domains === undefined) {
    return [];
  }

  if (!Array.isArray(domains)) {
    return ["tls.domains must be a list of domain names"];
  }

  const errors: string[] = [];

  for (const domain of domains) {
    if (typeof domain !== "string") {
      errors.push("tls.domains must be a list of domain names");
    } else if (domain.startsWith("*.")) {
      errors.push(`tls.domains: write "${domain.slice(2)}" instead of "${domain}", the wildcard is added for you`);
    } else if (!DOMAIN.test(domain)) {
      errors.push(`tls.domains: "${domain}" is not a lower-case domain name`);
    }
  }

  if (domains.length > 0 && !config.tls.dnsProvider) {
    errors.push("tls.domains needs tls.dns_provider: only a DNS-01 challenge can issue a wildcard certificate");
  }

  return errors;
}

/**
 * Validate configuration
 */
export function validateConfig(config: AgentConfig): string[] {
  const errors: string[] = [];

  if (!config.tld) {
    errors.push("tld is required");
  }

  if (config.port < 1 || config.port > 65535) {
    errors.push("port must be between 1 and 65535");
  }

  if (
    !Number.isInteger(config.maxRunningProjects) ||
    config.maxRunningProjects < 0
  ) {
    errors.push("max_running_projects must be a whole number, 0 or more");
  }

  if (
    config.auth.defaultPolicy !== "allow" &&
    config.auth.defaultPolicy !== "deny" &&
    config.auth.defaultPolicy !== "basic" &&
    config.auth.defaultPolicy !== "token"
  ) {
    errors.push('auth.default_policy must be "allow", "deny", "basic", or "token"');
  }

  for (const [key, value] of Object.entries(config.tls.dnsEnv)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      errors.push(`tls.dns_env key "${key}" is not a valid environment variable name`);
    }

    if (typeof value !== "string") {
      errors.push(`tls.dns_env.${key} must be a string`);
    }
  }

  errors.push(...validateTlsDomains(config));

  if (typeof config.backup.dir !== "string" || !isAbsolute(config.backup.dir)) {
    errors.push("backup.dir must be an absolute path");
  } else {
    // ppreview agent destroy removes the project directories: a backup in
    // one of them would be removed right after it is written
    const backupDir = resolve(config.backup.dir);
    const projectsDir = resolve(config.projectsDir);

    if (backupDir === projectsDir || isInside(projectsDir, backupDir) || isInside(backupDir, projectsDir)) {
      errors.push("backup.dir must not be projects_dir, be inside it or contain it");
    }
  }

  // 0 would remove each backup as soon as the sweep sees it
  if (!Number.isInteger(config.backup.retainDays) || config.backup.retainDays < 1) {
    errors.push("backup.retain_days must be a whole number of 1 or more");
  }

  errors.push(...validateCloudConfig(config.cloud));

  return errors;
}
