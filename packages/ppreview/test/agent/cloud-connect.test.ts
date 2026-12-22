import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import {
  buildCloudSection,
  connectCloud,
  disconnectCloud,
  removeCloudSection,
  replaceFileAtomically,
  setCloudSection,
  type CloudConfigIo,
} from "../../src/agent/setup/cloud.js";
import { buildCloudSection as buildMigrationSection } from "../../src/agent/setup/migrations/0028__cloud_reporter_to_agent.js";
import { loadConfig, validateConfig } from "../../src/agent/utils/config.js";

const PATH = "/etc/ppreview/config.toml";

const CONFIG = `# ppreview agent configuration
tld = "preview.example.com"
projects_dir = "/home/ddev/www"

# Authentication
[auth]
default_policy = "basic" # keep this comment
allowed_ips = [
  "203.0.113.0/24",
]

[[auth.rules]]
match = "*.public.*"
policy = "allow"
`;

const OPTIONS = { url: "https://cloud.example.com", token: "secret-token", server: "server-a" };

function fakeIo(files: Record<string, string>): CloudConfigIo & { files: Record<string, string>; restarts: number; writes: number } {
  const io = {
    files,
    restarts: 0,
    writes: 0,
    exists: (path: string) => path in io.files,
    readFile: (path: string) => io.files[path]!,
    replaceFile: (path: string, content: string) => {
      io.writes++;
      io.files[path] = content;
    },
    restart: () => {
      io.restarts++;
    },
  };
  return io;
}

const cloudOf = (text: string) => (parse(text) as { cloud?: Record<string, unknown> }).cloud;

describe("setCloudSection and removeCloudSection", () => {
  it("adds a section at the end and keeps every other line, comments included", () => {
    const next = setCloudSection(CONFIG, { ...OPTIONS, mode: "dry-run" });
    expect(next.startsWith(CONFIG)).toBe(true);
    expect(cloudOf(next)).toEqual({ ...OPTIONS, mode: "dry-run" });
  });

  it("replaces a section in the middle of the file, with its comment", () => {
    const text = `tld = "preview.example.com"\n\n${buildCloudSection({ ...OPTIONS, mode: "execute" })}\n[backup]\nretain_days = 7\n`;
    const next = setCloudSection(text, { ...OPTIONS, server: "server-b", mode: "dry-run" });
    expect(cloudOf(next)).toEqual({ ...OPTIONS, server: "server-b", mode: "dry-run" });
    expect((parse(next) as { backup: unknown }).backup).toEqual({ retain_days: 7 });
    expect(next.match(/\[cloud\]/g)).toHaveLength(1);
    expect(next.match(/# Report to a control plane/g)).toHaveLength(1);
  });

  it("removes the section, its sub-tables and the comment of migration 0028, and nothing else", () => {
    const text = `${CONFIG}${buildMigrationSection({ ...OPTIONS, mode: "execute" })}\n[cloud.extra]\nx = 1\n`;
    const next = removeCloudSection(text);
    expect(next).toBe(CONFIG);
    expect(next).not.toContain("control plane");
  });

  it("keeps a comment of the operator above the section", () => {
    const text = `tld = "x"\n\n# my own note\n[cloud]\nurl = "u"\n`;
    expect(removeCloudSection(text)).toBe(`tld = "x"\n\n# my own note\n`);
  });

  it("writes the interval only when it is not the default", () => {
    expect(buildCloudSection({ ...OPTIONS, mode: "dry-run", interval: 10 })).not.toContain("interval");
    expect(cloudOf(buildCloudSection({ ...OPTIONS, mode: "dry-run", interval: 30 }))?.interval).toBe(30);
  });
});

describe("connectCloud", () => {
  it("writes [cloud] with a dry run by default, then restarts the agent", () => {
    const io = fakeIo({ [PATH]: CONFIG });

    const shown = connectCloud(OPTIONS, PATH, io);

    expect(cloudOf(io.files[PATH]!)).toEqual({ ...OPTIONS, mode: "dry-run" });
    expect(io.restarts).toBe(1);
    expect(shown).toEqual({ url: OPTIONS.url, server: "server-a", interval: 10, mode: "dry-run" });
    expect(JSON.stringify(shown)).not.toContain("secret-token");
  });

  it("keeps the mode and the interval of an existing section, unless a mode is given", () => {
    const io = fakeIo({ [PATH]: setCloudSection(CONFIG, { ...OPTIONS, token: "old", mode: "execute", interval: 30 }) });

    connectCloud({ ...OPTIONS, token: "new" }, PATH, io);
    expect(cloudOf(io.files[PATH]!)).toEqual({ ...OPTIONS, token: "new", mode: "execute", interval: 30 });

    connectCloud({ ...OPTIONS, mode: "read-only" }, PATH, io);
    expect(cloudOf(io.files[PATH]!)?.mode).toBe("read-only");
  });

  it("writes a config that the agent loads and accepts", () => {
    const dir = mkdtempSync(join(tmpdir(), "ppreview-connect-"));
    try {
      const path = join(dir, "config.toml");
      writeFileSync(path, CONFIG);
      connectCloud({ ...OPTIONS, mode: "execute" }, path, { ...fakeIo({}), exists: () => true, readFile: (p) => readFileSync(p, "utf-8"), replaceFile: replaceFileAtomically });
      const config = loadConfig(path);
      expect(validateConfig(config)).toEqual([]);
      expect(config.cloud).toEqual({ ...OPTIONS, interval: 10, mode: "execute" });
      expect(config.auth.allowedIps).toEqual(["203.0.113.0/24"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses bad values as the agent does, and changes nothing", () => {
    const io = fakeIo({ [PATH]: CONFIG });

    expect(() => connectCloud({ ...OPTIONS, url: "http://cloud.example.com" }, PATH, io)).toThrow("cloud.url must use https");
    expect(() => connectCloud({ ...OPTIONS, token: "" }, PATH, io)).toThrow("cloud.token is required");
    expect(() => connectCloud({ ...OPTIONS, server: "" }, PATH, io)).toThrow("cloud.server is required");
    expect(() => connectCloud({ ...OPTIONS, mode: "root" }, PATH, io)).toThrow("cloud.mode must be one of");
    expect(io.writes).toBe(0);
    expect(io.restarts).toBe(0);
  });

  it("escapes the values", () => {
    const io = fakeIo({ [PATH]: CONFIG });
    connectCloud({ ...OPTIONS, token: 'a"b\\c\nd', server: "server-a" }, PATH, io);
    expect(cloudOf(io.files[PATH]!)?.token).toBe('a"b\\c\nd');
  });

  it("refuses a missing or broken config", () => {
    expect(() => connectCloud(OPTIONS, PATH, fakeIo({}))).toThrow("does not exist: set the server up first");
    expect(() => connectCloud(OPTIONS, PATH, fakeIo({ [PATH]: "tld = " }))).toThrow("is not valid TOML");
  });

  it("does not restart with restart off", () => {
    const io = fakeIo({ [PATH]: CONFIG });
    connectCloud(OPTIONS, PATH, io, false);
    expect(io.writes).toBe(1);
    expect(io.restarts).toBe(0);
  });
});

describe("disconnectCloud", () => {
  it("removes the section and restarts the agent", () => {
    const io = fakeIo({ [PATH]: setCloudSection(CONFIG, { ...OPTIONS, mode: "execute" }) });

    expect(disconnectCloud(PATH, io)).toBe(true);
    expect(io.files[PATH]).toBe(CONFIG);
    expect(io.restarts).toBe(1);
  });

  it("changes nothing without a section", () => {
    const io = fakeIo({ [PATH]: CONFIG });

    expect(disconnectCloud(PATH, io)).toBe(false);
    expect(io.writes).toBe(0);
    expect(io.restarts).toBe(0);
  });
});

describe("replaceFileAtomically", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ppreview-atomic-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("replaces the content, keeps the mode, drops any permission of others, and leaves no file behind", () => {
    const path = join(dir, "config.toml");
    writeFileSync(path, "old");
    chmodSync(path, 0o644);

    replaceFileAtomically(path, "new");

    expect(readFileSync(path, "utf-8")).toBe("new");
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir)).toEqual(["config.toml"]);
  });
});
