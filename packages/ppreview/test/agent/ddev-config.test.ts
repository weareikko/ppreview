import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  ddevConfigFiles,
  ddevConfigFingerprint,
  isHostname,
  mergeDdevConfigs,
  projectHostnames,
  readDdevHostConfig,
  readScalar,
  readTopLevelKeys,
} from "../../src/agent/utils/ddev-config.js";

describe("readScalar", () => {
  it("reads plain, double-quoted and single-quoted values", () => {
    expect(readScalar("acme")).toBe("acme");
    expect(readScalar('"acme"')).toBe("acme");
    expect(readScalar("'acme'")).toBe("acme");
    expect(readScalar("'it''s'")).toBe("it's");
    expect(readScalar('"a\\"b"')).toBe('a"b');
  });

  it("reads null, ~ and an empty value as null", () => {
    expect(readScalar("")).toBeNull();
    expect(readScalar("~")).toBeNull();
    expect(readScalar("null")).toBeNull();
    // A quoted empty string is a value
    expect(readScalar('""')).toBe("");
  });
});

describe("readTopLevelKeys", () => {
  it("reads scalars, with or without quotes and comments", () => {
    const keys = readTopLevelKeys(
      [
        "# a comment",
        "name: acme",
        'project_tld: "example.org" # the TLD',
        "type: 'php'",
        "docroot: web#not-a-comment",
      ].join("\n"),
    );

    expect(keys.get("name")).toBe("acme");
    expect(keys.get("project_tld")).toBe("example.org");
    expect(keys.get("type")).toBe("php");
    expect(keys.get("docroot")).toBe("web#not-a-comment");
  });

  it("reads flow lists, also over several lines", () => {
    const keys = readTopLevelKeys(
      [
        'additional_hostnames: [www, "*.demo", \'shop\']',
        "additional_fqdns: [",
        "  acme.example.org,",
        "  \"www.acme.example.org\" # a comment",
        "]",
        "omit_containers: []",
      ].join("\n"),
    );

    expect(keys.get("additional_hostnames")).toEqual(["www", "*.demo", "shop"]);
    expect(keys.get("additional_fqdns")).toEqual(["acme.example.org", "www.acme.example.org"]);
    expect(keys.get("omit_containers")).toEqual([]);
  });

  it("reads block lists, indented or not", () => {
    const keys = readTopLevelKeys(
      [
        "additional_hostnames:",
        "  - www",
        "",
        '  - "*.demo" # a wildcard',
        "additional_fqdns:",
        "- acme.example.org",
        "name: acme",
      ].join("\n"),
    );

    expect(keys.get("additional_hostnames")).toEqual(["www", "*.demo"]);
    expect(keys.get("additional_fqdns")).toEqual(["acme.example.org"]);
    expect(keys.get("name")).toBe("acme");
  });

  it("leaves out nested mappings and does not read their keys", () => {
    const keys = readTopLevelKeys(
      [
        "hooks:",
        "  post-start:",
        "    - exec: echo name: other",
        "web_environment:",
        "  - FOO=bar",
        "database: { type: mariadb, version: '10.11' }",
        "name: acme",
      ].join("\n"),
    );

    expect(keys.has("hooks")).toBe(false);
    expect(keys.has("post-start")).toBe(false);
    expect(keys.has("database")).toBe(false);
    expect(keys.get("web_environment")).toEqual(["FOO=bar"]);
    expect(keys.get("name")).toBe("acme");
  });

  it("reads a key without a value as null", () => {
    expect(readTopLevelKeys("additional_hostnames:\nname: acme\n").get("additional_hostnames")).toBeNull();
  });

  it("reads what a YAML parser reads for the keys of a DDEV config", () => {
    const content = [
      "name: acme",
      "type: wordpress",
      "docroot: web",
      'php_version: "8.3"',
      "project_tld: example.org",
      "additional_hostnames:",
      "  - www",
      '  - "*.demo"',
      "additional_fqdns: [acme.example.net, 'www.acme.example.net']",
      "override_config: true",
      "database:",
      "  type: mariadb",
      '  version: "10.11"',
      "hooks:",
      "  post-start:",
      "    - exec: composer install",
      "",
    ].join("\n");
    const expected = parse(content) as Record<string, unknown>;
    const keys = readTopLevelKeys(content);

    for (const key of ["name", "project_tld", "additional_hostnames", "additional_fqdns"]) {
      expect(keys.get(key)).toEqual(expected[key]);
    }

    expect(keys.get("override_config")).toBe(String(expected.override_config));
  });
});

describe("mergeDdevConfigs", () => {
  it("takes config.yaml as the base", () => {
    expect(
      mergeDdevConfigs(["name: acme\nproject_tld: example.org\nadditional_hostnames: [www]\n"]),
    ).toEqual({
      name: "acme",
      projectTld: "example.org",
      additionalHostnames: ["www"],
      additionalFqdns: [],
    });
  });

  it("replaces scalars and adds list items from a later file", () => {
    const config = mergeDdevConfigs([
      "name: acme\nadditional_hostnames: [www]\nadditional_fqdns: [acme.example.net]\n",
      "name: acme-preview\nadditional_hostnames: [shop, www]\n",
    ]);

    expect(config.name).toBe("acme-preview");
    expect(config.additionalHostnames).toEqual(["www", "shop"]);
    expect(config.additionalFqdns).toEqual(["acme.example.net"]);
  });

  it("replaces the lists of a file with override_config: true", () => {
    const config = mergeDdevConfigs([
      "name: acme\nadditional_hostnames: [www, shop]\nadditional_fqdns: [acme.example.net]\n",
      "override_config: true\nadditional_hostnames: [demo]\n",
    ]);

    expect(config.additionalHostnames).toEqual(["demo"]);
    // A key the file does not set keeps its value
    expect(config.additionalFqdns).toEqual(["acme.example.net"]);
  });

  it("keeps the lists when the override file sets only the name", () => {
    // What ppreview deploy writes to config.local.yaml
    const config = mergeDdevConfigs([
      "name: acme\nadditional_hostnames: ['*.demo']\n",
      "name: preview-42--acme\noverride_config: true\n",
    ]);

    expect(config).toEqual({
      name: "preview-42--acme",
      additionalHostnames: ["*.demo"],
      additionalFqdns: [],
    });
  });

  it("lets an override file clear a list", () => {
    const config = mergeDdevConfigs([
      "additional_hostnames: [www]\n",
      "override_config: true\nadditional_hostnames: []\n",
    ]);

    expect(config.additionalHostnames).toEqual([]);
  });

  it("applies override_config only to its own file", () => {
    const config = mergeDdevConfigs([
      "additional_hostnames: [www]\n",
      "override_config: true\nadditional_hostnames: [demo]\n",
      "additional_hostnames: [shop]\n",
    ]);

    expect(config.additionalHostnames).toEqual(["demo", "shop"]);
  });

  it("forgets a project_tld that a later file empties", () => {
    const config = mergeDdevConfigs(['project_tld: example.org\n', 'project_tld: ""\n']);

    expect(config.projectTld).toBeUndefined();
  });
});

describe("projectHostnames", () => {
  it("gives the name under the global TLD without a config", () => {
    expect(projectHostnames("acme", undefined, "previews.example.com")).toEqual([
      "acme.previews.example.com",
    ]);
  });

  it("uses the project TLD, the additional hostnames and the FQDNs", () => {
    expect(
      projectHostnames(
        "acme",
        {
          projectTld: "example.org",
          additionalHostnames: ["www", "*.demo"],
          additionalFqdns: ["acme.example.net", "*.acme.example.net"],
        },
        "previews.example.com",
      ),
    ).toEqual([
      "acme.example.org",
      "www.example.org",
      "*.demo.example.org",
      "acme.example.net",
      "*.acme.example.net",
    ]);
  });

  it("uses the name of the config, in lower case", () => {
    expect(
      projectHostnames("acme", { name: "Acme", additionalHostnames: ["WWW"], additionalFqdns: [] }, "example.org"),
    ).toEqual(["acme.example.org", "www.example.org"]);
  });

  it("leaves out an entry that is not a hostname", () => {
    expect(
      projectHostnames(
        "acme",
        { additionalHostnames: ["a b", "www.*", "{{ x }}"], additionalFqdns: ["*"] },
        "example.org",
      ),
    ).toEqual(["acme.example.org"]);
  });
});

describe("isHostname", () => {
  it("accepts hostnames and one leading wildcard", () => {
    expect(isHostname("acme.example.org")).toBe(true);
    expect(isHostname("*.demo.example.org")).toBe(true);
    expect(isHostname("a.*.example.org")).toBe(false);
    expect(isHostname("-acme.example.org")).toBe(false);
    expect(isHostname("")).toBe(false);
  });
});

describe("reading a project directory", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ppreview-ddev-config-"));
    mkdirSync(join(dir, ".ddev"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (name: string, content: string) => writeFileSync(join(dir, ".ddev", name), content);

  it("reads config.yaml first, then config.*.y*ml in byte order", () => {
    write("config.yaml", "name: acme\n");
    write("config.local.yaml", "");
    write("config.B.yaml", "");
    write("config.a.yml", "");
    write("config.ppreview.yaml", "");
    write("other.yaml", "");
    write("config.yaml.bak", "");

    expect(ddevConfigFiles(dir).map((path) => path.split("/").pop())).toEqual([
      "config.yaml",
      "config.B.yaml",
      "config.a.yml",
      "config.local.yaml",
      "config.ppreview.yaml",
    ]);
  });

  it("reads nothing without config.yaml", () => {
    write("config.local.yaml", "name: acme\n");

    expect(ddevConfigFiles(dir)).toEqual([]);
    expect(readDdevHostConfig(dir)).toBeUndefined();
    expect(readDdevHostConfig(join(dir, "missing"))).toBeUndefined();
  });

  it("merges the files of the project", () => {
    write("config.yaml", "name: acme\nproject_tld: example.org\nadditional_hostnames:\n  - www\n");
    write("config.local.yaml", "name: preview-1\noverride_config: true\n");
    write("config.z.yaml", "additional_hostnames: ['*.demo']\n");

    expect(readDdevHostConfig(dir)).toEqual({
      name: "preview-1",
      projectTld: "example.org",
      additionalHostnames: ["www", "*.demo"],
      additionalFqdns: [],
    });
  });

  it("changes the fingerprint when a file is added or changed", () => {
    write("config.yaml", "name: acme\n");
    const first = ddevConfigFingerprint(dir);

    write("config.local.yaml", "name: acme\n");
    const second = ddevConfigFingerprint(dir);
    expect(second).not.toBe(first);

    write("config.local.yaml", "name: acme-longer\n");
    expect(ddevConfigFingerprint(dir)).not.toBe(second);
  });
});
