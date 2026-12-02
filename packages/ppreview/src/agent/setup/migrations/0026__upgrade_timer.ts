import { createUpgradeTimer, UPGRADE_TIMER_UNIT } from "../agent.js";
import { nodeIo, type SetupIo } from "../io.js";
import type { Migration } from "../types.js";

/**
 * Migration 0026: upgrade ppreview and DDEV each week, without breaking changes.
 *
 * Setup now writes and enables the `ppreview-upgrade.timer` and its service,
 * which run `ppreview agent upgrade --auto`. An existing server gets them here.
 *
 * Idempotent: the units are written only when the timer unit does not exist.
 * When an operator disabled the timer, the migration does not enable it again.
 */
export const migration0026UpgradeTimer: Migration = {
  id: "0026__upgrade_timer",
  description: "Upgrade ppreview and DDEV each week, without breaking changes",

  run(): void {
    runUpgradeTimerMigration();
  },
};

/** The migration body, with its effects injected so tests can drive it. */
export function runUpgradeTimerMigration(io: SetupIo = nodeIo): void {
  if (!io.fileExists(UPGRADE_TIMER_UNIT)) {
    createUpgradeTimer(io);
  }
}
