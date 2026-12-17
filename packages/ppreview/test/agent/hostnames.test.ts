import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostnameIndex, normalizeHost } from "../../src/agent/utils/hostnames.js";
import { buildHostnameIndex, getProjectFromHostname } from "../../src/agent/utils/ddev.js";
import type { DdevHostConfig } from "../../src/agent/utils/ddev-config.js";

const TLD = "previews.example.com";

/** An index over fixed configs: approot -> config. */
function indexOf(
  configs: Record<string, Partial<DdevHostConfig> | undefined>,
  sources: Partial<ConstructorParameters<typeof HostnameIndex>[2]> = {},
): HostnameIndex {
  const projects = new Map(Object.keys(configs).map((name) => [name, `/www/${name}`]));

  return new HostnameIndex(projects, TLD, {
    readConfig: (approot) => {
      const config = configs[approot.slice("/www/".length)];
      return config ? { additionalHostnames: [], additionalFqdns: [], ...config } : undefined;
    },
    fingerprint: () => "",
    ...sources,
  });
}

describe("normalizeHost", () => {
  it("lowers the case and removes a port and a final dot", () => {
    expect(normalizeHost("Acme.Example.ORG")).toBe("acme.example.org");
    expect(normalizeHost("acme.example.org:8443")).toBe("acme.example.org");
    expect(normalizeHost("acme.example.org.")).toBe("acme.example.org");
  });
});

describe("HostnameIndex", () => {
  it("maps the name under the global TLD without a DDEV config", () => {
    const index = indexOf({ acme: undefined });

    expect(index.get(`acme.${TLD}`)).toBe("acme");
    expect(index.size).toBe(1);
  });

  it("maps the project TLD, the additional hostnames and the FQDNs", () => {
    const index = indexOf({
      acme: {
        projectTld: "example.org",
        additionalHostnames: ["www"],
        additionalFqdns: ["acme.example.net"],
      },
    });

    expect(index.get("acme.example.org")).toBe("acme");
    expect(index.get("www.example.org")).toBe("acme");
    expect(index.get("acme.example.net")).toBe("acme");
    // The global TLD is not the project's any more
    expect(index.get(`acme.${TLD}`)).toBeUndefined();
  });

  it("matches one label in place of a wildcard", () => {
    const index = indexOf({ acme: { projectTld: "example.org", additionalHostnames: ["*.demo"] } });

    expect(index.get("one.demo.example.org")).toBe("acme");
    expect(index.has("two.demo.example.org")).toBe(true);
    expect(index.get("ONE.demo.example.org:443")).toBe("acme");
    // Like Traefik's HostRegexp for a DDEV wildcard: one label, no more
    expect(index.get("demo.example.org")).toBeUndefined();
    expect(index.get("a.b.demo.example.org")).toBeUndefined();
    expect(index.get("onedemo.example.org")).toBeUndefined();
    expect(index.wildcards()).toEqual(new Map([["*.demo.example.org", "acme"]]));
  });

  it("puts an exact hostname before a wildcard", () => {
    const index = indexOf({
      acme: { projectTld: "example.org", additionalHostnames: ["*.demo"] },
      other: { additionalFqdns: ["api.demo.example.org"] },
    });

    expect(index.get("api.demo.example.org")).toBe("other");
    expect(index.get("www.demo.example.org")).toBe("acme");
  });

  it("puts the longer wildcard first", () => {
    const index = indexOf({
      broad: { additionalFqdns: ["*.example.org"] },
      narrow: { additionalFqdns: ["*.demo.example.org"] },
    });

    expect(index.get("a.demo.example.org")).toBe("narrow");
    expect(index.get("demo.example.org")).toBe("broad");
  });

  it("gives a hostname two projects declare to the first one", () => {
    const index = indexOf({
      first: { additionalFqdns: ["shared.example.org"] },
      second: { additionalFqdns: ["shared.example.org"] },
    });

    expect(index.get("shared.example.org")).toBe("first");
  });

  it("answers getProjectFromHostname for wildcard hosts", () => {
    const index = indexOf({ acme: { additionalFqdns: ["*.acme.example.org"] } });

    expect(getProjectFromHostname("x.acme.example.org", index)).toBe("acme");
  });

  it("reads a config again when its fingerprint changed, at most once per interval", () => {
    let now = 0;
    let fingerprint = "1";
    let hostnames = ["www"];
    const readConfig = vi.fn(() => ({ additionalHostnames: hostnames, additionalFqdns: [] }));
    vi.spyOn(console, "log").mockImplementation(() => {});

    const index = new HostnameIndex(new Map([["acme", "/www/acme"]]), TLD, {
      readConfig,
      fingerprint: () => fingerprint,
      now: () => now,
      checkIntervalMs: 1000,
    });

    expect(index.get(`www.${TLD}`)).toBe("acme");
    expect(readConfig).toHaveBeenCalledTimes(1);

    // A deploy changes the config
    fingerprint = "2";
    hostnames = ["shop"];

    now = 500;
    expect(index.get(`shop.${TLD}`)).toBeUndefined();

    now = 1500;
    expect(index.get(`shop.${TLD}`)).toBe("acme");
    expect(index.get(`www.${TLD}`)).toBeUndefined();
    expect(readConfig).toHaveBeenCalledTimes(2);

    // Same fingerprint: nothing is read
    now = 3000;
    index.get(`shop.${TLD}`);
    expect(readConfig).toHaveBeenCalledTimes(2);
  });
});

describe("buildHostnameIndex on the disk", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ppreview-hostnames-"));
    mkdirSync(join(dir, ".ddev"));
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (name: string, content: string, mtime: number) => {
    const path = join(dir, ".ddev", name);
    writeFileSync(path, content);
    utimesSync(path, mtime, mtime);
  };

  it("reads the DDEV config of each project and follows a deploy", () => {
    write("config.yaml", "name: acme\nproject_tld: example.org\nadditional_hostnames: ['*.demo']\n", 1000);
    write("config.local.yaml", "name: acme\noverride_config: true\n", 1000);

    const index = buildHostnameIndex(new Map([["acme", dir]]), TLD, { checkIntervalMs: 0 });

    expect(index.get("acme.example.org")).toBe("acme");
    expect(index.get("a.demo.example.org")).toBe("acme");

    // The deploy checks out a config with one more FQDN
    write(
      "config.yaml",
      "name: acme\nproject_tld: example.org\nadditional_hostnames: ['*.demo']\nadditional_fqdns: [acme.example.net]\n",
      2000,
    );

    expect(index.get("acme.example.net")).toBe("acme");
  });
});
