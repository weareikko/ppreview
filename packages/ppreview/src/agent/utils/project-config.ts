import { readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Per-project ppreview configuration
 * Read from .ddev/config.ppreview.yaml
 */
export interface ProjectConfig {
  /** Auth policy override: allow | deny | basic | token */
  auth_policy?: "allow" | "deny" | "basic" | "token";
  /** Idle timeout override: "never" or duration like "30m", "4h" */
  idle_timeout?: string;
}

/**
 * Simple YAML parser for config.ppreview.yaml
 * Only supports simple key: value pairs (no nesting, no arrays)
 */
function parseSimpleYaml(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split("\n");

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip empty lines and comments
    if (!trimmed || trimmed.startsWith("#")) continue;

    const colonIndex = trimmed.indexOf(":");
    if (colonIndex === -1) continue;

    const key = trimmed.slice(0, colonIndex).trim();
    let value = trimmed.slice(colonIndex + 1).trim();

    // Remove quotes if present
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    result[key] = value;
  }

  return result;
}

/**
 * Load project-specific ppreview config from .ddev/config.ppreview.yaml
 */
export function loadProjectConfig(projectDir: string): ProjectConfig {
  const configPath = join(projectDir, ".ddev", "config.ppreview.yaml");

  if (!existsSync(configPath)) {
    return {};
  }

  try {
    const content = readFileSync(configPath, "utf-8");
    const parsed = parseSimpleYaml(content);

    const config: ProjectConfig = {};

    // Validate auth_policy
    if (parsed.auth_policy) {
      const policy = parsed.auth_policy.toLowerCase();
      if (["allow", "deny", "basic", "token"].includes(policy)) {
        config.auth_policy = policy as ProjectConfig["auth_policy"];
      }
    }

    // Validate idle_timeout
    if (parsed.idle_timeout) {
      config.idle_timeout = parsed.idle_timeout;
    }

    return config;
  } catch (error) {
    console.warn(`Failed to load project config from ${configPath}:`, error);
    return {};
  }
}

/** What the agent asks for a project's own config: undefined when it has none. */
export type ProjectConfigSource = Pick<Map<string, ProjectConfig>, "get">;

/**
 * Read the config of each project from its directory, and read the file again
 * only when its modification time or size changed.
 *
 * A deploy updates `.ddev/config.ppreview.yaml` with a git checkout, which
 * does not change DDEV's project list. A config read only when that list
 * changed kept the old settings until the agent restarted: a project made
 * public by a deploy still asked for a password. One stat per lookup is cheap
 * next to the forward auth request that asks for it.
 */
export function createProjectConfigReader(
  projectDirOf: (name: string) => string | undefined,
): ProjectConfigSource {
  const cache = new Map<string, { mtimeMs: number; size: number; config: ProjectConfig }>();

  return {
    get(name) {
      const projectDir = projectDirOf(name);
      if (!projectDir) return undefined;

      const configPath = join(projectDir, ".ddev", "config.ppreview.yaml");
      const stat = statSync(configPath, { throwIfNoEntry: false });

      if (!stat) {
        cache.delete(configPath);
        return undefined;
      }

      let entry = cache.get(configPath);

      if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
        entry = { mtimeMs: stat.mtimeMs, size: stat.size, config: loadProjectConfig(projectDir) };
        cache.set(configPath, entry);
      }

      const { config } = entry;
      return config.auth_policy || config.idle_timeout ? config : undefined;
    },
  };
}

/**
 * Check if a project should never be stopped (idle_timeout = "never")
 */
export function shouldNeverStop(config: ProjectConfig): boolean {
  return config.idle_timeout?.toLowerCase() === "never";
}

/**
 * Get idle timeout in milliseconds, or undefined to use global default
 */
export function getIdleTimeoutMs(config: ProjectConfig): number | undefined {
  if (!config.idle_timeout) return undefined;
  if (shouldNeverStop(config)) return undefined;

  // Parse duration string (e.g., "30m", "4h", "2h30m")
  const regex = /(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/;
  const match = config.idle_timeout.match(regex);
  if (!match) return undefined;

  const hours = parseInt(match[1] ?? "0", 10);
  const minutes = parseInt(match[2] ?? "0", 10);
  const seconds = parseInt(match[3] ?? "0", 10);

  const ms = (hours * 3600 + minutes * 60 + seconds) * 1000;
  return ms > 0 ? ms : undefined;
}
