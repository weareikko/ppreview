/**
 * A versioned server migration
 */
export interface Migration {
  /** Unique identifier, e.g. "0001__ddev_apt_repo" */
  id: string;
  /** Human-readable description shown in --list output and on run */
  description: string;
  /** Run the migration. Must be idempotent and non-interactive. */
  run(): void;
}

/**
 * Persisted migration state stored in /etc/ppreview/.migrations.json
 */
export interface MigrationState {
  /** Ordered list of applied migration IDs */
  applied: string[];
}

/**
 * Entry returned by listMigrations()
 */
export interface MigrationListEntry {
  migration: Migration;
  status: "applied" | "pending";
}

/**
 * Setup command options
 */
export interface SetupOptions {
  /** TLD for DDEV projects (required) */
  tld: string;
  /** Email for Let's Encrypt certificates */
  email?: string;
  /**
   * DNS-01 provider name (lego), e.g. "cloudflare".
   *
   * Turns on the wildcard certificate: Traefik asks for `*.<tld>` once and
   * serves it to every host, instead of one certificate per preview.
   */
  dnsProvider?: string;
  /** Credentials for that provider, passed to the router container */
  dnsEnv?: Record<string, string>;
  /** ACME CA directory URL, kept from the config on a re-run */
  caServer?: string;
  /** `[tls] domains`, kept from the config on a re-run */
  tlsDomains?: string[];
  /** Skip hardening steps */
  noHardening?: boolean;
  /** Skip Docker installation (already installed) */
  noDocker?: boolean;
  /** Skip DDEV installation (already installed) */
  noDdev?: boolean;
  /** Additional SSH users to allow */
  sshUsers?: string[];
  /** Disable root SSH login entirely; recovery is via the provider's rescue mode */
  noRootSsh?: boolean;
  /**
   * Proxies in front of the agent, written to the generated config.
   * Only applies to a fresh install — an existing config is never rewritten.
   */
  trustedProxyHops?: number;
  /** Run in dry-run mode (show what would be done) */
  dryRun?: boolean;
}

/**
 * Step result
 */
export interface StepResult {
  success: boolean;
  message?: string;
  skipped?: boolean;
}

/**
 * Audit check result
 */
export interface AuditCheck {
  name: string;
  status: "pass" | "warn" | "fail";
  message: string;
  fix?: string;
}
