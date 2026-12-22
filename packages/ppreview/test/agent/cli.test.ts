import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf-8")) as { version: string };
/** The real user id, before a test mocks it. */
const uid = process.getuid?.();
const skill = readFileSync(new URL("../../../../skills/ppreview-agent/SKILL.md", import.meta.url), "utf-8");

describe("ppreview agent", () => {
  const argv = process.argv;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.argv = argv;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  /** Run the CLI with these arguments and return what it printed. */
  async function run(args: string[]): Promise<{ out: string[]; err: string[] }> {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // A failure must fail the test, not end the test process
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    const { runAgent } = await import("../../src/agent/cli.js");
    await runAgent(args);

    const lines = (calls: unknown[][]) => calls.map((call) => call.join(" "));
    return { out: lines(log.mock.calls), err: lines(error.mock.calls) };
  }

  it.each([["version"], ["--version"], ["-v"]])("prints the version with %s", async (arg) => {
    expect((await run([arg])).out).toEqual([pkg.version]);
  });

  it("enables dry-run mode before upgrading", async () => {
    vi.doMock("../../src/agent/setup/upgrade.js", () => ({ runUpgrade: vi.fn() }));
    const steps = await import("../../src/agent/setup/steps.js");
    const setDryRunSpy = vi.spyOn(steps, "setDryRun");

    await run(["upgrade", "--dry-run"]);

    expect(setDryRunSpy).toHaveBeenCalledWith(true);
    steps.setDryRun(false);
  });

  it.each([
    [["upgrade"], "done", undefined, { dryRun: undefined, auto: undefined }],
    [["upgrade", "--auto"], "done", undefined, { dryRun: undefined, auto: true }],
    [["upgrade", "--auto"], "locked", 0, { dryRun: undefined, auto: true }],
    [["upgrade"], "locked", 1, { dryRun: undefined, auto: undefined }],
    [["upgrade", "--auto"], "failed", 1, { dryRun: undefined, auto: true }],
  ])("runs %j, which ends %s, with exit code %s", async (args, result, code, options) => {
    const runUpgrade = vi.fn(() => result);
    vi.doMock("../../src/agent/setup/upgrade.js", () => ({ runUpgrade }));

    await run(args);

    expect(runUpgrade).toHaveBeenCalledWith(options);
    if (code === undefined) {
      expect(process.exit).not.toHaveBeenCalled();
    } else {
      expect(process.exit).toHaveBeenCalledWith(code);
    }
  });

  it("prints the skill of the agent", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const { runAgent } = await import("../../src/agent/cli.js");
    await runAgent(["skill"]);

    const out = write.mock.calls.map(([chunk]) => String(chunk)).join("");
    write.mockRestore();
    expect(out).toBe(skill);
    expect(out).toMatch(/^---\nname: ppreview-agent\n/);
  });

  it("runs from the CLI as `ppreview agent`", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    process.argv = ["node", "ppreview", "agent", "version"];

    // The CLI runs its command when it loads, and imports the agent module
    await import("../../src/cli.js");
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(pkg.version), { timeout: 10_000 });
  });

  // Root reads the config anyway, and destroy refuses to run as root
  it.skipIf(process.getuid?.() === 0)(
    "says which user to connect as when destroy cannot read the config",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "ppreview-cli-"));
      const config = join(root, "config.toml");
      writeFileSync(config, 'tld = "previews.example.com"\n');
      chmodSync(config, 0o000);

      try {
        const { err } = await run(["destroy", "app", "--config", config]);

        expect(err).toEqual([`Error: cannot read ${config} (EACCES): connect as the ddev user`]);
        expect(process.exitCode).toBe(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "fails start-project with the reason, for ppreview deploy",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "ppreview-cli-"));
      const config = join(root, "config.toml");
      writeFileSync(
        config,
        [
          'tld = "previews.example.com"',
          `db_path = "${join(root, "db.sqlite")}"`,
          `projects_dir = "${join(root, "www")}"`,
          `project_list_path = "${join(root, "project_list.yaml")}"`,
          "[backup]",
          `dir = "${join(root, "backups")}"`,
          "",
        ].join("\n"),
      );

      try {
        const { err } = await run(["start-project", "app", "--config", config]);

        expect(err).toEqual([
          `Error: ${join(root, "www", "app")} does not exist. Set projects_dir in the agent config to the directory that \`ppreview deploy\` uses`,
        ]);
        expect(process.exitCode).toBe(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("refuses --json for a command other than status", async () => {
    const { err } = await run(["version", "--json"]);

    expect(err).toEqual(["Error: --json is only for ppreview agent status, not version"]);
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  describe("status", () => {
    let root: string;
    let config: string;
    let dbPath: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "ppreview-cli-"));
      config = join(root, "config.toml");
      dbPath = join(root, "db.sqlite");
      writeFileSync(config, `tld = "previews.example.com"\ndb_path = "${dbPath}"\n`);
      vi.doMock("../../src/agent/utils/ddev.js", async (importOriginal) => ({
        ...(await importOriginal<typeof import("../../src/agent/utils/ddev.js")>()),
        listDdevProjects: () =>
          Promise.resolve([{ name: "app", status: "running", appRoot: "", httpURLs: [], httpsURLs: [], type: "php" }]),
      }));
      vi.spyOn(process, "getuid").mockReturnValue(1000);
    });

    afterEach(() => {
      vi.doUnmock("../../src/agent/utils/ddev.js");
      rmSync(root, { recursive: true, force: true });
    });

    it("prints the state as JSON", async () => {
      const db = await import("../../src/agent/utils/db.js");
      db.initDb(dbPath);
      db.setProjectStatus("app", "stopped");
      db.closeDb();

      const { out, err } = await run(["status", "--config", config, "--json"]);

      expect(err).toEqual([]);
      const status = JSON.parse(out.join("\n")) as { projects: unknown[] };
      expect(status.projects).toEqual([
        expect.objectContaining({ name: "app", dbStatus: "stopped", ddevStatus: "running", drift: true }),
      ]);
    });

    it("prints the state as a table", async () => {
      const db = await import("../../src/agent/utils/db.js");
      db.initDb(dbPath);
      db.closeDb();

      const { out } = await run(["status", "--config", config]);

      expect(out.join("\n")).toContain("1 project, 1 with drift");
    });

    it("refuses a missing database instead of creating it", async () => {
      const { err } = await run(["status", "--config", config]);

      expect(err).toEqual([`Error: ${dbPath} does not exist`]);
      expect(process.exitCode).toBe(1);
      expect(existsSync(dbPath)).toBe(false);
    });

    // The directory must belong to the user, and root fails the root check
    it.skipIf(uid === 0)("exports the state to a directory", async () => {
      vi.mocked(process.getuid).mockReturnValue(uid!);
      const db = await import("../../src/agent/utils/db.js");
      db.initDb(dbPath);
      db.closeDb();
      const dir = join(root, "export");

      const { out, err } = await run(["export", "--config", config, "--dir", dir]);

      expect(err).toEqual([]);
      expect(out[0]).toMatch(new RegExp(`^Wrote 1 project, 0 scheduled removals and 0 access logs since .+ to ${dir}$`));
      expect(existsSync(join(dir, "access-logs.ndjson"))).toBe(true);
    });

    it("requires --dir for an export", async () => {
      const { err } = await run(["export", "--config", config]);

      expect(err[0]).toBe("Error: --dir is required");
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("refuses an export with a bad --since", async () => {
      const { err } = await run(["export", "--config", config, "--dir", root, "--since", "1w"]);

      expect(err[0]).toBe('Error: invalid --since "1w". Expected a duration of 30d or less, such as 7d, 1d12h or 90m');
      expect(process.exit).toHaveBeenCalledWith(1);
    });

    it("refuses to run as root", async () => {
      vi.spyOn(process, "getuid").mockReturnValue(0);

      const { err } = await run(["status", "--config", config]);

      // process.exit is mocked, so the command goes on after the error
      expect(err[0]).toBe("Error: run ppreview agent status as the ddev user, not root");
      expect(process.exit).toHaveBeenCalledWith(1);
    });
  });

  describe("cloud", () => {
    let root: string;
    let config: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "ppreview-cli-"));
      config = join(root, "config.toml");
      writeFileSync(config, 'tld = "previews.example.com"\n');
      vi.spyOn(process, "getuid").mockReturnValue(0);
    });

    afterEach(() => {
      delete process.env.PPREVIEW_CLOUD_TOKEN;
      rmSync(root, { recursive: true, force: true });
    });

    const cloudOf = () => readFileSync(config, "utf-8");
    const connect = (): string[] => ["cloud", "connect", "--config", config, "--no-restart", "--url", "https://cloud.example.com", "--server", "server-a"];

    it("connects with a token flag, without printing the token", async () => {
      const { out, err } = await run([...connect(), "--token", "secret-token", "--mode", "execute"]);

      expect(err).toEqual([]);
      expect(cloudOf()).toContain('token = "secret-token"');
      expect(cloudOf()).toContain('mode = "execute"');
      expect(out.join("\n")).toContain("server-a on https://cloud.example.com, mode execute");
      expect(out.join("\n")).not.toContain("secret-token");
    });

    it("reads the token from PPREVIEW_CLOUD_TOKEN", async () => {
      process.env.PPREVIEW_CLOUD_TOKEN = "env-token";

      await run(connect());

      expect(cloudOf()).toContain('token = "env-token"');
    });

    it("refuses two token sources, and bad values", async () => {
      expect((await run([...connect(), "--token", "t", "--token-stdin"])).err).toEqual([
        "Error: give the token with --token or --token-stdin, not both",
      ]);
      expect((await run(connect())).err.at(-1)).toBe("Error: cloud.token is required");
      expect(process.exitCode).toBe(1);
      expect(cloudOf()).not.toContain("[cloud]");
    });

    it("disconnects", async () => {
      await run([...connect(), "--token", "t"]);

      const { out } = await run(["cloud", "disconnect", "--config", config, "--no-restart"]);

      expect(out.at(-1)).toBe(`Removed [cloud] from ${config}`);
      expect(cloudOf()).toBe('tld = "previews.example.com"\n');
      expect((await run(["cloud", "disconnect", "--config", config, "--no-restart"])).out.at(-1)).toContain("nothing to do");
    });

    it("refuses to run without root, or without an action", async () => {
      vi.spyOn(process, "getuid").mockReturnValue(1000);
      expect((await run([...connect(), "--token", "t"])).err).toEqual(["Error: run ppreview agent cloud connect as root (sudo)"]);
      expect((await run(["cloud"])).err.at(-1)).toBe("Error: use ppreview agent cloud connect or ppreview agent cloud disconnect");
      expect(process.exit).toHaveBeenCalledWith(1);
    });
  });
});
