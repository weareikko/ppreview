import { nodeIo, type SetupIo } from "./io.js";
import { step, success, info } from "./steps.js";
import { loadConfig } from "../utils/config.js";
import type { TlsConfig } from "../types.js";
import ROUTER_HEALTHCHECK_SCRIPT from "../templates/router-healthcheck.sh?raw";

/**
 * Install system dependencies required by ppreview
 */
export function installSystemDeps(io: SetupIo = nodeIo): void {
  step("Install system dependencies");

  io.exec("apt-get update -qq", { silent: true });
  // gnupg and ca-certificates are needed to add the DDEV and NodeSource
  // apt repositories — a minimal Ubuntu image ships with neither
  io.exec(
    "DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get install -y jq curl rsync gnupg ca-certificates",
    { silent: true },
  );

  success("System dependencies installed: jq, curl, rsync, gnupg, ca-certificates");
}

/** Where the DDEV signing key is installed. */
export const DDEV_KEYRING = "/etc/apt/keyrings/ddev.asc";

/** The deb822 source file naming the DDEV repository. */
export const DDEV_SOURCES = "/etc/apt/sources.list.d/ddev.sources";

/**
 * Add the official DDEV apt repository and signing key.
 *
 * The repository is the Cloudsmith one DDEV 1.25.4 moved to
 * (ddev/ddev#8698). The former Gemfury host, `pkg.ddev.com`, still serves
 * packages and carries no retirement date, but DDEV now tells Linux users to
 * switch, so this follows the documented install.
 *
 * Two differences from the copy/paste block in DDEV's docs, both deliberate:
 * the key is written by curl rather than piped into `tee`, so a failed
 * download exits non-zero here instead of surfacing as a confusing GPG error
 * on the next `apt-get update` (the same reasoning as the NodeSource key);
 * and the docs' `sudo` is dropped because setup already runs as root.
 *
 * The key is served armoured and stays that way — `.asc` rather than a
 * dearmoured `.gpg` — which is what `Signed-By` in the source file names.
 *
 * Idempotent: safe to call even if the repository is already configured.
 */
export function addDdevAptRepo(io: SetupIo = nodeIo): void {
  io.exec("install -m 0755 -d /etc/apt/keyrings", { silent: true });
  io.exec(`curl -fsSL https://packages.ddev.com/public/gpg.key -o ${DDEV_KEYRING}`, {
    silent: true,
  });
  io.exec(`chmod a+r ${DDEV_KEYRING}`, { silent: true });
  io.exec(
    `printf "Types: deb\\nURIs: https://packages.ddev.com/public/deb/ubuntu\\nSuites: stable\\nComponents: main\\nSigned-By: ${DDEV_KEYRING}\\n" | tee ${DDEV_SOURCES} > /dev/null`,
    { silent: true },
  );
}

/**
 * Install DDEV
 */
export function installDdev(io: SetupIo = nodeIo): void {
  step("Install DDEV");

  if (io.commandExists("ddev")) {
    const version = io.exec("ddev --version 2>/dev/null | head -1", { silent: true });
    info(`DDEV already installed: ${version?.trim() ?? "unknown version"}`);
    return;
  }

  // Install DDEV via the official apt repository
  // See https://docs.ddev.com/en/stable/users/install/ddev-installation/#debianubuntu
  info("Adding DDEV apt repository...");
  addDdevAptRepo(io);

  info("Installing DDEV...");
  io.exec("apt-get update -qq", { silent: true });
  io.exec("DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get install -y ddev", { silent: true });

  // Initialize mkcert certificate authority for the ddev user.
  // mkcert installs the CA into the home directory of the current user.
  // Since setup runs as root, we must point HOME to the ddev user's home
  // so the CA is trusted by DDEV when it runs as that user.
  io.exec("HOME=/home/ddev mkcert -install", { silent: true });
  io.exec("chown -R ddev:ddev /home/ddev/.local/share/mkcert", { silent: true });

  const version = io.exec("ddev --version 2>/dev/null | head -1", { silent: true });
  success(`DDEV installed: ${version?.trim() ?? "unknown version"}`);
}

/** The Docker volume Traefik keeps its state in. */
const GLOBAL_CACHE_VOLUME = "ddev-global-cache";

/**
 * Delete Traefik's ACME storage.
 *
 * Turning `use_letsencrypt` off stops DDEV asking for new certificates, but
 * it does not discard the ones already issued: Traefik keeps them in
 * acme.json inside the ddev-global-cache volume and serves them again after a
 * restart. On a server where a host ingress terminates TLS and verifies the
 * hop against the mkcert root, that resurrected certificate fails validation
 * and every request answers 502 — seen on a live server.
 *
 * The volume's mountpoint is resolved rather than reached through a
 * container, so this works whether or not ddev-router is running and needs no
 * extra image. Setup and migrations already run as root, which is what
 * reading a Docker volume from the host needs.
 *
 * Returns true when something was removed.
 */
export function purgeTraefikAcmeStorage(io: SetupIo = nodeIo): boolean {
  const mountpoint = io
    .execSilent(`docker volume inspect ${GLOBAL_CACHE_VOLUME} --format '{{.Mountpoint}}'`)
    .trim();

  if (!mountpoint) {
    // No volume yet — a fresh server has nothing to purge
    return false;
  }

  const acmeDir = `${mountpoint}/traefik`;

  // acme.json.* covers the copies a hand-fix or an upgrade may have left
  const found = io.execSilent(`ls ${acmeDir}/acme.json ${acmeDir}/acme.json.* 2>/dev/null`).trim();

  if (!found) {
    return false;
  }

  io.exec(`rm -f ${acmeDir}/acme.json ${acmeDir}/acme.json.*`, { silent: true });
  return true;
}

/**
 * Configure DDEV global settings for production
 *
 * Note on DNS and /etc/hosts:
 * When using a custom TLD (not ddev.site), DDEV may try to edit /etc/hosts
 * if it can't resolve project hostnames via DNS. To avoid this:
 * 1. Configure DNS so *.{tld} resolves to the server's IP (recommended)
 * 2. Or install dnsmasq for local wildcard DNS resolution
 *
 * With proper DNS, DDEV won't need sudo for hostname management.
 */
export function configureDdev(
  tld: string,
  email?: string,
  io: SetupIo = nodeIo,
): void {
  step("Configure DDEV");

  // Run as ddev user
  const ddevCmd = (cmd: string) => `su - ddev -c '${cmd}'`;

  // Configure all global settings in a single call
  io.exec(
    ddevCmd(
      `ddev config global --project-tld=${tld} --router-http-port=80 --router-https-port=443 --router-bind-all-interfaces=true --use-letsencrypt=${email ? "true" : "false"} ${email ? `--letsencrypt-email=${email}` : ""} --instrumentation-opt-in=false`,
    ),
    { silent: true },
  );

  success(`DDEV configured with TLD: ${tld}`);
  info(`Ensure DNS is configured: *.${tld} → server IP`);

  if (email) {
    success(`Let's Encrypt enabled with email: ${email}`);
  } else if (purgeTraefikAcmeStorage(io)) {
    // Otherwise a certificate issued before it was turned off comes back on
    // the next router restart, and a proxy verifying against mkcert rejects it
    success("Removed Traefik's Let's Encrypt storage");
  }

  success("DDEV global settings configured");
}

/**
 * Install dnsmasq for local DNS resolution (optional)
 * This allows the server itself to resolve *.{tld} hostnames
 * without needing to edit /etc/hosts for each project
 */
export function installDnsmasq(tld: string, io: SetupIo = nodeIo): void {
  step("Install dnsmasq for local DNS");

  io.exec("apt-get update && apt-get install -y dnsmasq", { silent: true });

  // Get server's public IP
  const serverIp = io.exec(
    "curl -4 -s ifconfig.me || hostname -I | awk '{print $1}'",
    { silent: true },
  )?.trim() || "127.0.0.1";

  // Configure dnsmasq to resolve *.{tld} to server IP
  const dnsmasqConfig = `# ppreview: Local DNS for DDEV projects
# Resolve all *.${tld} to this server
address=/${tld}/${serverIp}

# Don't read /etc/resolv.conf
no-resolv

# Use upstream DNS for everything else
server=1.1.1.1
server=8.8.8.8

# Listen on localhost only
listen-address=127.0.0.1
bind-interfaces
`;

  io.writeFile("/etc/dnsmasq.d/ppreview.conf", dnsmasqConfig);

  // Configure system to use local dnsmasq
  io.exec("systemctl restart dnsmasq");
  io.exec("systemctl enable dnsmasq");

  // Update resolv.conf to use local DNS first
  info("Configure /etc/resolv.conf to use 127.0.0.1 as primary DNS");

  success(`dnsmasq configured: *.${tld} → ${serverIp}`);
}

/**
 * Get the Docker gateway IP reachable from inside DDEV containers on Linux.
 * DDEV runs containers on the `ddev_default` network — we inspect that first.
 * Falls back to the default `bridge` network, then to 172.17.0.1.
 * `host.docker.internal` is not available on Linux without extra configuration.
 */
export function getDockerGatewayIp(io: SetupIo = nodeIo): string {
  // Prefer the ddev_default network gateway — that's the network ddev-router is on
  const ddevIp = io.execSilent(
    "docker network inspect ddev_default --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'",
  );
  if (ddevIp) return ddevIp;

  // Fall back to the default bridge network
  const bridgeIp = io.execSilent(
    "docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}'",
  );
  return bridgeIp || "172.17.0.1";
}

/** DDEV tool ports, used when the global config does not say otherwise */
const DEFAULT_TOOL_PORTS = {
  "mailpit-http-port": "8025",
  "mailpit-https-port": "8026",
  "xhgui-http-port": "8143",
  "xhgui-https-port": "8142",
} as const;

/**
 * Read the ports DDEV publishes its tools on.
 *
 * ddev-router publishes these on 0.0.0.0, and Docker bypasses UFW for
 * published ports, so a firewall rule cannot protect them — the forward auth
 * middleware is the only thing that can. Read them rather than hardcode: they
 * are configurable, and an entry point Traefik does not know about is ignored.
 */
export function readToolPorts(io: SetupIo = nodeIo): string[] {
  const output = io.execSilent("su - ddev -c 'ddev config global'");
  const ports: string[] = [];

  for (const [key, fallback] of Object.entries(DEFAULT_TOOL_PORTS)) {
    const match = new RegExp(`^${key}=(\\d+)$`, "m").exec(output);
    ports.push(match?.[1] ?? fallback);
  }

  return [...new Set(ports)];
}

/** The ports ddev-router serves projects on. */
export interface RouterPorts {
  http: string;
  https: string;
}

/** Used when the global config does not say otherwise */
const DEFAULT_ROUTER_PORTS: RouterPorts = { http: "80", https: "443" };

/**
 * Read the ports ddev-router serves projects on.
 *
 * Traefik names an entry point after its port, so these decide what the
 * catch-all routers and the auth middleware must attach to. Hardcoding 80 and
 * 443 is wrong on any server where the router was moved — which is every
 * server running a host ingress in front of it.
 */
export function readRouterPorts(io: SetupIo = nodeIo): RouterPorts {
  const output = io.execSilent("su - ddev -c 'ddev config global'");

  const read = (key: string, fallback: string): string =>
    new RegExp(`^${key}=(\\d+)$`, "m").exec(output)?.[1] ?? fallback;

  return {
    http: read("router-http-port", DEFAULT_ROUTER_PORTS.http),
    https: read("router-https-port", DEFAULT_ROUTER_PORTS.https),
  };
}

/** Where the agent writes the Traefik files it owns. */
export const TRAEFIK_DIR = "/home/ddev/.ddev/traefik";

/** Static config the agent owns, merged by DDEV into .static_config.yaml. */
export const STATIC_CONFIG = `${TRAEFIK_DIR}/static_config.ppreview.yaml`;

/** Wildcard TLS store, read before DDEV's own default_config.yaml. */
export const TLS_STORE_CONFIG = `${TRAEFIK_DIR}/custom-global-config/0-ppreview-tls.yaml`;

/**
 * Router compose override: the restart policy, and the DNS provider
 * credentials where a DNS provider is configured.
 */
export const ROUTER_COMPOSE_OVERRIDE = "/home/ddev/.ddev/router-compose.ppreview.yaml";

/**
 * ppreview's copy of the router health check, mounted over `/healthcheck.sh`
 * by the router compose override. See `templates/router-healthcheck.sh`.
 */
export const ROUTER_HEALTHCHECK = "/home/ddev/.ddev/router-healthcheck.ppreview.sh";

/** Name of the DNS-01 resolver the agent adds to Traefik. */
export const DNS_RESOLVER = "acme-dns";

/** What buildStaticConfig needs to emit the DNS-01 resolver. */
export interface TlsResolverOptions {
  /** lego provider name, e.g. "cloudflare" */
  provider: string;
  /** Account email — Let's Encrypt refuses a registration without one */
  email: string;
  /** ACME CA directory URL; the provider default is used when omitted */
  caServer?: string;
}

/**
 * Build the static config attaching forward auth to every entry point.
 *
 * The error page middleware stays on the web entry points only: a 502 from a
 * stopped project should show the waiting page, while a tool port has nothing
 * to wait for.
 *
 * With `tls`, a DNS-01 certificate resolver is added. It is only ever used by
 * the default TLS store (see buildTlsStoreConfig): DDEV keeps writing
 * `certResolver: acme-tlsChallenge` on every project router, and Traefik
 * skips those requests once the default store holds a certificate matching
 * the host with wildcard semantics.
 *
 * The propagation check is disabled on purpose. lego sets two TXT values at
 * the same name, one for `<tld>` and one for `*.<tld>`, then asks public
 * resolvers for each. A resolver that answered between the two writes caches
 * the partial answer for the record TTL — 120s on Cloudflare, longer than
 * lego's check window — and the order fails with "NS 9.9.9.9:53 did not
 * return the expected TXT record" although both records were correct. That
 * was seen on a live server; the staging run had passed by timing luck.
 * Let's Encrypt resolves authoritatively itself, so the check adds a failure
 * mode without adding safety. `PropagationWait(delay, skipCheck)` sleeps the
 * delay and then skips the check, so the 30s covers propagation to the
 * provider's edges before the CA looks.
 */
export function buildStaticConfig(
  toolPorts: string[],
  routerPorts: RouterPorts = DEFAULT_ROUTER_PORTS,
  tls?: TlsResolverOptions,
): string {
  const webEntryPoint = (name: string) => `  ${name}:
    http:
      middlewares:
        - ppreview-auth@file
        - ppreview-errors@file
`;

  const toolEntryPoint = (port: string) => `  http-${port}:
    http:
      middlewares:
        - ppreview-auth@file
`;

  // A tool port that happens to equal a router port must not be emitted
  // twice: a duplicate key makes the whole static config invalid
  const web = [routerPorts.http, routerPorts.https];
  const tools = toolPorts.filter((port) => !web.includes(port));

  const entryPoints = `entryPoints:
${web.map((port) => webEntryPoint(`http-${port}`)).join("")}${tools.map(toolEntryPoint).join("")}`;

  if (!tls) {
    return entryPoints;
  }

  return `${entryPoints}
certificatesResolvers:
  ${DNS_RESOLVER}:
    acme:
      email: "${escapeYamlDouble(tls.email)}"
      storage: /mnt/ddev-global-cache/traefik/${DNS_RESOLVER}.json
${tls.caServer ? `      caServer: "${escapeYamlDouble(tls.caServer)}"\n` : ""}      dnsChallenge:
        provider: "${escapeYamlDouble(tls.provider)}"
        propagation:
          delayBeforeChecks: 30s
          disableChecks: true
`;
}

/**
 * Read the ports whose entry point carries forward auth in the static config
 * on disk.
 *
 * The Docker firewall opens a DDEV tool port only when this returns it, so a
 * port is never open without `ppreview-auth@file`. The file is the source, not
 * `readToolPorts()`: DDEV's global config can change after the static config
 * was written, and then the two lists would differ. Returns an empty list
 * when the file does not exist.
 */
export function readAuthenticatedPorts(io: SetupIo = nodeIo): string[] {
  if (!io.fileExists(STATIC_CONFIG)) {
    return [];
  }

  const ports = new Set<string>();
  let inEntryPoints = false;
  let entryPoint: string | null = null;

  for (const line of io.readFile(STATIC_CONFIG).split("\n")) {
    const match = /^ {2}http-(\d+):$/.exec(line);

    if (/^\S/.test(line)) {
      // A top-level key starts or ends the entryPoints section
      inEntryPoints = line === "entryPoints:";
      entryPoint = null;
    } else if (!inEntryPoints) {
      continue;
    } else if (/^ {2}\S/.test(line)) {
      // Each entry point starts at two spaces; only http-<port> ones count
      entryPoint = match?.[1] ?? null;
    } else if (entryPoint && line.trim() === "- ppreview-auth@file") {
      ports.add(entryPoint);
    }
  }

  return [...ports];
}

/**
 * Build the default TLS store holding the wildcard certificate.
 *
 * Traefik's file provider keeps the first `tls.stores.default` it reads in
 * directory order and logs "TLS store default already configured, skipping"
 * for every later file. DDEV writes an empty one in `default_config.yaml`,
 * so this has to be read first — hence the `0-` prefix on the file name.
 *
 * `domains` (`[tls] domains`) are the other domains of the projects, the
 * ones a `project_tld` or an `additional_fqdns` entry gives. A store has
 * one `defaultGeneratedCert` with one `domain` (one `main` and its
 * `sans`), so each domain and its wildcard become more names of the same
 * certificate. Traefik asks for it in one ACME order: when the provider
 * cannot write the TXT record of one name, the order fails, and Traefik keeps
 * serving the certificate it had before from `acme-dns.json`.
 */
export function buildTlsStoreConfig(tld: string, domains: string[] = []): string {
  const names = [`*.${tld}`];

  for (const domain of domains) {
    if (domain === tld) continue;
    names.push(domain, `*.${domain}`);
  }

  const sans = [...new Set(names)]
    .map((name) => `            - "${escapeYamlDouble(name)}"\n`)
    .join("");

  return `# ppreview: wildcard certificate served to every host without its own
#
# Read before DDEV's default_config.yaml — Traefik keeps the first default
# store it sees, so the file name has to sort first.
tls:
  stores:
    default:
      defaultGeneratedCert:
        resolver: ${DNS_RESOLVER}
        domain:
          main: "${escapeYamlDouble(tld)}"
          sans:
${sans}`;
}

/**
 * Build the router compose override: the restart policy, plus the provider
 * credentials when there are any.
 *
 * DDEV's router compose template sets `restart: "no"`, so Docker does not
 * start ddev-router again after a reboot. Without the router no request
 * reaches the agent, and the waiting page cannot start any project. With
 * `unless-stopped`, Docker starts it again at boot; `ddev poweroff` removes
 * the container, so a router stopped on purpose stays stopped.
 *
 * lego reads the credentials from the router container's environment, so
 * they cannot be passed through a config file.
 *
 * The volume mounts ppreview's health check over DDEV's. DDEV's counts the
 * routers Traefik loaded, and Traefik loads one copy of DDEV's fallback
 * routers for each entry point that has ppreview's middlewares: the count
 * never matched, and each `ddev start` waited 60 seconds for the router.
 * `ddev start` runs `/healthcheck.sh` itself, so the file must be replaced,
 * not only the compose `healthcheck.test`.
 *
 * DDEV merges `~/.ddev/router-compose.*.yaml` over its own template with the
 * Compose rules (a later file replaces a single value such as `restart`) and
 * recreates the container from the result, on the next `ddev start` that
 * recreates the router.
 */
export function buildRouterComposeOverride(env: Record<string, string> = {}): string {
  const entries = Object.entries(env);
  const environment = entries.length
    ? `    environment:
${entries.map(([key, value]) => `      - "${key}=${escapeYamlDouble(value)}"`).join("\n")}
`
    : "";

  return `# ppreview: ddev-router restart policy, health check and DNS-01 provider credentials
# Can contain secrets — this file is mode 600.
services:
  ddev-router:
    restart: unless-stopped
    volumes:
      - "${ROUTER_HEALTHCHECK}:/healthcheck.sh:ro"
${environment}`;
}

/** Escape a value for a double-quoted YAML scalar. */
function escapeYamlDouble(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Build the dynamic config: the middlewares, the agent service, and the
 * catch-all routers that hand a stopped project to the waiting page.
 *
 * One catch-all per web entry point, each naming the entry point it serves.
 * A router that names none is instantiated by Traefik on *every* entry point,
 * and DDEV's router health check compares the number of router definitions in
 * its config files against the number Traefik reports. Two unpinned
 * definitions became fourteen instances on a server with six tool entry
 * points, so the counts never matched, the health check waited out its
 * timeout, and every `ddev start` failed after 60 seconds.
 */
export function buildDynamicConfig(
  gatewayIp: string,
  routerPorts: RouterPorts = DEFAULT_ROUTER_PORTS,
): string {
  return `# ppreview: Forward auth middleware definition
http:
  middlewares:
    ppreview-auth:
      forwardAuth:
        address: "http://${gatewayIp}:9876/__auth__"
        authResponseHeaders:
          - "X-Ppreview-Project"

    ppreview-errors:
      errors:
        status:
          - "502"
          - "503"
        service: ppreview-service
        query: "/"

  routers:
    # The lowest priority above DDEV's own fallback routers, which sit at
    # priority 1 since DDEV 1.25.4, and still far below any project router —
    # so a DDEV project router always wins. These only match when none does —
    # which is what a stopped project produces, because DDEV removes that
    # project's router and Traefik would otherwise answer 404. Without them
    # the waiting page never appears and scale-to-zero never restarts
    # anything. Auth is unaffected: it is attached at the entry point, not
    # here, so this cannot reintroduce the bypass that #27 fixed.
    #
    # Priority 1 is not enough any more: DDEV 1.25.4 ships
    # ddev-router-fallback-http and ddev-router-fallback-https with the same
    # PathPrefix(\`/\`) rule at priority 1, pointing at a 404 responder. With
    # equal priority and identical rules Traefik picked DDEV's, so a stopped
    # project answered DDEV's 404 page instead of the waiting page.
    #
    # Each names exactly one entry point. Leaving entryPoints out attaches a
    # router to all of them, which breaks DDEV's router health check — it
    # counts definitions and compares them to what Traefik loaded.
    ppreview-catchall:
      rule: "PathPrefix(\`/\`)"
      entryPoints:
        - http-${routerPorts.http}
      priority: 2
      service: ppreview-service

    # Carries tls, so it only matches the https entry point. The plain one
    # above cannot serve it, and one alone would leave HTTP answering 404.
    ppreview-catchall-tls:
      rule: "PathPrefix(\`/\`)"
      entryPoints:
        - http-${routerPorts.https}
      priority: 2
      service: ppreview-service
      tls: {}

  services:
    ppreview-service:
      loadBalancer:
        servers:
          - url: "http://${gatewayIp}:9876"
`;
}

/** What DDEV knows about Let's Encrypt, read from its global config. */
export interface LetsEncryptSettings {
  enabled: boolean;
  email?: string;
}

/**
 * Read DDEV's Let's Encrypt settings.
 *
 * DDEV owns them — `ddev config global --use-letsencrypt --letsencrypt-email`
 * — so they are the single source of truth for the ACME account, wildcard
 * mode included.
 */
export function readLetsEncryptSettings(io: SetupIo = nodeIo): LetsEncryptSettings {
  const output = io.execSilent("su - ddev -c 'ddev config global'");

  return {
    enabled: /^use-letsencrypt=true$/m.test(output),
    email: /^letsencrypt-email=(.+)$/m.exec(output)?.[1]?.trim() || undefined,
  };
}

/** Read the project TLD from DDEV's global config. */
export function readProjectTld(io: SetupIo = nodeIo): string {
  const output = io.execSilent("su - ddev -c 'ddev config global'");

  return /^project-tld=(.+)$/m.exec(output)?.[1]?.trim() ?? "";
}

/** Options for configureTraefik. */
export interface ConfigureTraefikOptions {
  /**
   * TLS settings. Read from /etc/ppreview/config.toml when omitted, which is
   * what migrations do — setup passes them, since it writes that file later.
   */
  tls?: TlsConfig;
  /** Project TLD. Read from DDEV's global config when omitted. */
  tld?: string;
}

/**
 * Configure Traefik for forward auth, and for the wildcard certificate when
 * a DNS provider is configured.
 *
 * Everything the agent owns in Traefik's configuration is written here, so
 * setup and the migrations share one code path and cannot drift apart.
 */
export function configureTraefik(
  options: ConfigureTraefikOptions = {},
  io: SetupIo = nodeIo,
): void {
  step("Configure Traefik for forward auth");

  // Create custom Traefik config directories
  io.exec(`mkdir -p ${TRAEFIK_DIR}/custom-global-config`, { silent: true });
  io.exec("chown -R ddev:ddev /home/ddev/.ddev", { silent: true });

  // Use the Docker bridge gateway IP instead of host.docker.internal —
  // the latter is not available on Linux without extra Docker configuration.
  const gatewayIp = getDockerGatewayIp(io);

  // Entry point names come from the ports, so both configs need them
  const routerPorts = readRouterPorts(io);

  // Dynamic configuration: the middlewares, the agent service and the
  // catch-all routers. Written to custom-global-config/, which DDEV copies
  // into the ddev-global-cache volume on project start. It used to be written
  // to the traefik root as well, for DDEV versions that watched it — nothing
  // reads that copy on 1.25, and having two made debugging harder.
  const dynamicConfig = buildDynamicConfig(gatewayIp, routerPorts);

  io.writeFile(`${TRAEFIK_DIR}/custom-global-config/ppreview.yaml`, dynamicConfig);
  io.exec(`chown ddev:ddev ${TRAEFIK_DIR}/custom-global-config/ppreview.yaml`, { silent: true });

  const tls = options.tls ?? loadConfig().tls;
  const resolver = tls.dnsProvider
    ? buildTlsResolverOptions(tls, io)
    : undefined;

  // Read and check the TLD before anything is written: a static config that
  // names the resolver without the TLS store behind it is a broken pairing,
  // and there is no reason to leave one on disk when the TLD is missing.
  const tld = resolver ? readWildcardTld(options.tld, io) : "";

  // Static configuration: attaches ppreview-auth to every entry point DDEV
  // publishes, and ppreview-errors to the web ones, so every request goes
  // through auth regardless of which project router handles it.
  // DDEV merges all static_config.*.yaml files into .static_config.yaml on start.
  const staticConfig = buildStaticConfig(readToolPorts(io), routerPorts, resolver);

  io.writeFile(STATIC_CONFIG, staticConfig);
  io.exec(`chown ddev:ddev ${STATIC_CONFIG}`, { silent: true });

  info(`Entry points: http-${routerPorts.http}, http-${routerPorts.https} (web) plus tool ports`);

  // Written on every server: it carries the router restart policy and the
  // health check mount, and the provider credentials only where the wildcard
  // certificate needs them
  writeRouterHealthcheck(io);
  writeRouterComposeOverride(resolver ? tls.dnsEnv : {}, io);

  if (resolver) {
    writeWildcardFiles(tls, tld, io);
  } else {
    removeWildcardFiles(io);
  }

  success("Traefik configured with ppreview middleware");
}

/**
 * Names of the running DDEV projects.
 *
 * `ddev list -j` is the only source that knows: `project_list.yaml`, which the
 * agent watches for discovery, records every project DDEV has ever seen but
 * carries no live status — a project stopped an hour ago still sits there.
 * `ddev list -j` asks Docker, and wraps the entries in a `raw` array.
 */
export function findRunningProjects(io: SetupIo = nodeIo): string[] {
  const output = io.execSilent("su - ddev -c 'ddev list -j'");

  if (!output) {
    return [];
  }

  try {
    const parsed = JSON.parse(output) as { raw?: { name?: string; status?: string }[] };
    return (parsed.raw ?? [])
      .filter((project) => project.status === "running" && project.name)
      .map((project) => project.name as string);
  } catch {
    // A DDEV that answers something other than JSON is not worth guessing at
    return [];
  }
}

/**
 * Name of one running DDEV project, or null when none runs.
 *
 * Used to push a changed global Traefik config into the running router: DDEV
 * copies `custom-global-config/*.yaml` into it on any `ddev start`, so
 * starting a project that is already running is enough, and nothing that is
 * serving traffic has to be stopped.
 */
export function findRunningProject(io: SetupIo = nodeIo): string | null {
  return findRunningProjects(io)[0] ?? null;
}

/**
 * Turn the agent's TLS config into what the static config needs.
 *
 * The ACME account comes from DDEV: a resolver without an email is refused by
 * Let's Encrypt, and `use_letsencrypt=false` means DDEV is also stripping the
 * certificate resolver from the project routers.
 */
function buildTlsResolverOptions(tls: TlsConfig, io: SetupIo): TlsResolverOptions {
  const letsEncrypt = readLetsEncryptSettings(io);

  if (!letsEncrypt.enabled || !letsEncrypt.email) {
    throw new Error(
      "tls.dns_provider needs Let's Encrypt enabled in DDEV with an account email.\n" +
        "  Run setup again with --email=<address>, or unset tls.dns_provider.",
    );
  }

  return {
    provider: tls.dnsProvider!,
    email: letsEncrypt.email,
    caServer: tls.caServer,
  };
}

/** Read the TLD the wildcard certificate covers, or fail before any write. */
function readWildcardTld(configured: string | undefined, io: SetupIo): string {
  const tld = configured || readProjectTld(io);

  if (!tld) {
    throw new Error(
      "Cannot configure the wildcard certificate: no project TLD is set in DDEV",
    );
  }

  return tld;
}

/** Write the wildcard TLS store. */
function writeWildcardFiles(tls: TlsConfig, tld: string, io: SetupIo): void {
  io.writeFile(TLS_STORE_CONFIG, buildTlsStoreConfig(tld, tls.domains));
  io.exec(`chown ddev:ddev ${TLS_STORE_CONFIG}`, { silent: true });

  const domains = [tld, ...(tls.domains ?? []).filter((domain) => domain !== tld)];
  success(
    `Wildcard certificate: ${domains.map((domain) => `*.${domain}`).join(", ")} via the ${tls.dnsProvider} DNS-01 provider`,
  );
}

/** What applyTlsStore did. */
export type ApplyTlsStoreResult = "skipped" | "unchanged" | "dry-run" | "written" | "applied";

/**
 * Write the default TLS store again when `[tls] domains` changed, and push
 * it into the running router.
 *
 * `ppreview agent upgrade` runs this at each run, so a changed list of
 * domains reaches Traefik without a setup run. Only the store changes: the
 * resolver and the credentials stay as they are, so the router is not
 * recreated. DDEV copies `custom-global-config/` into the router at each
 * `ddev start`, and starting a running project is enough for that. With no
 * running project, the next start applies it.
 *
 * Does nothing without a DNS provider, or before the store exists: setup and
 * migration 0016 write it the first time, with the resolver it needs.
 */
export function applyTlsStore(
  io: SetupIo = nodeIo,
  tls: TlsConfig = loadConfig().tls,
  dryRun = false,
): ApplyTlsStoreResult {
  if (!tls.dnsProvider || !io.fileExists(TLS_STORE_CONFIG)) {
    info("No wildcard certificate configured — skipping");
    return "skipped";
  }

  const tld = readProjectTld(io) || loadConfig().tld;

  if (!tld) {
    info("No project TLD in DDEV — skipping");
    return "skipped";
  }

  const wanted = buildTlsStoreConfig(tld, tls.domains);

  if (io.readFile(TLS_STORE_CONFIG) === wanted) {
    success("TLS store up to date");
    return "unchanged";
  }

  if (dryRun) {
    info(`Would write ${TLS_STORE_CONFIG} for: ${[tld, ...(tls.domains ?? [])].join(", ")}`);
    return "dry-run";
  }

  writeWildcardFiles(tls, tld, io);

  const project = findRunningProject(io);

  if (!project) {
    info("No running project — the next project start applies the TLS store");
    return "written";
  }

  io.exec(`su - ddev -c 'DDEV_NONINTERACTIVE=true ddev start ${project}'`, { silent: true });
  success(`TLS store pushed to the router (ddev start ${project})`);

  return "applied";
}

/** Remove the wildcard TLS store where no DNS provider is configured. */
function removeWildcardFiles(io: SetupIo): void {
  if (io.fileExists(TLS_STORE_CONFIG)) {
    io.exec(`rm -f ${TLS_STORE_CONFIG}`, { silent: true });
  }
}

/**
 * Write the router compose override, with the provider credentials in `env`.
 *
 * Can hold the provider token: created empty and mode 600 first, so the
 * credentials never exist on disk under the umask default. `install`
 * truncates an existing file and resets its mode, and the later write keeps
 * it.
 */
export function writeRouterComposeOverride(
  env: Record<string, string>,
  io: SetupIo = nodeIo,
): void {
  io.exec(`install -m 600 -o ddev -g ddev /dev/null ${ROUTER_COMPOSE_OVERRIDE}`, {
    silent: true,
  });
  io.writeFile(ROUTER_COMPOSE_OVERRIDE, buildRouterComposeOverride(env));
}

/**
 * Write ppreview's router health check, which the router compose override
 * mounts over DDEV's.
 *
 * Mode 755: Docker keeps the mode of a bind-mounted file, and the router runs
 * the script directly.
 */
export function writeRouterHealthcheck(io: SetupIo = nodeIo): void {
  io.writeFile(ROUTER_HEALTHCHECK, ROUTER_HEALTHCHECK_SCRIPT);
  io.exec(`chown ddev:ddev ${ROUTER_HEALTHCHECK}`, { silent: true });
  io.exec(`chmod 755 ${ROUTER_HEALTHCHECK}`, { silent: true });
}
