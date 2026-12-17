import {
  ddevConfigFingerprint,
  projectHostnames,
  readDdevHostConfig,
  type DdevHostConfig,
} from "./ddev-config.js";

/** What the index reads from the disk. Injected by the tests. */
export interface HostnameSources {
  /** The merged DDEV config of the project in `approot` */
  readConfig: (approot: string) => DdevHostConfig | undefined;
  /** A value that changes when the DDEV config of `approot` changes */
  fingerprint: (approot: string) => string;
  /** The current time in milliseconds */
  now: () => number;
  /** Least time between two checks of the config files, in milliseconds */
  checkIntervalMs: number;
}

const DEFAULT_SOURCES: HostnameSources = {
  readConfig: readDdevHostConfig,
  fingerprint: ddevConfigFingerprint,
  now: Date.now,
  checkIntervalMs: 2000,
};

/** A wildcard hostname: `*.<suffix>` stands for one label before `suffix`. */
interface Wildcard {
  suffix: string;
  project: string;
}

/** One label, as Traefik's HostRegexp for a DDEV wildcard matches it. */
const ONE_LABEL = /^[a-z0-9_-]+$/;

/**
 * Normalize a Host or X-Forwarded-Host value: lower case, without a port or
 * a final dot.
 */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
}

/**
 * hostname -> project name, for every hostname a DDEV project declares.
 *
 * Each project gets the hostnames of its DDEV config (see
 * `projectHostnames`): its name and `additional_hostnames` under its own
 * `project_tld` or the global one, and its `additional_fqdns`.
 *
 * A wildcard entry such as `*.demo` matches one label in place of the `*`,
 * like the HostRegexp rule DDEV gives Traefik: `a.demo.<tld>` matches, but
 * `demo.<tld>` and `a.b.demo.<tld>` do not. An exact hostname wins over a
 * wildcard, and a longer wildcard wins over a shorter one. When two projects
 * declare the same hostname, the first in the project list keeps it.
 *
 * It is a Map of the exact hostnames, so the code that only reads it as a
 * Map keeps working. `get` and `has` also match the wildcards, and read
 * the DDEV config again when it changed: a deploy changes
 * `.ddev/config*.yaml` with a git checkout, and DDEV's project_list.yaml
 * does not change then. The check runs at most once per
 * `checkIntervalMs`, and reads only the files of the projects whose
 * fingerprint changed.
 */
export class HostnameIndex extends Map<string, string> {
  #projects: Map<string, string>;
  #tld: string;
  #sources: HostnameSources;
  #wildcards: Wildcard[] = [];
  /** approot -> fingerprint and hostnames read with it */
  #cache = new Map<string, { fingerprint: string; hostnames: string[] }>();
  #checkedAt = 0;

  constructor(
    projects: Map<string, string>,
    tld: string,
    sources: Partial<HostnameSources> = {},
  ) {
    super();
    this.#projects = projects;
    this.#tld = tld;
    this.#sources = { ...DEFAULT_SOURCES, ...sources };
    this.#build(true);
  }

  /** The project that `hostname` belongs to. */
  override get(hostname: string): string | undefined {
    this.#checkForChanges();

    const host = normalizeHost(hostname);
    const exact = super.get(host);

    if (exact !== undefined) {
      return exact;
    }

    for (const { suffix, project } of this.#wildcards) {
      if (host.endsWith(`.${suffix}`) && ONE_LABEL.test(host.slice(0, -suffix.length - 1))) {
        return project;
      }
    }

    return undefined;
  }

  /** Whether `hostname` belongs to a project. */
  override has(hostname: string): boolean {
    return this.get(hostname) !== undefined;
  }

  /** The wildcard hostnames, as `*.<suffix>` -> project name. */
  wildcards(): Map<string, string> {
    return new Map(this.#wildcards.map(({ suffix, project }) => [`*.${suffix}`, project]));
  }

  /** Read the config files again when they changed since the last check. */
  #checkForChanges(): void {
    const now = this.#sources.now();

    if (now - this.#checkedAt < this.#sources.checkIntervalMs) {
      return;
    }

    this.#build(false);
  }

  /**
   * Build the index. `readAll` reads every config; otherwise only the
   * configs whose fingerprint changed are read, and the index is rebuilt only
   * when one did.
   */
  #build(readAll: boolean): void {
    this.#checkedAt = this.#sources.now();

    let changed = readAll;
    const hostnamesOf = new Map<string, string[]>();

    for (const [name, approot] of this.#projects) {
      if (!approot) {
        // No directory: only its name under the global TLD
        hostnamesOf.set(name, projectHostnames(name, undefined, this.#tld));
        continue;
      }

      const fingerprint = this.#sources.fingerprint(approot);
      const cached = this.#cache.get(approot);

      if (!readAll && cached?.fingerprint === fingerprint) {
        hostnamesOf.set(name, cached.hostnames);
        continue;
      }

      const hostnames = projectHostnames(name, this.#sources.readConfig(approot), this.#tld);

      if (!cached || cached.hostnames.join(" ") !== hostnames.join(" ")) {
        changed = true;
      }

      this.#cache.set(approot, { fingerprint, hostnames });
      hostnamesOf.set(name, hostnames);
    }

    if (!changed) {
      return;
    }

    if (!readAll) {
      console.log("DDEV config changed, hostnames reloaded");
    }

    super.clear();
    const wildcards: Wildcard[] = [];
    const claimed = new Set<string>();

    for (const [project, hostnames] of hostnamesOf) {
      for (const hostname of hostnames) {
        if (claimed.has(hostname)) continue;
        claimed.add(hostname);

        if (hostname.startsWith("*.")) {
          wildcards.push({ suffix: hostname.slice(2), project });
        } else {
          super.set(hostname, project);
        }
      }
    }

    // The most specific wildcard first
    this.#wildcards = wildcards.sort((a, b) => b.suffix.length - a.suffix.length);
  }
}
