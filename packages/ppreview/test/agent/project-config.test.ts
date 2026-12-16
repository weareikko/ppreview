import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadProjectConfig,
  shouldNeverStop,
  getIdleTimeoutMs,
  createProjectConfigReader,
} from "../../src/agent/utils/project-config.js";

const TEST_DIR = "/tmp/ppreview-test-project";

describe("loadProjectConfig", () => {
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, ".ddev"), { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("returns empty config when file doesn't exist", () => {
    const config = loadProjectConfig(TEST_DIR);
    expect(config).toEqual({});
  });

  it("loads auth_policy from config file", () => {
    writeFileSync(
      join(TEST_DIR, ".ddev", "config.ppreview.yaml"),
      "auth_policy: allow\n",
    );
    const config = loadProjectConfig(TEST_DIR);
    expect(config.auth_policy).toBe("allow");
  });

  it("loads idle_timeout from config file", () => {
    writeFileSync(
      join(TEST_DIR, ".ddev", "config.ppreview.yaml"),
      "idle_timeout: 2h\n",
    );
    const config = loadProjectConfig(TEST_DIR);
    expect(config.idle_timeout).toBe("2h");
  });

  it("loads both settings from config file", () => {
    writeFileSync(
      join(TEST_DIR, ".ddev", "config.ppreview.yaml"),
      `# ppreview settings
auth_policy: basic
idle_timeout: never
`,
    );
    const config = loadProjectConfig(TEST_DIR);
    expect(config.auth_policy).toBe("basic");
    expect(config.idle_timeout).toBe("never");
  });

  it("validates auth_policy values", () => {
    writeFileSync(
      join(TEST_DIR, ".ddev", "config.ppreview.yaml"),
      "auth_policy: invalid\n",
    );
    const config = loadProjectConfig(TEST_DIR);
    expect(config.auth_policy).toBeUndefined();
  });

  it("accepts all valid auth_policy values", () => {
    for (const policy of ["allow", "deny", "basic", "token"]) {
      writeFileSync(
        join(TEST_DIR, ".ddev", "config.ppreview.yaml"),
        `auth_policy: ${policy}\n`,
      );
      const config = loadProjectConfig(TEST_DIR);
      expect(config.auth_policy).toBe(policy);
    }
  });

  it("handles quoted values", () => {
    writeFileSync(
      join(TEST_DIR, ".ddev", "config.ppreview.yaml"),
      `auth_policy: "allow"
idle_timeout: '4h'
`,
    );
    const config = loadProjectConfig(TEST_DIR);
    expect(config.auth_policy).toBe("allow");
    expect(config.idle_timeout).toBe("4h");
  });

  it("ignores comments and empty lines", () => {
    writeFileSync(
      join(TEST_DIR, ".ddev", "config.ppreview.yaml"),
      `# This is a comment
auth_policy: allow

# Another comment
idle_timeout: 1h
`,
    );
    const config = loadProjectConfig(TEST_DIR);
    expect(config.auth_policy).toBe("allow");
    expect(config.idle_timeout).toBe("1h");
  });
});

describe("shouldNeverStop", () => {
  it("returns true for 'never'", () => {
    expect(shouldNeverStop({ idle_timeout: "never" })).toBe(true);
    expect(shouldNeverStop({ idle_timeout: "NEVER" })).toBe(true);
    expect(shouldNeverStop({ idle_timeout: "Never" })).toBe(true);
  });

  it("returns false for other values", () => {
    expect(shouldNeverStop({ idle_timeout: "30m" })).toBe(false);
    expect(shouldNeverStop({ idle_timeout: "4h" })).toBe(false);
    expect(shouldNeverStop({})).toBe(false);
  });
});

describe("getIdleTimeoutMs", () => {
  it("returns undefined when not set", () => {
    expect(getIdleTimeoutMs({})).toBeUndefined();
  });

  it("returns undefined for 'never'", () => {
    expect(getIdleTimeoutMs({ idle_timeout: "never" })).toBeUndefined();
  });

  it("parses minutes", () => {
    expect(getIdleTimeoutMs({ idle_timeout: "30m" })).toBe(30 * 60 * 1000);
  });

  it("parses hours", () => {
    expect(getIdleTimeoutMs({ idle_timeout: "4h" })).toBe(4 * 60 * 60 * 1000);
  });

  it("parses combined durations", () => {
    expect(getIdleTimeoutMs({ idle_timeout: "1h30m" })).toBe(90 * 60 * 1000);
  });

  it("parses seconds", () => {
    expect(getIdleTimeoutMs({ idle_timeout: "45s" })).toBe(45 * 1000);
  });
});

describe("createProjectConfigReader", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ppreview-config-reader-"));
    mkdirSync(join(dir, ".ddev"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (content: string, mtime: number) => {
    const path = join(dir, ".ddev", "config.ppreview.yaml");
    writeFileSync(path, content);
    utimesSync(path, mtime, mtime);
  };

  it("returns undefined for an unknown project or a project without config", () => {
    const reader = createProjectConfigReader((name) => (name === "app" ? dir : undefined));
    expect(reader.get("other")).toBeUndefined();
    expect(reader.get("app")).toBeUndefined();
  });

  it("reads a config that a deploy adds or changes after the first lookup", () => {
    const reader = createProjectConfigReader(() => dir);
    expect(reader.get("app")).toBeUndefined();

    write("auth_policy: allow\n", 1_000);
    expect(reader.get("app")).toEqual({ auth_policy: "allow" });

    write("auth_policy: allow\nidle_timeout: never\n", 2_000);
    expect(reader.get("app")).toEqual({ auth_policy: "allow", idle_timeout: "never" });
  });

  it("forgets a config whose file is removed", () => {
    const reader = createProjectConfigReader(() => dir);
    write("auth_policy: allow\n", 1_000);
    expect(reader.get("app")).toBeDefined();

    rmSync(join(dir, ".ddev", "config.ppreview.yaml"));
    expect(reader.get("app")).toBeUndefined();
  });
});
