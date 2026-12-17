import { existsSync, readFileSync } from "node:fs";
import { DNS_RESOLVER, STATIC_CONFIG, TLS_STORE_CONFIG } from "../setup/ddev.js";
import type { AgentConfig } from "../types.js";

/**
 * Warn when the config asks for a wildcard certificate that Traefik never got,
 * or for `[tls] domains` that the TLS store does not name.
 *
 * The files are written by setup, by migration 0016 and by
 * `ppreview agent upgrade`, which run as root and push them into the router
 * with a project start. The running agent does not start a project for that,
 * so this only reports, and says which command fixes it.
 */
export function warnIfWildcardNotApplied(
  config: AgentConfig,
  staticConfigPath: string = STATIC_CONFIG,
  tlsStorePath: string = TLS_STORE_CONFIG,
): boolean {
  if (!config.tls.dnsProvider) {
    return false;
  }

  const configured =
    existsSync(staticConfigPath) &&
    readFileSync(staticConfigPath, "utf-8").includes(`${DNS_RESOLVER}:`);

  if (!configured) {
    console.warn(
      `tls.dns_provider is set to "${config.tls.dnsProvider}" but Traefik has no ${DNS_RESOLVER} resolver.`,
    );
    console.warn(
      "  The wildcard certificate is not being requested. Run `sudo ppreview agent upgrade`, or re-run setup.",
    );

    return true;
  }

  const store = existsSync(tlsStorePath) ? readFileSync(tlsStorePath, "utf-8") : "";
  const missing = (config.tls.domains ?? []).filter(
    (domain) => domain !== config.tld && !store.includes(`"*.${domain}"`),
  );

  if (missing.length === 0) {
    return false;
  }

  console.warn(`tls.domains lists ${missing.join(", ")}, but the TLS store does not ask for it.`);
  console.warn("  Run `sudo ppreview agent upgrade` to apply the list.");

  return true;
}
