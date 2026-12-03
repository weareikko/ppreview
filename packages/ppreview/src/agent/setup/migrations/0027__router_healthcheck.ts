import {
  ROUTER_COMPOSE_OVERRIDE,
  ROUTER_HEALTHCHECK,
  STATIC_CONFIG,
  writeRouterComposeOverride,
  writeRouterHealthcheck,
} from "../ddev.js";
import { nodeIo, type SetupIo } from "../io.js";
import { loadConfig } from "../../utils/config.js";
import type { Migration } from "../types.js";
import type { TlsConfig } from "../../types.js";
import { findRouterContainer } from "./0016__wildcard_dns_challenge.js";

/**
 * Migration 0027: stop the 60-second wait for ddev-router at each `ddev start`.
 *
 * DDEV's router health check compares the routers defined in the config files
 * with the routers Traefik loaded. Traefik loads one copy of DDEV's fallback
 * routers for each entry point that has ppreview's middlewares, so the counts
 * never matched: the check waited 60 seconds each time, and `ddev start`,
 * which also waits 60 seconds for the router, sometimes failed with
 * "ddev-router failed to become ready".
 *
 * The router compose override now mounts ppreview's health check, which
 * counts each router definition once. This writes the script and the
 * override, with the credentials of `[tls]` when there are any.
 *
 * DDEV reads the override only when it recreates the router, so the script is
 * also copied into the running router with `docker cp`: the fix applies at
 * once, and no preview goes down.
 *
 * Runs only on a server with DDEV and the ppreview Traefik config: a server set
 * up with `--no-ddev` has no router. Idempotent: writing the same files and
 * copying the same script again changes nothing.
 */
export const migration0027RouterHealthcheck: Migration = {
  id: "0027__router_healthcheck",
  description: "Stop the 60-second wait for ddev-router at each ddev start",

  run(): void {
    runRouterHealthcheckMigration();
  },
};

/**
 * The migration body, with its effects injected so tests can drive it.
 *
 * `tls` defaults to the server's own config, as in migration 0023: the
 * credentials must stay in the override when a DNS provider is configured.
 */
export function runRouterHealthcheckMigration(
  io: SetupIo = nodeIo,
  tls: () => TlsConfig = () => loadConfig().tls,
): void {
  if (!io.fileExists(STATIC_CONFIG)) {
    return;
  }

  writeRouterHealthcheck(io);

  const hasMount =
    io.fileExists(ROUTER_COMPOSE_OVERRIDE) &&
    io.readFile(ROUTER_COMPOSE_OVERRIDE).includes(`${ROUTER_HEALTHCHECK}:/healthcheck.sh`);

  if (!hasMount) {
    const config = tls();

    writeRouterComposeOverride(config.dnsProvider ? config.dnsEnv : {}, io);
  }

  const router = findRouterContainer(io);

  if (router) {
    // A probe: on a router that DDEV already recreated with the mount, the
    // read-only mount refuses the copy, and the mounted script is current
    io.execSilent(`docker cp ${ROUTER_HEALTHCHECK} ${router}:/healthcheck.sh`);
  }
}
