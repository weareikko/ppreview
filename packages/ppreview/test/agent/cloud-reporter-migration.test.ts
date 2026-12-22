import { beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "smol-toml";
import { ALL_MIGRATIONS } from "../../src/agent/setup/migrations/index.js";
import {
  AGENT_CONFIG,
  buildCloudSection,
  environmentFileOf,
  parseEnvFile,
  runCloudReporterMigration,
} from "../../src/agent/setup/migrations/0028__cloud_reporter_to_agent.js";
import { loadConfig, validateConfig } from "../../src/agent/utils/config.js";
import { createFakeIo } from "./helpers/fake-io.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UNIT = "/etc/systemd/system/ppreview-reporter.service";
const LEGACY_UNIT = "/etc/systemd/system/trafic-reporter.service";
const ENV_FILE = "/home/ddev/ppreview-reporter/reporter.env";

const unit = (envFile = ENV_FILE) => `[Service]
User=ddev
EnvironmentFile=${envFile}
ExecStart=/usr/bin/node /home/ddev/ppreview-reporter/src/cli.ts --server \${SERVER_NAME}
`;

const CONFIG = `tld = "preview.example.com"
projects_dir = "/home/ddev/www"

[auth]
default_policy = "basic"
`;

const ENV = `CLOUD_URL=https://cloud.example.com
CLOUD_TOKEN="secret-token"
SERVER_NAME=server-a
PREVIEW_TLD=preview.example.com
REPORTER_MODE=execute
`;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("migration 0028__cloud_reporter_to_agent", () => {
  it("is registered after 0027", () => {
    const ids = ALL_MIGRATIONS.map((m) => m.id);
    expect(ids.indexOf("0028__cloud_reporter_to_agent")).toBe(ids.indexOf("0027__router_healthcheck") + 1);
  });

  it("changes nothing on a server without the reporter", () => {
    const io = createFakeIo({ files: { [AGENT_CONFIG]: CONFIG } });

    runCloudReporterMigration(io);

    expect(io.writes.size).toBe(0);
    expect(io.commands).toEqual([]);
  });

  it("moves the settings of the reporter to [cloud], then removes the service and its files", () => {
    const io = createFakeIo({
      files: { [AGENT_CONFIG]: CONFIG, [UNIT]: unit(), [ENV_FILE]: ENV, "/home/ddev/ppreview-reporter": "" },
    });

    runCloudReporterMigration(io);

    const written = io.written(AGENT_CONFIG);
    expect(written.startsWith(CONFIG)).toBe(true);
    expect((parse(written) as { cloud: unknown }).cloud).toEqual({
      url: "https://cloud.example.com",
      token: "secret-token",
      server: "server-a",
      mode: "execute",
    });
    // The rest of the config is kept
    expect((parse(written) as { auth: unknown }).auth).toEqual({ default_policy: "basic" });

    expect(io.commands).toEqual([
      "systemctl disable --now ppreview-reporter.service",
      `rm -rf '${UNIT}' '${UNIT}.d'`,
      "systemctl daemon-reload",
      "systemctl reset-failed ppreview-reporter.service",
      "rm -rf '/home/ddev/ppreview-reporter'",
    ]);
  });

  it("writes a section that the agent accepts", () => {
    const dir = mkdtempSync(join(tmpdir(), "ppreview-0028-"));
    try {
      const io = createFakeIo({ files: { [AGENT_CONFIG]: CONFIG, [UNIT]: unit(), [ENV_FILE]: ENV } });
      runCloudReporterMigration(io);
      const path = join(dir, "config.toml");
      writeFileSync(path, io.written(AGENT_CONFIG));

      const config = loadConfig(path);

      expect(validateConfig(config)).toEqual([]);
      expect(config.cloud).toEqual({ url: "https://cloud.example.com", token: "secret-token", server: "server-a", interval: 10, mode: "execute" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caps a reporter without REPORTER_MODE at a dry run", () => {
    const io = createFakeIo({
      files: { [AGENT_CONFIG]: CONFIG, [UNIT]: unit(), [ENV_FILE]: ENV.replace("REPORTER_MODE=execute\n", "") },
    });

    runCloudReporterMigration(io);

    expect((parse(io.written(AGENT_CONFIG)) as { cloud: { mode: string } }).cloud.mode).toBe("dry-run");
  });

  it("keeps a [cloud] section that exists, and still removes the service", () => {
    const config = `${CONFIG}\n[cloud]\nurl = "https://other.example.com"\ntoken = "t"\nserver = "server-b"\n`;
    const io = createFakeIo({ files: { [AGENT_CONFIG]: config, [UNIT]: unit(), [ENV_FILE]: ENV } });

    runCloudReporterMigration(io);

    expect(io.writes.size).toBe(0);
    expect(io.ran("systemctl disable --now ppreview-reporter.service")).toBe(true);
  });

  it("keeps the reporter when its settings are incomplete or would stop the agent", () => {
    for (const env of [ENV.replace("CLOUD_TOKEN", "#CLOUD_TOKEN"), ENV.replace("https://", "http://"), ENV.replace("execute", "root")]) {
      const io = createFakeIo({ files: { [AGENT_CONFIG]: CONFIG, [UNIT]: unit(), [ENV_FILE]: env } });

      runCloudReporterMigration(io);

      expect(io.writes.size).toBe(0);
      expect(io.commands).toEqual([]);
    }
  });

  it("keeps the reporter without its environment file or without an agent config", () => {
    for (const files of [{ [AGENT_CONFIG]: CONFIG, [UNIT]: unit() }, { [UNIT]: unit(), [ENV_FILE]: ENV }]) {
      const io = createFakeIo({ files });

      runCloudReporterMigration(io);

      expect(io.writes.size).toBe(0);
      expect(io.commands).toEqual([]);
    }
  });

  it("moves a reporter installed under the former name", () => {
    const envFile = "/home/ddev/trafic-reporter/reporter.env";
    const io = createFakeIo({
      files: { [AGENT_CONFIG]: CONFIG, [LEGACY_UNIT]: unit(`-${envFile}`), [envFile]: ENV, "/home/ddev/trafic-reporter": "" },
    });

    runCloudReporterMigration(io);

    expect(io.written(AGENT_CONFIG)).toContain('server = "server-a"');
    expect(io.ran("systemctl disable --now trafic-reporter.service")).toBe(true);
    expect(io.ran("rm -rf '/home/ddev/trafic-reporter'")).toBe(true);
  });

  it("never removes a directory that is not the reporter's", () => {
    const envFile = "/home/ddev/reporter.env";
    const io = createFakeIo({ files: { [AGENT_CONFIG]: CONFIG, [UNIT]: unit(envFile), [envFile]: ENV, "/home/ddev": "" } });

    runCloudReporterMigration(io);

    expect(io.ran("systemctl disable --now ppreview-reporter.service")).toBe(true);
    expect(io.commands.filter((command) => command.startsWith("rm -rf"))).toEqual([`rm -rf '${UNIT}' '${UNIT}.d'`]);
  });
});

describe("parseEnvFile", () => {
  it("reads KEY=VALUE lines as systemd does", () => {
    expect(parseEnvFile('# comment\n; other\nA=1\nB = "two words"\nC=\'3\'\nexport D=4\nnot a line\n')).toEqual({
      A: "1",
      B: "two words",
      C: "3",
      D: "4",
    });
  });
});

describe("environmentFileOf", () => {
  it("reads the EnvironmentFile of a unit, with or without its - prefix", () => {
    expect(environmentFileOf(unit())).toBe(ENV_FILE);
    expect(environmentFileOf(unit("-/etc/reporter.env"))).toBe("/etc/reporter.env");
    expect(environmentFileOf("[Service]\n")).toBeUndefined();
  });
});

describe("buildCloudSection", () => {
  it("escapes the values", () => {
    const section = buildCloudSection({ url: "https://cloud.example.com", token: 'a"b\\c', server: "s", mode: "dry-run" });
    expect((parse(section) as { cloud: { token: string } }).cloud.token).toBe('a"b\\c');
  });
});
