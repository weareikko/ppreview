import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildStaticConfig,
  buildTlsStoreConfig,
  buildRouterComposeOverride,
  applyTlsStore,
  configureTraefik,
  readLetsEncryptSettings,
  readProjectTld,
  ROUTER_COMPOSE_OVERRIDE,
  TLS_STORE_CONFIG,
} from "../../src/agent/setup/ddev.js";
import { createAgentConfig } from "../../src/agent/setup/agent.js";
import { warnIfWildcardNotApplied } from "../../src/agent/utils/tls.js";
import { certificateCovers, hasCertificateFor } from "../../src/agent/setup/audit.js";
import {
  findRouterContainer,
  runWildcardMigration,
} from "../../src/agent/setup/migrations/0016__wildcard_dns_challenge.js";
import { loadConfig, validateConfig } from "../../src/agent/utils/config.js";
import { createFakeIo } from "./helpers/fake-io.js";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const STATIC_CONFIG = "/home/ddev/.ddev/traefik/static_config.ppreview.yaml";
const GLOBAL_CONFIG = "su - ddev -c 'ddev config global'";

/** A DDEV global config with Let's Encrypt on, as setup --email leaves it. */
const LETS_ENCRYPT_ON = [
  "project-tld=previews.example.com",
  "use-letsencrypt=true",
  "letsencrypt-email=admin@example.com",
  "router-http-port=80",
  "router-https-port=443",
].join("\n");

describe("buildStaticConfig with a DNS-01 resolver", () => {
  const tls = { provider: "cloudflare", email: "admin@example.com" };

  it("keeps the entry points and adds the resolver", () => {
    const config = buildStaticConfig([], { http: "80", https: "443" }, tls);

    expect(config).toContain("  http-443:");
    expect(config).toContain("certificatesResolvers:");
    expect(config).toContain("  acme-dns:");
    expect(config).toContain('provider: "cloudflare"');
    expect(config).toContain('email: "admin@example.com"');
  });

  it("keeps the resolver storage apart from DDEV's own acme.json", () => {
    // Sharing the file would mix the per-host certificates with the wildcard
    expect(buildStaticConfig([], undefined, tls)).toContain(
      "storage: /mnt/ddev-global-cache/traefik/acme-dns.json",
    );
  });

  it("waits instead of checking the challenge record itself", () => {
    // Public resolvers cache the first of the two TXT values lego writes and
    // fail the order; Let's Encrypt resolves authoritatively anyway
    const config = buildStaticConfig([], undefined, tls);

    expect(config).toContain("        propagation:");
    expect(config).toContain("          delayBeforeChecks: 30s");
    expect(config).toContain("          disableChecks: true");
    expect(config).not.toContain("        resolvers:");
  });

  it("omits caServer unless one is configured", () => {
    expect(buildStaticConfig([], undefined, tls)).not.toContain("caServer");
  });

  it("emits caServer when one is configured", () => {
    const config = buildStaticConfig([], undefined, {
      ...tls,
      caServer: "https://acme-staging-v02.api.letsencrypt.org/directory",
    });

    expect(config).toContain(
      'caServer: "https://acme-staging-v02.api.letsencrypt.org/directory"',
    );
    // The key after it must stay at the same indentation
    expect(config).toContain("      dnsChallenge:");
  });

  it("adds nothing without tls options", () => {
    expect(buildStaticConfig(["8025"])).not.toContain("certificatesResolvers");
  });
});

describe("buildTlsStoreConfig", () => {
  it("asks for the TLD and its wildcard", () => {
    const config = buildTlsStoreConfig("previews.example.com");

    expect(config).toContain('main: "previews.example.com"');
    expect(config).toContain('- "*.previews.example.com"');
  });

  it("points the store at the DNS-01 resolver", () => {
    expect(buildTlsStoreConfig("example.com")).toContain("resolver: acme-dns");
  });

  it("defines the default store", () => {
    // Traefik serves defaultGeneratedCert to every host without its own
    const config = buildTlsStoreConfig("example.com");

    expect(config).toContain("stores:");
    expect(config).toContain("    default:");
    expect(config).toContain("      defaultGeneratedCert:");
  });
});

describe("buildRouterComposeOverride", () => {
  it("passes each credential to the router container", () => {
    const config = buildRouterComposeOverride({
      CF_DNS_API_TOKEN: "secret",
      CF_ZONE_API_TOKEN: "other",
    });

    expect(config).toContain("  ddev-router:");
    expect(config).toContain('      - "CF_DNS_API_TOKEN=secret"');
    expect(config).toContain('      - "CF_ZONE_API_TOKEN=other"');
  });

  it("escapes a value that would break the YAML scalar", () => {
    const config = buildRouterComposeOverride({ TOKEN: 'a"b\\c' });

    expect(config).toContain('- "TOKEN=a\\"b\\\\c"');
  });

  it("makes Docker start the router again after a reboot", () => {
    // DDEV's template sets restart: "no", and the override replaces it
    expect(buildRouterComposeOverride({ TOKEN: "x" })).toContain(
      "  ddev-router:\n    restart: unless-stopped\n",
    );
  });

  it("has no environment without credentials", () => {
    const config = buildRouterComposeOverride();

    expect(config).toContain("    restart: unless-stopped");
    expect(config).not.toContain("environment:");
  });
});

describe("readLetsEncryptSettings", () => {
  it("reads the account from DDEV's global config", () => {
    const io = createFakeIo({ output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON } });

    expect(readLetsEncryptSettings(io)).toEqual({
      enabled: true,
      email: "admin@example.com",
    });
  });

  it("reports Let's Encrypt off", () => {
    const io = createFakeIo({
      output: { [GLOBAL_CONFIG]: "use-letsencrypt=false\n" },
    });

    expect(readLetsEncryptSettings(io).enabled).toBe(false);
  });

  it("reports nothing when the config cannot be read", () => {
    const io = createFakeIo({ fails: [GLOBAL_CONFIG] });

    expect(readLetsEncryptSettings(io)).toEqual({ enabled: false, email: undefined });
  });
});

describe("readProjectTld", () => {
  it("reads the TLD from DDEV's global config", () => {
    const io = createFakeIo({ output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON } });

    expect(readProjectTld(io)).toBe("previews.example.com");
  });

  it("returns an empty string when DDEV says nothing", () => {
    expect(readProjectTld(createFakeIo())).toBe("");
  });
});

describe("configureTraefik with a DNS provider", () => {
  const tls = { dnsProvider: "cloudflare", dnsEnv: { CF_DNS_API_TOKEN: "secret" } };

  function configure(extra: Parameters<typeof createFakeIo>[0] = {}) {
    const io = createFakeIo({
      output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON },
      ...extra,
    });

    configureTraefik({ tls }, io);

    return io;
  }

  it("writes the resolver into the static config", () => {
    expect(configure().written(STATIC_CONFIG)).toContain("acme-dns:");
  });

  it("writes the TLS store to a file Traefik reads before DDEV's", () => {
    // The file provider keeps the first default store it sees, and DDEV's
    // default_config.yaml holds an empty one
    const io = configure();

    expect(TLS_STORE_CONFIG).toContain("custom-global-config/0-ppreview-tls.yaml");
    expect(io.written(TLS_STORE_CONFIG)).toContain('main: "previews.example.com"');
  });

  it("writes the credentials to the router compose override, mode 600", () => {
    const io = configure();

    expect(io.written(ROUTER_COMPOSE_OVERRIDE)).toContain("CF_DNS_API_TOKEN=secret");
    expect(io.written(ROUTER_COMPOSE_OVERRIDE)).toContain("restart: unless-stopped");
    // Created empty and restricted first: a chmod after the write would
    // leave the token readable by everyone for as long as it takes
    expect(
      io.ran(`install -m 600 -o ddev -g ddev /dev/null ${ROUTER_COMPOSE_OVERRIDE}`),
    ).toBe(true);
  });

  it("quotes the provider name in the static config", () => {
    // The name is not validated, and an unquoted YAML scalar holding a colon
    // or a newline would inject keys into the resolver
    const io = createFakeIo({ output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON } });

    configureTraefik({ tls: { ...tls, dnsProvider: 'x", a: "b' } }, io);

    expect(io.written(STATIC_CONFIG)).toContain('provider: "x\\", a: \\"b"');
  });

  it("uses the TLD it is given over DDEV's", () => {
    const io = createFakeIo({ output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON } });

    configureTraefik({ tls, tld: "other.example.com" }, io);

    expect(io.written(TLS_STORE_CONFIG)).toContain('main: "other.example.com"');
  });

  it("refuses to run with Let's Encrypt disabled", () => {
    // Without an account email Let's Encrypt rejects the registration, and
    // failing here says so instead of leaving an ACME error in a router log
    const io = createFakeIo({
      output: { [GLOBAL_CONFIG]: "project-tld=x.example.com\nuse-letsencrypt=false" },
    });

    expect(() => configureTraefik({ tls }, io)).toThrow(/--email/);
  });

  it("refuses to run when DDEV has no TLD", () => {
    const io = createFakeIo({
      output: {
        [GLOBAL_CONFIG]: "use-letsencrypt=true\nletsencrypt-email=admin@example.com",
      },
    });

    expect(() => configureTraefik({ tls }, io)).toThrow(/TLD/);
  });
});

describe("configureTraefik without a DNS provider", () => {
  it("writes no wildcard files", () => {
    const io = createFakeIo({ output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON } });

    configureTraefik({ tls: { dnsEnv: {} } }, io);

    expect(io.writes.has(TLS_STORE_CONFIG)).toBe(false);
    expect(io.written(STATIC_CONFIG)).not.toContain("acme-dns");
  });

  it("writes the router restart policy without credentials", () => {
    // Every server needs the router back after a reboot, not only the ones
    // with a wildcard certificate
    const io = createFakeIo({ output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON } });

    configureTraefik({ tls: { dnsEnv: {} } }, io);

    const override = io.written(ROUTER_COMPOSE_OVERRIDE);
    expect(override).toContain("    restart: unless-stopped");
    expect(override).not.toContain("environment:");
  });

  it("removes the TLS store left by an earlier run, and the credentials", () => {
    // No compatibility path: the resolver is gone from the static config, so
    // a store pointing at it would leave every host on the default certificate
    const io = createFakeIo({
      output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON },
      files: {
        [TLS_STORE_CONFIG]: "tls:\n",
        [ROUTER_COMPOSE_OVERRIDE]: 'services:\n  ddev-router:\n    environment:\n      - "CF_DNS_API_TOKEN=secret"\n',
      },
    });

    configureTraefik({ tls: { dnsEnv: {} } }, io);

    expect(io.ran(`rm -f ${TLS_STORE_CONFIG}`)).toBe(true);
    expect(io.written(ROUTER_COMPOSE_OVERRIDE)).not.toContain("CF_DNS_API_TOKEN");
  });
});

describe("createAgentConfig with a DNS provider", () => {
  it("writes the [tls] section", () => {
    const io = createFakeIo();

    createAgentConfig(
      {
        tld: "previews.example.com",
        dnsProvider: "cloudflare",
        dnsEnv: { CF_DNS_API_TOKEN: "secret" },
      },
      io,
    );

    const config = io.written("/etc/ppreview/config.toml");

    expect(config).toContain("[tls]");
    expect(config).toContain('dns_provider = "cloudflare"');
    expect(config).toContain("[tls.dns_env]");
    expect(config).toContain('CF_DNS_API_TOKEN = "secret"');
  });

  it("writes no [tls] section without a provider", () => {
    const io = createFakeIo();

    createAgentConfig({ tld: "previews.example.com" }, io);

    expect(io.written("/etc/ppreview/config.toml")).not.toContain("[tls]");
  });

  it("escapes the provider name it was given", () => {
    // The name is never validated, and an unescaped quote would close the
    // TOML string and let the rest of the value add keys of its own
    const io = createFakeIo();

    createAgentConfig(
      { tld: "previews.example.com", dnsProvider: 'x"\nport = 1', dnsEnv: {} },
      io,
    );

    expect(io.written("/etc/ppreview/config.toml")).toContain(
      'dns_provider = "x\\"\\nport = 1"',
    );
  });

  it("leaves an existing config alone", () => {
    const io = createFakeIo({ files: { "/etc/ppreview/config.toml": "tld = 'x'\n" } });

    createAgentConfig(
      { tld: "previews.example.com", dnsProvider: "cloudflare", dnsEnv: {} },
      io,
    );

    expect(io.writes.has("/etc/ppreview/config.toml")).toBe(false);
  });

  it("masks the credentials in the snippet printed for an existing config", () => {
    // The snippet goes to the terminal and to the CI job log of whoever ran
    // `ppreview setup` — a provider token belongs in neither
    const io = createFakeIo({ files: { "/etc/ppreview/config.toml": "tld = 'x'\n" } });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    createAgentConfig(
      {
        tld: "previews.example.com",
        dnsProvider: "cloudflare",
        dnsEnv: { CF_DNS_API_TOKEN: "secret" },
      },
      io,
    );

    const printed = log.mock.calls.map((call) => call.join(" ")).join("\n");
    log.mockRestore();

    expect(printed).toContain("[tls.dns_env]");
    expect(printed).toContain("REPLACE_ME");
    expect(printed).not.toContain("secret");
  });
});

describe("loadConfig tls section", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ppreview-tls-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function load(body: string) {
    const path = join(dir, "config.toml");
    writeFileSync(path, `tld = "example.com"\n${body}\n`);
    return loadConfig(path);
  }

  it("defaults to no provider and no credentials", () => {
    expect(load("").tls).toEqual({ dnsEnv: {} });
  });

  it("keeps the defaults when the table holds nothing usable", () => {
    // An empty [tls] is not a provider: the resolver must stay off
    const { tls } = load("[tls]");

    expect(tls).toEqual({ dnsProvider: undefined, caServer: undefined, dnsEnv: {} });
  });

  it("leaves ca_server unset when none is given", () => {
    // Traefik then uses lego's default, which is the production CA
    const { tls } = load(['[tls]', 'dns_provider = "cloudflare"'].join("\n"));

    expect(tls.caServer).toBeUndefined();
  });

  it("rejects a credential that is not a string", () => {
    // Taken as read rather than coerced, so the error names the key
    const config = load(["[tls.dns_env]", "CF_DNS_API_TOKEN = 1234"].join("\n"));

    expect(validateConfig(config)).toContain("tls.dns_env.CF_DNS_API_TOKEN must be a string");
  });

  it("rejects a key that is not an environment variable name", () => {
    const config = load(["[tls.dns_env]", '"CF-TOKEN" = "secret"'].join("\n"));

    expect(validateConfig(config)).toContain(
      'tls.dns_env key "CF-TOKEN" is not a valid environment variable name',
    );
  });

  it("accepts a well-formed credential", () => {
    const config = load(["[tls.dns_env]", 'CF_DNS_API_TOKEN = "secret"'].join("\n"));

    expect(validateConfig(config)).toEqual([]);
  });

  it("reads the provider, the CA server and the credentials", () => {
    const { tls } = load(
      [
        "[tls]",
        'dns_provider = "cloudflare"',
        'ca_server = "https://acme-staging-v02.api.letsencrypt.org/directory"',
        "[tls.dns_env]",
        'CF_DNS_API_TOKEN = "secret"',
      ].join("\n"),
    );

    expect(tls.dnsProvider).toBe("cloudflare");
    expect(tls.caServer).toBe(
      "https://acme-staging-v02.api.letsencrypt.org/directory",
    );
    expect(tls.dnsEnv).toEqual({ CF_DNS_API_TOKEN: "secret" });
  });
});

describe("warnIfWildcardNotApplied", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ppreview-warn-"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const config = (dnsProvider?: string) =>
    ({ tls: { dnsProvider, dnsEnv: {} } }) as Parameters<
      typeof warnIfWildcardNotApplied
    >[0];

  it("warns when the config asks for a wildcard Traefik never got", () => {
    const path = join(dir, "static_config.ppreview.yaml");
    writeFileSync(path, "entryPoints:\n");

    expect(warnIfWildcardNotApplied(config("cloudflare"), path)).toBe(true);
  });

  it("warns when the static config is missing entirely", () => {
    expect(
      warnIfWildcardNotApplied(config("cloudflare"), join(dir, "missing.yaml")),
    ).toBe(true);
  });

  it("stays quiet once the resolver is configured", () => {
    const path = join(dir, "static_config.ppreview.yaml");
    writeFileSync(path, "certificatesResolvers:\n  acme-dns:\n");

    expect(warnIfWildcardNotApplied(config("cloudflare"), path)).toBe(false);
  });

  it("stays quiet when no provider is configured", () => {
    expect(warnIfWildcardNotApplied(config(), join(dir, "missing.yaml"))).toBe(false);
  });
});

describe("hasCertificateFor", () => {
  const storage = JSON.stringify({
    "acme-dns": {
      Certificates: [
        { domain: { main: "previews.example.com", sans: ["*.previews.example.com"] } },
      ],
    },
  });

  it("finds the wildcard certificate", () => {
    expect(hasCertificateFor(storage, "previews.example.com")).toBe(true);
  });

  it("does not match another domain", () => {
    expect(hasCertificateFor(storage, "other.example.com")).toBe(false);
  });

  it("handles an empty or broken store", () => {
    expect(hasCertificateFor("", "example.com")).toBe(false);
    expect(hasCertificateFor("{}", "example.com")).toBe(false);
    expect(hasCertificateFor('{"acme-dns":{}}', "example.com")).toBe(false);
  });
});

describe("findRouterContainer", () => {
  const PS = "docker ps -aq --filter label=com.docker.compose.service=ddev-router";

  it("takes the first id the compose label matches", () => {
    // The name is not usable: a failed recreation leaves `<id>_ddev-router`
    const io = createFakeIo({ output: { [PS]: "abc123\ndef456\n" } });

    expect(findRouterContainer(io)).toBe("abc123");
  });

  it("reports nothing when no router container exists", () => {
    expect(findRouterContainer(createFakeIo())).toBeUndefined();
  });
});

describe("migration 0016", () => {
  const tls = { dnsProvider: "cloudflare", dnsEnv: { CF_DNS_API_TOKEN: "secret" } };
  const LIST = "ddev list -j";
  const PS = "docker ps -aq --filter label=com.docker.compose.service=ddev-router";

  const running = JSON.stringify({ raw: [{ name: "preview-1", status: "running" }] });

  function fakeIo(extra: Parameters<typeof createFakeIo>[0] = {}) {
    return createFakeIo({
      ...extra,
      output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON, ...extra.output },
    });
  }

  it("writes nothing without a DNS provider", () => {
    const io = fakeIo();

    runWildcardMigration(io, { dnsEnv: {} });

    expect(io.writes.size).toBe(0);
    expect(io.commands).toEqual([]);
  });

  it("does nothing once the three files are in place", () => {
    const io = fakeIo({
      files: {
        [STATIC_CONFIG]: "certificatesResolvers:\n  acme-dns:\n",
        [TLS_STORE_CONFIG]: "tls:\n",
        [ROUTER_COMPOSE_OVERRIDE]: "services:\n",
      },
    });

    runWildcardMigration(io, tls);

    expect(io.writes.size).toBe(0);
  });

  it("runs again when the static config names no resolver", () => {
    // The pairing is what matters: a store without its resolver is broken
    const io = fakeIo({
      files: {
        [STATIC_CONFIG]: "entryPoints:\n",
        [TLS_STORE_CONFIG]: "tls:\n",
        [ROUTER_COMPOSE_OVERRIDE]: "services:\n",
      },
      output: { [LIST]: running },
    });

    runWildcardMigration(io, tls);

    expect(io.written(STATIC_CONFIG)).toContain("acme-dns:");
  });

  it("writes the files, recreates the router and starts a running project", () => {
    const io = fakeIo({ output: { [LIST]: running, [PS]: "abc123" } });

    runWildcardMigration(io, tls);

    expect(io.written(TLS_STORE_CONFIG)).toContain('main: "previews.example.com"');
    expect(io.written(ROUTER_COMPOSE_OVERRIDE)).toContain("CF_DNS_API_TOKEN=secret");
    // Removed, not restarted: DDEV reads router-compose.*.yaml only when it
    // recreates the container
    expect(io.ran("docker rm -f abc123")).toBe(true);
    expect(io.ran("ddev start preview-1")).toBe(true);
  });

  it("starts the project even when no router container is found", () => {
    const io = fakeIo({ output: { [LIST]: running } });

    runWildcardMigration(io, tls);

    expect(io.ran("docker rm -f")).toBe(false);
    expect(io.ran("ddev start preview-1")).toBe(true);
  });

  it("writes the files but starts nothing when no project is running", () => {
    const io = fakeIo({
      output: { [LIST]: JSON.stringify({ raw: [{ name: "x", status: "stopped" }] }) },
    });

    runWildcardMigration(io, tls);

    expect(io.written(TLS_STORE_CONFIG)).toContain("previews.example.com");
    expect(io.ran("ddev start")).toBe(false);
  });
});

describe("[tls] domains", () => {
  const STORE_FOR_TLD = buildTlsStoreConfig("previews.example.com");

  describe("buildTlsStoreConfig", () => {
    it("adds each domain and its wildcard to the certificate of the TLD", () => {
      const config = buildTlsStoreConfig("previews.example.com", ["example.org", "demo.example.net"]);

      expect(config).toContain('main: "previews.example.com"');
      expect(config).toContain(
        [
          "          sans:",
          '            - "*.previews.example.com"',
          '            - "example.org"',
          '            - "*.example.org"',
          '            - "demo.example.net"',
          '            - "*.demo.example.net"',
          "",
        ].join("\n"),
      );
    });

    it("leaves out the TLD and a domain listed twice", () => {
      const config = buildTlsStoreConfig("previews.example.com", [
        "previews.example.com",
        "example.org",
        "example.org",
      ]);

      expect(config.match(/"\*\.example\.org"/g)).toHaveLength(1);
      expect(config.match(/"\*\.previews\.example\.com"/g)).toHaveLength(1);
    });

    it("writes the same file as before without domains", () => {
      // An existing server sees no change, so an upgrade pushes nothing
      expect(buildTlsStoreConfig("previews.example.com", [])).toBe(STORE_FOR_TLD);
      expect(STORE_FOR_TLD.endsWith('          sans:\n            - "*.previews.example.com"\n')).toBe(true);
    });
  });

  describe("loadConfig and validateConfig", () => {
    let dir = "";

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "ppreview-tls-domains-"));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    function load(body: string) {
      const path = join(dir, "config.toml");
      writeFileSync(path, `tld = "previews.example.com"\n${body}\n`);
      return loadConfig(path);
    }

    it("reads the list", () => {
      const config = load(['[tls]', 'dns_provider = "cloudflare"', 'domains = ["example.org"]'].join("\n"));

      expect(config.tls.domains).toEqual(["example.org"]);
      expect(validateConfig(config)).toEqual([]);
    });

    it("has no list by default", () => {
      expect(load('[tls]\ndns_provider = "cloudflare"').tls.domains).toBeUndefined();
    });

    it("rejects a list without a DNS provider", () => {
      const config = load(['[tls]', 'domains = ["example.org"]'].join("\n"));

      expect(validateConfig(config)).toContain(
        "tls.domains needs tls.dns_provider: only a DNS-01 challenge can issue a wildcard certificate",
      );
    });

    it("rejects a wildcard, a name that is not a domain, and a value that is not a list", () => {
      const errors = (domains: string) =>
        validateConfig(load(['[tls]', 'dns_provider = "cloudflare"', `domains = ${domains}`].join("\n")));

      expect(errors('["*.example.org"]')).toContain(
        'tls.domains: write "example.org" instead of "*.example.org", the wildcard is added for you',
      );
      expect(errors('["Example.org"]')).toContain('tls.domains: "Example.org" is not a lower-case domain name');
      expect(errors('["localhost"]')).toContain('tls.domains: "localhost" is not a lower-case domain name');
      expect(errors('[1]')).toContain("tls.domains must be a list of domain names");
      expect(errors('"example.org"')).toContain("tls.domains must be a list of domain names");
    });
  });

  describe("configureTraefik", () => {
    it("writes the domains into the TLS store", () => {
      const io = createFakeIo({ output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON } });

      configureTraefik(
        { tls: { dnsProvider: "cloudflare", dnsEnv: {}, domains: ["example.org"] } },
        io,
      );

      expect(io.written(TLS_STORE_CONFIG)).toContain('- "*.example.org"');
    });
  });

  describe("applyTlsStore", () => {
    const tls = { dnsProvider: "cloudflare", dnsEnv: {}, domains: ["example.org"] };
    const running = JSON.stringify({ raw: [{ name: "preview-1", status: "running" }] });

    it("does nothing without a DNS provider", () => {
      const io = createFakeIo({ files: { [TLS_STORE_CONFIG]: STORE_FOR_TLD } });

      expect(applyTlsStore(io, { dnsEnv: {}, domains: ["example.org"] })).toBe("skipped");
      expect(io.writes.size).toBe(0);
    });

    it("does nothing before setup or migration 0016 wrote the store", () => {
      const io = createFakeIo({ output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON } });

      expect(applyTlsStore(io, tls)).toBe("skipped");
      expect(io.writes.size).toBe(0);
    });

    it("does nothing when the store already asks for the domains", () => {
      const io = createFakeIo({
        output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON, "ddev list -j": running },
        files: { [TLS_STORE_CONFIG]: buildTlsStoreConfig("previews.example.com", ["example.org"]) },
      });

      expect(applyTlsStore(io, tls)).toBe("unchanged");
      expect(io.writes.size).toBe(0);
      expect(io.ran("ddev start")).toBe(false);
    });

    it("writes the store and starts a running project to push it", () => {
      const io = createFakeIo({
        output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON, "ddev list -j": running },
        files: { [TLS_STORE_CONFIG]: STORE_FOR_TLD },
      });

      expect(applyTlsStore(io, tls)).toBe("applied");
      expect(io.written(TLS_STORE_CONFIG)).toContain('- "*.example.org"');
      expect(io.ran("ddev start preview-1")).toBe(true);
      // The credentials did not change: the router is not recreated
      expect(io.ran("docker rm")).toBe(false);
    });

    it("writes the store for the next start when no project runs", () => {
      const io = createFakeIo({
        output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON },
        files: { [TLS_STORE_CONFIG]: STORE_FOR_TLD },
      });

      expect(applyTlsStore(io, tls)).toBe("written");
      expect(io.written(TLS_STORE_CONFIG)).toContain('- "*.example.org"');
      expect(io.ran("ddev start")).toBe(false);
    });

    it("removes a domain taken out of the list", () => {
      const io = createFakeIo({
        output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON },
        files: { [TLS_STORE_CONFIG]: buildTlsStoreConfig("previews.example.com", ["example.org"]) },
      });

      expect(applyTlsStore(io, { ...tls, domains: [] })).toBe("written");
      expect(io.written(TLS_STORE_CONFIG)).toBe(STORE_FOR_TLD);
    });

    it("changes nothing in a dry run", () => {
      const io = createFakeIo({
        output: { [GLOBAL_CONFIG]: LETS_ENCRYPT_ON, "ddev list -j": running },
        files: { [TLS_STORE_CONFIG]: STORE_FOR_TLD },
      });

      expect(applyTlsStore(io, tls, true)).toBe("dry-run");
      expect(io.writes.size).toBe(0);
      expect(io.ran("ddev start")).toBe(false);
    });
  });

  describe("warnIfWildcardNotApplied", () => {
    let dir = "";

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "ppreview-warn-domains-"));
      vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    function check(store: string, domains: string[]): boolean {
      const staticPath = join(dir, "static.yaml");
      const storePath = join(dir, "store.yaml");
      writeFileSync(staticPath, "certificatesResolvers:\n  acme-dns:\n");
      writeFileSync(storePath, store);

      return warnIfWildcardNotApplied(
        {
          tld: "previews.example.com",
          tls: { dnsProvider: "cloudflare", dnsEnv: {}, domains },
        } as Parameters<typeof warnIfWildcardNotApplied>[0],
        staticPath,
        storePath,
      );
    }

    it("warns when the store does not ask for a listed domain", () => {
      expect(check(STORE_FOR_TLD, ["example.org"])).toBe(true);
    });

    it("stays quiet when the store asks for every listed domain", () => {
      expect(check(buildTlsStoreConfig("previews.example.com", ["example.org"]), ["example.org"])).toBe(false);
      expect(check(STORE_FOR_TLD, [])).toBe(false);
    });
  });

  describe("certificateCovers", () => {
    const storage = JSON.stringify({
      "acme-dns": {
        Certificates: [
          {
            domain: {
              main: "previews.example.com",
              sans: ["*.previews.example.com", "example.org", "*.example.org"],
            },
          },
        ],
      },
    });

    it("finds a name among the other names of a certificate", () => {
      expect(certificateCovers(storage, "*.example.org")).toBe(true);
      expect(certificateCovers(storage, "previews.example.com")).toBe(true);
      expect(certificateCovers(storage, "*.example.net")).toBe(false);
      expect(certificateCovers("not json", "*.example.org")).toBe(false);
    });
  });
});
