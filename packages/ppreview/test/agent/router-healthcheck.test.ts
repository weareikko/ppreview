import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  buildRouterComposeOverride,
  configureTraefik,
  ROUTER_COMPOSE_OVERRIDE,
  ROUTER_HEALTHCHECK,
  STATIC_CONFIG,
} from "../../src/agent/setup/ddev.js";
import { ALL_MIGRATIONS } from "../../src/agent/setup/migrations/index.js";
import {
  migration0027RouterHealthcheck,
  runRouterHealthcheckMigration,
} from "../../src/agent/setup/migrations/0027__router_healthcheck.js";
import ROUTER_HEALTHCHECK_SCRIPT from "../../src/agent/templates/router-healthcheck.sh?raw";
import { createFakeIo } from "./helpers/fake-io.js";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const PS = "docker ps -aq --filter label=com.docker.compose.service=ddev-router";
const GLOBAL_CONFIG = "su - ddev -c 'ddev config global'";
const MOUNT = `      - "${ROUTER_HEALTHCHECK}:/healthcheck.sh:ro"`;
const noTls = () => ({ dnsEnv: {} });

describe("router health check script", () => {
  it("keeps the files that DDEV reads", () => {
    // router.go removes the marker and reads the error file
    expect(ROUTER_HEALTHCHECK_SCRIPT).toContain('healthy_marker="/tmp/healthy"');
    expect(ROUTER_HEALTHCHECK_SCRIPT).toContain('error_file="/tmp/ddev-traefik-errors.txt"');
    expect(ROUTER_HEALTHCHECK_SCRIPT).toContain('config_dir="/mnt/ddev-global-cache/traefik/config"');
  });

  it("counts each router definition once", () => {
    expect(ROUTER_HEALTHCHECK_SCRIPT).toContain('startswith($entrypoint + "-")');
    expect(ROUTER_HEALTHCHECK_SCRIPT).toContain("| unique | length");
  });
});

describe("buildRouterComposeOverride", () => {
  it("mounts ppreview's health check over DDEV's", () => {
    expect(buildRouterComposeOverride()).toContain(`    volumes:\n${MOUNT}\n`);
  });
});

describe("configureTraefik", () => {
  it("writes the health check, executable, next to the override", () => {
    const io = createFakeIo({ output: { [GLOBAL_CONFIG]: "" } });

    configureTraefik({ tls: { dnsEnv: {} } }, io);

    expect(io.written(ROUTER_HEALTHCHECK)).toBe(ROUTER_HEALTHCHECK_SCRIPT);
    expect(io.ran(`chmod 755 ${ROUTER_HEALTHCHECK}`)).toBe(true);
    expect(io.written(ROUTER_COMPOSE_OVERRIDE)).toContain(MOUNT);
  });
});

describe("0027__router_healthcheck migration", () => {
  it("is registered after 0026", () => {
    const ids = ALL_MIGRATIONS.map((m) => m.id);

    expect(ids.indexOf(migration0027RouterHealthcheck.id)).toBe(
      ids.indexOf("0026__upgrade_timer") + 1,
    );
  });

  it("does nothing on a server without the ppreview Traefik config", () => {
    // Set up with --no-ddev: there is no router
    const io = createFakeIo();

    runRouterHealthcheckMigration(io, noTls);

    expect(io.commands).toEqual([]);
    expect(io.writes.size).toBe(0);
  });

  it("writes the script and the override with the mount", () => {
    const io = createFakeIo({ files: { [STATIC_CONFIG]: "entryPoints:\n" } });

    runRouterHealthcheckMigration(io, noTls);

    expect(io.written(ROUTER_HEALTHCHECK)).toBe(ROUTER_HEALTHCHECK_SCRIPT);
    expect(io.ran(`chmod 755 ${ROUTER_HEALTHCHECK}`)).toBe(true);
    expect(io.written(ROUTER_COMPOSE_OVERRIDE)).toContain(MOUNT);
    expect(io.written(ROUTER_COMPOSE_OVERRIDE)).toContain("    restart: unless-stopped");
  });

  it("keeps the DNS provider credentials in the override", () => {
    const io = createFakeIo({
      files: {
        [STATIC_CONFIG]: "entryPoints:\n",
        [ROUTER_COMPOSE_OVERRIDE]: 'services:\n  ddev-router:\n    environment:\n      - "CF_DNS_API_TOKEN=secret"\n',
      },
    });

    runRouterHealthcheckMigration(io, () => ({
      dnsProvider: "cloudflare",
      dnsEnv: { CF_DNS_API_TOKEN: "secret" },
    }));

    expect(io.written(ROUTER_COMPOSE_OVERRIDE)).toContain(MOUNT);
    expect(io.written(ROUTER_COMPOSE_OVERRIDE)).toContain('      - "CF_DNS_API_TOKEN=secret"');
  });

  it("keeps an override that has the mount", () => {
    const io = createFakeIo({
      files: {
        [STATIC_CONFIG]: "entryPoints:\n",
        [ROUTER_COMPOSE_OVERRIDE]: buildRouterComposeOverride(),
      },
    });

    runRouterHealthcheckMigration(io, () => {
      throw new Error("the config is not read when the override has the mount");
    });

    expect(io.writes.has(ROUTER_COMPOSE_OVERRIDE)).toBe(false);
  });

  it("copies the script into the running router without restarting it", () => {
    const io = createFakeIo({
      files: { [STATIC_CONFIG]: "entryPoints:\n" },
      output: { [PS]: "abc123\n" },
    });

    runRouterHealthcheckMigration(io, noTls);

    expect(io.ran(`docker cp ${ROUTER_HEALTHCHECK} abc123:/healthcheck.sh`)).toBe(true);
    expect(io.ran("docker rm")).toBe(false);
    expect(io.ran("ddev start")).toBe(false);
  });

  it("copies nothing when no router container exists", () => {
    const io = createFakeIo({ files: { [STATIC_CONFIG]: "entryPoints:\n" } });

    runRouterHealthcheckMigration(io, noTls);

    expect(io.ran("docker cp")).toBe(false);
  });
});
