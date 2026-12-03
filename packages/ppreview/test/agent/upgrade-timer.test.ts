import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createUpgradeTimer,
  UPGRADE_SERVICE_UNIT,
  UPGRADE_TIMER_UNIT,
} from "../../src/agent/setup/agent.js";
import { ALL_MIGRATIONS } from "../../src/agent/setup/migrations/index.js";
import { runUpgradeTimerMigration } from "../../src/agent/setup/migrations/0026__upgrade_timer.js";
import { createFakeIo } from "./helpers/fake-io.js";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("createUpgradeTimer", () => {
  it("runs the automatic upgrade as a root oneshot service", () => {
    const io = createFakeIo();

    createUpgradeTimer(io);

    const unit = io.written(UPGRADE_SERVICE_UNIT);
    expect(unit).toContain("Type=oneshot");
    expect(unit).toContain("ExecStart=/usr/bin/env ppreview agent upgrade --auto");
    // The upgrade installs packages and restarts services
    expect(unit).not.toContain("User=");
  });

  it("starts the service each week, at a random time, also after a missed run", () => {
    const io = createFakeIo();

    createUpgradeTimer(io);

    const timer = io.written(UPGRADE_TIMER_UNIT);
    expect(timer).toContain("OnCalendar=weekly");
    expect(timer).toContain("RandomizedDelaySec=24h");
    expect(timer).toContain("Persistent=true");
    expect(timer).toContain("WantedBy=timers.target");
  });

  it("reloads systemd, then enables and starts the timer", () => {
    const io = createFakeIo();

    createUpgradeTimer(io);

    const reload = io.commands.indexOf("systemctl daemon-reload");
    const enable = io.commands.indexOf("systemctl enable --now ppreview-upgrade.timer");
    expect(reload).toBeGreaterThanOrEqual(0);
    expect(enable).toBeGreaterThan(reload);
  });
});

describe("migration 0026__upgrade_timer", () => {
  it("is registered after 0025", () => {
    const ids = ALL_MIGRATIONS.map((m) => m.id);

    expect(ids.indexOf("0026__upgrade_timer")).toBe(ids.indexOf("0025__purge_trafic_volume_files") + 1);
  });

  it("installs and enables the timer on a server without it", () => {
    const io = createFakeIo();

    runUpgradeTimerMigration(io);

    expect(io.written(UPGRADE_TIMER_UNIT)).toContain("OnCalendar=weekly");
    expect(io.written(UPGRADE_SERVICE_UNIT)).toContain("upgrade --auto");
    expect(io.ran("systemctl enable --now ppreview-upgrade.timer")).toBe(true);
  });

  it("changes nothing when the timer exists", () => {
    // An operator who disabled the timer keeps it disabled
    const io = createFakeIo({ files: { [UPGRADE_TIMER_UNIT]: "[Timer]\n" } });

    runUpgradeTimerMigration(io);

    expect(io.writes.size).toBe(0);
    expect(io.commands).toEqual([]);
  });
});
