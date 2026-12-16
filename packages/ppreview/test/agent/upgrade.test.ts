import { describe, it, expect, vi, beforeEach } from "vitest";
import { execSync } from "node:child_process";
import {
  aptUpstreamVersion,
  compareVersions,
  ddevVersion,
  downloadDdevImages,
  installAgentVersion,
  installDdevVersion,
  listAgentVersions,
  listDdevVersions,
  parseVersion,
  restartProject,
  runUpgrade,
  selectVersion,
  type ProjectStatuses,
  type UpgradeIo,
} from "../../src/agent/setup/upgrade.js";
import { exec } from "../../src/agent/setup/steps.js";
import type { ProjectRecord } from "../../src/agent/types.js";

// The install functions run npm and apt commands that must not reach the
// test machine. The progress logging stays real.
vi.mock("../../src/agent/setup/steps.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/agent/setup/steps.js")>()),
  exec: vi.fn(() => ""),
  execSilent: vi.fn(() => ""),
}));

// The probes read npm, dpkg and apt directly, also in dry-run mode
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execSync: vi.fn(() => ""),
}));

// runUpgrade prints its progress; keep it out of the test output
console.log = () => {};
console.error = () => {};

describe("parseVersion", () => {
  it("parses a stable version", () => {
    expect(parseVersion("1.24.3")).toEqual([1, 24, 3]);
    expect(parseVersion("0.2.10")).toEqual([0, 2, 10]);
  });

  it.each(["1.25.0-alpha.1", "1.25.0-rc1", "v1.2.3", "1.2", "1.2.3.4", "", "latest", "1.x.0"])(
    "refuses %j",
    (value) => {
      expect(parseVersion(value)).toBeNull();
    },
  );
});

describe("compareVersions", () => {
  it("orders by major, then minor, then patch", () => {
    expect(compareVersions([1, 0, 0], [0, 99, 99])).toBeGreaterThan(0);
    expect(compareVersions([0, 2, 0], [0, 1, 99])).toBeGreaterThan(0);
    expect(compareVersions([0, 1, 13], [0, 1, 12])).toBeGreaterThan(0);
    expect(compareVersions([0, 1, 13], [0, 1, 13])).toBe(0);
    expect(compareVersions([0, 1, 9], [0, 1, 10])).toBeLessThan(0);
  });
});

describe("selectVersion", () => {
  describe("with auto, on 1.x and later", () => {
    it("selects the highest newer version with the same major", () => {
      expect(selectVersion("1.4.2", ["1.4.3", "1.6.0", "1.5.9", "2.0.0", "2.1.0"], true)).toBe(
        "1.6.0",
      );
    });

    it("refuses a new major", () => {
      expect(selectVersion("1.24.3", ["2.0.0"], true)).toBeNull();
    });
  });

  describe("with auto, on 0.x", () => {
    it("selects the highest newer version with the same minor", () => {
      expect(selectVersion("0.2.3", ["0.2.4", "0.2.5", "0.3.0", "1.0.0"], true)).toBe("0.2.5");
    });

    it("refuses a new minor", () => {
      expect(selectVersion("0.2.3", ["0.3.0"], true)).toBeNull();
    });
  });

  it("refuses a prerelease, a malformed, an equal and an older version", () => {
    expect(selectVersion("1.4.2", ["1.5.0-rc.1", "1.5", "latest", "1.4.2", "1.4.1"], true)).toBeNull();
  });

  it("selects nothing when the current version is not a stable version", () => {
    expect(selectVersion("0.3.0-alpha.1", ["0.3.0", "0.3.1"], true)).toBeNull();
  });

  it("selects the highest newer version without auto, a new major too", () => {
    expect(selectVersion("0.2.3", ["0.2.5", "0.3.0", "1.0.0-rc.1"], false)).toBe("0.3.0");
    expect(selectVersion("1.24.3", ["1.25.0", "2.0.0"], false)).toBe("2.0.0");
  });

  it("compares apt versions without their epoch, and returns the apt version", () => {
    expect(selectVersion("1.24.3", ["1:1.24.5", "1.24.4"], true, aptUpstreamVersion)).toBe(
      "1:1.24.5",
    );
  });

  it("refuses an apt version with a Debian revision", () => {
    expect(selectVersion("1.24.3", ["1.24.5-1"], true, aptUpstreamVersion)).toBeNull();
  });
});

describe("runUpgrade", () => {
  interface Recorded {
    /** Each ppreview install, as [version, dryRun] */
    installed: [string, boolean][];
    reExeced: string[][];
    locks: number;
    migrated: boolean[];
    /** Each TLS store check, as its dryRun */
    tlsApplied: boolean[];
    restarted: boolean[];
    /** Each DDEV install, as [version, dryRun] */
    ddevInstalled: [string, boolean][];
    ddevListed: boolean[];
    downloaded: string[][];
    projectsRestarted: string[];
    /** Each status change, as "name:status" */
    statuses: string[];
    order: string[];
  }

  function fakeIo(
    overrides: Partial<UpgradeIo> = {},
  ): { io: UpgradeIo; recorded: Recorded } {
    const recorded: Recorded = {
      installed: [],
      reExeced: [],
      locks: 0,
      migrated: [],
      tlsApplied: [],
      restarted: [],
      ddevInstalled: [],
      ddevListed: [],
      downloaded: [],
      projectsRestarted: [],
      statuses: [],
      order: [],
    };

    const io: UpgradeIo = {
      currentVersion: "0.2.3",
      alreadyReExeced: false,
      isRoot: () => true,
      acquireLock: () => {
        recorded.locks++;
        return true;
      },
      listAgentVersions: () => ["0.2.2", "0.2.3"],
      installAgentVersion: (version, dryRun) => void recorded.installed.push([version, dryRun]),
      getInstalledVersion: () => "0.2.3",
      reExecNewBinary: ((args: string[]) => {
        recorded.reExeced.push(args);
        // The real one replaces the process; stopping here is the closest
        // a test can get without exiting the runner
        throw new Error("re-exec");
      }) as UpgradeIo["reExecNewBinary"],
      restartAgentService: (dryRun) => {
        recorded.restarted.push(dryRun);
        recorded.order.push("restart");
      },
      runPendingMigrations: (dryRun) => {
        recorded.migrated.push(dryRun);
        recorded.order.push("migrations");
      },
      applyTlsStore: (dryRun) => void recorded.tlsApplied.push(dryRun),
      ddevVersion: () => "1.25.4",
      listDdevVersions: (dryRun) => {
        recorded.ddevListed.push(dryRun);
        return ["1.25.3", "1.25.4", "1.25.5"];
      },
      installDdevVersion: (version, dryRun) => {
        recorded.ddevInstalled.push([version, dryRun]);
        recorded.order.push("ddev");
      },
      listRunningProjects: () => ["app-a", "app-b"],
      downloadDdevImages: (projects) => {
        recorded.downloaded.push(projects);
        recorded.order.push("download");
      },
      restartProject: (name) => {
        recorded.projectsRestarted.push(name);
        recorded.order.push(`restart ${name}`);
      },
      openProjectStatuses: () => fakeStatuses(recorded),
      ...overrides,
    };

    return { io, recorded };
  }

  function fakeStatuses(
    recorded: Recorded,
    initial: Record<string, ProjectRecord["status"]> = {},
  ): ProjectStatuses {
    const rows = new Map(Object.entries(initial));

    return {
      get: (name) => rows.get(name),
      set: (name, status) => {
        rows.set(name, status);
        recorded.statuses.push(`${name}:${status}`);
        recorded.order.push(`${name}:${status}`);
      },
      close: () => void recorded.order.push("close"),
    };
  }

  /** A DDEV version that changes with the apt install. */
  function ddevUpdates(): () => string {
    let calls = 0;
    return () => (calls++ === 0 ? "1.25.4" : "1.25.5");
  }

  it("skips the install when already up to date", () => {
    const { io, recorded } = fakeIo();

    expect(runUpgrade({}, io)).toBe("done");
    expect(recorded.installed).toEqual([]);
  });

  it("still runs migrations and restarts when up to date", () => {
    // A release can add a migration without changing the agent the server
    // already runs, so these must not be skipped alongside the install
    const { io, recorded } = fakeIo();

    runUpgrade({}, io);

    expect(recorded.migrated).toEqual([false]);
    expect(recorded.restarted).toEqual([false]);
  });

  it("installs the exact highest version without auto, a new minor too", () => {
    const { io, recorded } = fakeIo({
      listAgentVersions: () => ["0.2.3", "0.2.5", "0.3.0"],
    });

    runUpgrade({}, io);

    expect(recorded.installed).toEqual([["0.3.0", false]]);
  });

  it("installs the exact highest version of the same minor with auto on 0.x", () => {
    const { io, recorded } = fakeIo({
      listAgentVersions: () => ["0.2.3", "0.2.4", "0.2.5", "0.3.0", "1.0.0"],
    });

    runUpgrade({ auto: true }, io);

    expect(recorded.installed).toEqual([["0.2.5", false]]);
  });

  it("installs nothing with auto when only a new minor is published on 0.x", () => {
    const { io, recorded } = fakeIo({ listAgentVersions: () => ["0.2.3", "0.3.0"] });

    runUpgrade({ auto: true }, io);

    expect(recorded.installed).toEqual([]);
    expect(recorded.migrated).toEqual([false]);
  });

  it("re-execs the new binary so it runs its own migrations", () => {
    // The running process only knows the migrations it was compiled with
    const { io, recorded } = fakeIo({
      listAgentVersions: () => ["0.2.4"],
      getInstalledVersion: () => "0.2.4",
    });

    expect(() => runUpgrade({}, io)).toThrow("re-exec");
    expect(recorded.reExeced).toEqual([["agent", "upgrade"]]);
  });

  it("re-execs with --auto, so the new binary keeps the version rule", () => {
    const { io, recorded } = fakeIo({
      listAgentVersions: () => ["0.2.4"],
      getInstalledVersion: () => "0.2.4",
    });

    expect(() => runUpgrade({ auto: true }, io)).toThrow("re-exec");
    expect(recorded.reExeced).toEqual([["agent", "upgrade", "--auto"]]);
  });

  it("does not re-exec when npm left the old version in place", () => {
    // npm can serve a stale cache; re-execing the same binary would loop
    const { io, recorded } = fakeIo({ listAgentVersions: () => ["0.2.4"] });

    runUpgrade({}, io);

    expect(recorded.reExeced).toEqual([]);
    expect(recorded.migrated).toEqual([false]);
  });

  it("does not re-exec twice", () => {
    const { io, recorded } = fakeIo({
      alreadyReExeced: true,
      listAgentVersions: () => ["0.2.4"],
      getInstalledVersion: () => "0.2.4",
    });

    runUpgrade({ auto: true }, io);

    expect(recorded.reExeced).toEqual([]);
  });

  it("carries on when the registry cannot be reached", () => {
    // An unreachable registry must not stop migrations that are already due
    const { io, recorded } = fakeIo({ listAgentVersions: () => null });

    runUpgrade({ auto: true }, io);

    expect(recorded.installed).toEqual([]);
    expect(recorded.migrated).toEqual([false]);
    expect(recorded.ddevInstalled).toEqual([["1.25.5", false]]);
    expect(recorded.restarted).toEqual([false]);
  });

  it("carries on when the npm install fails", () => {
    const { io, recorded } = fakeIo({
      listAgentVersions: () => ["0.2.4"],
      installAgentVersion: () => {
        throw new Error("npm failed");
      },
    });

    runUpgrade({ auto: true }, io);

    expect(recorded.reExeced).toEqual([]);
    expect(recorded.migrated).toEqual([false]);
    expect(recorded.restarted).toEqual([false]);
  });

  it("never re-execs in dry-run mode", () => {
    const { io, recorded } = fakeIo({
      listAgentVersions: () => ["0.2.4"],
      getInstalledVersion: () => "0.2.4",
    });

    runUpgrade({ dryRun: true }, io);

    expect(recorded.reExeced).toEqual([]);
    expect(recorded.installed).toEqual([["0.2.4", true]]);
    expect(recorded.migrated).toEqual([true]);
    expect(recorded.restarted).toEqual([true]);
  });

  it("selects the versions with --auto --dry-run and changes nothing", () => {
    const logs: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => void logs.push(line));
    const { io, recorded } = fakeIo({
      listAgentVersions: () => ["0.2.4", "0.3.0"],
      getInstalledVersion: () => "0.2.4",
      ddevVersion: ddevUpdates(),
    });

    runUpgrade({ dryRun: true, auto: true }, io);
    log.mockRestore();

    // Each effect gets dryRun, so it only shows its command
    expect(recorded.installed).toEqual([["0.2.4", true]]);
    expect(recorded.ddevInstalled).toEqual([["1.25.5", true]]);
    expect(recorded.ddevListed).toEqual([true]);
    expect(recorded.migrated).toEqual([true]);
    expect(recorded.restarted).toEqual([true]);
    expect(recorded.reExeced).toEqual([]);
    expect(recorded.locks).toBe(0);
    expect(recorded.downloaded).toEqual([]);
    expect(recorded.projectsRestarted).toEqual([]);
    expect(logs.some((line) => line.includes("0.2.4"))).toBe(true);
    expect(logs.some((line) => line.includes("Selected: 1.25.5"))).toBe(true);
  });

  describe("lock", () => {
    it("takes the lock before it changes anything", () => {
      const { io, recorded } = fakeIo();

      runUpgrade({}, io);

      expect(recorded.locks).toBe(1);
    });

    it("changes nothing when another upgrade holds the lock", () => {
      const { io, recorded } = fakeIo({ acquireLock: () => false });

      expect(runUpgrade({ auto: true }, io)).toBe("locked");
      expect(recorded.installed).toEqual([]);
      expect(recorded.migrated).toEqual([]);
      expect(recorded.ddevInstalled).toEqual([]);
      expect(recorded.restarted).toEqual([]);
    });

    it("does not take the lock again in the re-executed binary", () => {
      // Its parent holds the lock while it waits for the new binary
      const { io, recorded } = fakeIo({ alreadyReExeced: true });

      expect(runUpgrade({ auto: true }, io)).toBe("done");
      expect(recorded.locks).toBe(0);
    });
  });

  it("updates DDEV after the migrations and before the restart", () => {
    const { io, recorded } = fakeIo();

    runUpgrade({}, io);

    expect(recorded.order).toEqual(["migrations", "ddev", "restart"]);
  });

  it("applies the TLS store after the migrations, at each run", () => {
    // 0016 writes the store the first time; a changed [tls] domains list is
    // applied without a new version
    const order: string[] = [];
    const { io, recorded } = fakeIo({
      runPendingMigrations: () => void order.push("migrations"),
      applyTlsStore: (dryRun) => void order.push(`tls ${dryRun}`),
      installDdevVersion: () => void order.push("ddev"),
    });

    runUpgrade({}, io);

    expect(order).toEqual(["migrations", "tls false", "ddev"]);
    expect(recorded.restarted).toEqual([false]);
  });

  it("passes dry-run to the TLS store step", () => {
    const { io, recorded } = fakeIo();

    runUpgrade({ dryRun: true }, io);

    expect(recorded.tlsApplied).toEqual([true]);
  });

  it("warns on a failed TLS store step and still restarts the service", () => {
    const { io, recorded } = fakeIo({
      applyTlsStore: () => {
        throw new Error("cannot write");
      },
    });

    expect(runUpgrade({}, io)).toBe("done");
    expect(recorded.restarted).toEqual([false]);
  });

  it("installs the exact highest DDEV version of the same major with auto", () => {
    const { io, recorded } = fakeIo({
      ddevVersion: () => "1.24.3",
      listDdevVersions: () => ["1.24.3", "1.24.4", "1.25.2", "1.25.10", "2.0.0", "1.26.0-rc1"],
    });

    runUpgrade({ auto: true }, io);

    expect(recorded.ddevInstalled).toEqual([["1.25.10", false]]);
  });

  it("installs a new DDEV major without auto", () => {
    const { io, recorded } = fakeIo({
      ddevVersion: () => "1.24.3",
      listDdevVersions: () => ["1.25.0", "2.0.0"],
    });

    runUpgrade({}, io);

    expect(recorded.ddevInstalled).toEqual([["2.0.0", false]]);
  });

  it("installs no DDEV when no newer version is eligible", () => {
    const { io, recorded } = fakeIo({ listDdevVersions: () => ["1.25.4", "2.0.0"] });

    runUpgrade({ auto: true }, io);

    expect(recorded.ddevInstalled).toEqual([]);
    expect(recorded.restarted).toEqual([false]);
  });

  it("skips the DDEV update when DDEV is not installed", () => {
    const { io, recorded } = fakeIo({ ddevVersion: () => null });

    runUpgrade({}, io);

    expect(recorded.ddevListed).toEqual([]);
    expect(recorded.ddevInstalled).toEqual([]);
    expect(recorded.restarted).toEqual([false]);
  });

  it("skips the DDEV update and carries on when apt cannot list the versions", () => {
    const { io, recorded } = fakeIo({ listDdevVersions: () => null });

    expect(runUpgrade({ auto: true }, io)).toBe("done");
    expect(recorded.ddevInstalled).toEqual([]);
    expect(recorded.restarted).toEqual([false]);
  });

  it("warns on a failed DDEV update and still restarts the service", () => {
    // An apt failure must not cost the server its restart
    const { io, recorded } = fakeIo({
      installDdevVersion: () => {
        throw new Error("apt-get failed");
      },
    });

    runUpgrade({}, io);

    expect(recorded.restarted).toEqual([false]);
  });

  it("runs as a non-root dry-run without exiting", () => {
    const { io, recorded } = fakeIo({ isRoot: () => false });

    runUpgrade({ dryRun: true }, io);

    expect(recorded.migrated).toEqual([true]);
  });

  describe("restart of the running projects", () => {
    it("restarts nothing when the DDEV version did not change", () => {
      const { io, recorded } = fakeIo({ ddevVersion: () => "1.25.4" });

      runUpgrade({}, io);

      expect(recorded.downloaded).toEqual([]);
      expect(recorded.projectsRestarted).toEqual([]);
      expect(recorded.restarted).toEqual([false]);
    });

    it("restarts nothing when apt fails", () => {
      const { io, recorded } = fakeIo({
        ddevVersion: ddevUpdates(),
        installDdevVersion: () => {
          throw new Error("apt-get failed");
        },
      });

      runUpgrade({}, io);

      expect(recorded.projectsRestarted).toEqual([]);
      expect(recorded.restarted).toEqual([false]);
    });

    it("restarts the running projects only, one at a time", () => {
      // listRunningProjects gives the running ones; stopped and paused
      // projects get the new images at their next start
      const { io, recorded } = fakeIo({ ddevVersion: ddevUpdates() });

      runUpgrade({}, io);

      expect(recorded.projectsRestarted).toEqual(["app-a", "app-b"]);
    });

    it("downloads the images before the first restart, and restarts the service last", () => {
      const { io, recorded } = fakeIo({ ddevVersion: ddevUpdates() });

      runUpgrade({}, io);

      expect(recorded.downloaded).toEqual([["app-a", "app-b"]]);
      expect(recorded.order.filter((entry) => !entry.includes(":"))).toEqual([
        "migrations",
        "ddev",
        "download",
        "restart app-a",
        "restart app-b",
        "close",
        "restart",
      ]);
    });

    it("still restarts the projects when the image download fails", () => {
      const { io, recorded } = fakeIo({
        ddevVersion: ddevUpdates(),
        downloadDdevImages: () => {
          throw new Error("pull failed");
        },
      });

      runUpgrade({}, io);

      expect(recorded.projectsRestarted).toEqual(["app-a", "app-b"]);
    });

    it("marks each project starting during its restart, then running", () => {
      const { io, recorded } = fakeIo({ ddevVersion: ddevUpdates() });

      runUpgrade({}, io);

      expect(recorded.order.slice(recorded.order.indexOf("download") + 1, -2)).toEqual([
        "app-a:starting",
        "restart app-a",
        "app-a:running",
        "app-b:starting",
        "restart app-b",
        "app-b:running",
      ]);
    });

    it("continues after a failed restart and lists the failure", () => {
      const logs: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((line: string) => void logs.push(line));
      const { io, recorded } = fakeIo({
        ddevVersion: ddevUpdates(),
        listRunningProjects: () => ["app-a", "app-b", "app-c"],
        restartProject: (name) => {
          recorded.projectsRestarted.push(name);
          if (name === "app-b") {
            throw new Error("ddev restart failed");
          }
        },
      });

      const result = runUpgrade({}, io);
      log.mockRestore();

      expect(result).toBe("failed");
      expect(recorded.projectsRestarted).toEqual(["app-a", "app-b", "app-c"]);
      expect(recorded.restarted).toEqual([false]);
      expect(logs.some((line) => line.includes("Failed to restart: app-b"))).toBe(true);
    });

    it("sets a project back to running after a failed restart", () => {
      // It ran before; the idle sweep checks it against DDEV from there
      const { io, recorded } = fakeIo({
        ddevVersion: ddevUpdates(),
        listRunningProjects: () => ["app-a"],
        restartProject: () => {
          throw new Error("ddev restart failed");
        },
      });

      runUpgrade({}, io);

      expect(recorded.statuses).toEqual(["app-a:starting", "app-a:running"]);
    });

    it("skips a project that the agent is starting or removing", () => {
      const recordedStatuses: Recorded["statuses"] = [];
      const { io, recorded } = fakeIo({
        ddevVersion: ddevUpdates(),
        listRunningProjects: () => ["app-a", "app-b", "app-c"],
      });
      io.openProjectStatuses = () =>
        fakeStatuses(
          { ...recorded, statuses: recordedStatuses },
          { "app-a": "starting", "app-b": "destroying", "app-c": "running" },
        );

      runUpgrade({}, io);

      expect(recorded.projectsRestarted).toEqual(["app-c"]);
      expect(recordedStatuses).toEqual(["app-c:starting", "app-c:running"]);
    });

    it("restarts without the status guard when the database cannot be opened", () => {
      const { io, recorded } = fakeIo({
        ddevVersion: ddevUpdates(),
        openProjectStatuses: () => {
          throw new Error("/var/lib/ppreview/db.sqlite does not exist");
        },
      });

      runUpgrade({}, io);

      expect(recorded.projectsRestarted).toEqual(["app-a", "app-b"]);
      expect(recorded.statuses).toEqual([]);
    });

    it("does nothing when no project runs", () => {
      const opened = vi.fn();
      const { io, recorded } = fakeIo({
        ddevVersion: ddevUpdates(),
        listRunningProjects: () => [],
        openProjectStatuses: opened,
      });

      runUpgrade({}, io);

      expect(recorded.downloaded).toEqual([]);
      expect(opened).not.toHaveBeenCalled();
    });

    it("lists the projects in dry-run mode and changes nothing", () => {
      const logs: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((line: string) => void logs.push(line));
      const opened = vi.fn();
      const { io, recorded } = fakeIo({ openProjectStatuses: opened });

      runUpgrade({ dryRun: true }, io);
      log.mockRestore();

      expect(recorded.downloaded).toEqual([]);
      expect(recorded.projectsRestarted).toEqual([]);
      expect(opened).not.toHaveBeenCalled();
      expect(logs.some((line) => line.includes("app-a, app-b"))).toBe(true);
    });

    it("does not list the projects in a non-root dry-run", () => {
      // `su - ddev` would ask for a password
      const listed = vi.fn(() => ["app-a"]);
      const { io } = fakeIo({ isRoot: () => false, listRunningProjects: listed });

      runUpgrade({ dryRun: true }, io);

      expect(listed).not.toHaveBeenCalled();
    });
  });
});

describe("ddevVersion", () => {
  beforeEach(() => {
    vi.mocked(execSync).mockReset().mockReturnValue("");
  });

  it("returns the installed apt package version", () => {
    vi.mocked(execSync).mockReturnValue("1.25.3");

    expect(ddevVersion()).toBe("1.25.3");
    expect(execSync).toHaveBeenCalledWith(
      "dpkg-query --show --showformat='${Version}' ddev",
      expect.anything(),
    );
  });

  it("returns null when the DDEV package is not installed", () => {
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error("no packages found matching ddev");
    });

    expect(ddevVersion()).toBeNull();
  });
});

describe("listDdevVersions", () => {
  const MADISON = [
    "      ddev |     1.25.5 | https://pkg.ddev.com/apt * * Packages",
    "      ddev |     1.25.4 | https://pkg.ddev.com/apt * * Packages",
    "",
  ].join("\n");

  beforeEach(() => {
    vi.mocked(execSync).mockReset().mockReturnValue(MADISON);
  });

  it("refreshes the apt lists, then reads the versions from apt-cache madison", () => {
    expect(listDdevVersions(false)).toEqual(["1.25.5", "1.25.4"]);

    const commands = vi.mocked(execSync).mock.calls.map((call) => String(call[0]));
    expect(commands).toEqual([
      "DEBIAN_FRONTEND=noninteractive apt-get update",
      "apt-cache madison ddev",
    ]);
  });

  it("does not refresh the apt lists in dry-run mode", () => {
    expect(listDdevVersions(true)).toEqual(["1.25.5", "1.25.4"]);

    const commands = vi.mocked(execSync).mock.calls.map((call) => String(call[0]));
    expect(commands).toEqual(["apt-cache madison ddev"]);
  });

  it("returns null when apt fails", () => {
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error("apt-get failed");
    });

    expect(listDdevVersions(false)).toBeNull();
  });
});

describe("listAgentVersions", () => {
  beforeEach(() => {
    vi.mocked(execSync).mockReset();
  });

  it("reads all the published versions, not the latest tag", () => {
    vi.mocked(execSync).mockReturnValue('["0.2.2", "0.2.3", "0.3.0-alpha.1"]');

    expect(listAgentVersions()).toEqual(["0.2.2", "0.2.3", "0.3.0-alpha.1"]);
    expect(execSync).toHaveBeenCalledWith("npm view ppreview versions --json", expect.anything());
  });

  it("reads a single version", () => {
    // npm gives a string when the package has one version
    vi.mocked(execSync).mockReturnValue('"0.2.3"');

    expect(listAgentVersions()).toEqual(["0.2.3"]);
  });

  it("returns null when the registry cannot be reached", () => {
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error("ENOTFOUND");
    });

    expect(listAgentVersions()).toBeNull();
  });
});

describe("installAgentVersion", () => {
  beforeEach(() => {
    vi.mocked(exec).mockReset().mockReturnValue("");
  });

  it("installs the exact version, never the latest tag", () => {
    installAgentVersion("0.2.5", false);

    expect(exec).toHaveBeenCalledWith("npm install -g ppreview@0.2.5 --prefer-online", {
      silent: true,
    });
  });
});

describe("installDdevVersion", () => {
  beforeEach(() => {
    vi.mocked(exec).mockReset().mockReturnValue("");
  });

  it("installs the exact package version, never with --only-upgrade", () => {
    installDdevVersion("1.25.5", false);

    const command = String(vi.mocked(exec).mock.calls[0]?.[0]);
    expect(command).toContain("apt-get install -y ddev=1.25.5");
    expect(command).not.toContain("--only-upgrade");
  });

  it("answers apt prompts for itself", () => {
    installDdevVersion("1.25.5", false);

    const command = String(vi.mocked(exec).mock.calls[0]?.[0]);
    expect(command).toContain("DEBIAN_FRONTEND=noninteractive");
    expect(command).toContain("NEEDRESTART_MODE=a");
  });

  it("shows the command in dry-run instead of hiding it", () => {
    installDdevVersion("1.25.5", true);

    expect(vi.mocked(exec).mock.calls[0]?.[1]).toEqual({ silent: false });
  });
});

describe("downloadDdevImages", () => {
  beforeEach(() => {
    vi.mocked(exec).mockReset().mockReturnValue("");
  });

  it("downloads the images of the projects as the ddev user", () => {
    // DDEV refuses to run as root
    downloadDdevImages(["app-a", "app-b"]);

    expect(exec).toHaveBeenCalledWith(
      "su - ddev -c 'DDEV_NONINTERACTIVE=true ddev utility download-images app-a app-b'",
      { silent: true },
    );
  });

  it("refuses a name that is not safe in a shell command", () => {
    expect(() => downloadDdevImages(["app-a", "x'; rm -rf / #"])).toThrow("Invalid project name");
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("restartProject", () => {
  beforeEach(() => {
    vi.mocked(exec).mockReset().mockReturnValue("");
  });

  it("restarts one project as the ddev user", () => {
    restartProject("app-a");

    expect(exec).toHaveBeenCalledWith(
      "su - ddev -c 'DDEV_NONINTERACTIVE=true ddev restart app-a'",
      { silent: true },
    );
  });

  it("refuses a name that is not safe in a shell command", () => {
    expect(() => restartProject("$(reboot)")).toThrow("Invalid project name");
    expect(() => restartProject("")).toThrow("Invalid project name");
    expect(exec).not.toHaveBeenCalled();
  });
});
