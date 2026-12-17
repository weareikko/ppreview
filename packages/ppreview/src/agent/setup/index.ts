import type { SetupOptions } from "./types.js";
import { step, info, error, setDryRun, resetSteps, isRoot } from "./steps.js";
import { createDdevUser } from "./user.js";
import { installDocker, configureDocker, setupDockerPrune } from "./docker.js";
import {
  installSystemDeps,
  installDdev,
  configureDdev,
  configureTraefik,
  readRouterPorts,
} from "./ddev.js";
import { configureDockerFirewall } from "./docker-firewall.js";
import {
  installNode,
  installAgent,
  createAgentConfig,
  createSystemdService,
  createUpgradeTimer,
} from "./agent.js";
import { hardenServer } from "./hardening.js";
import { runAudit, printAuditResults } from "./audit.js";
import { markAllMigrationsApplied } from "./migrations/index.js";

export * from "./types.js";
export * from "./audit.js";

/**
 * Run the full server setup
 */
export async function setup(options: SetupOptions): Promise<void> {
  resetSteps();
  setDryRun(options.dryRun ?? false);

  console.log("\n\x1b[1m🚦 ppreview Server Setup\x1b[0m\n");

  if (options.dryRun) {
    console.log("\x1b[33m⚠ Dry-run mode: no changes will be made\x1b[0m\n");
  }

  // Check root
  if (!isRoot() && !options.dryRun) {
    error("This command must be run as root");
    console.log("  Run: sudo ppreview agent setup ...");
    process.exit(1);
  }

  info(`TLD: ${options.tld}`);
  if (options.email) {
    info(`Let's Encrypt email: ${options.email}`);
  }
  if (options.dnsProvider) {
    info(`Wildcard certificate: DNS-01 via ${options.dnsProvider}`);
  }
  if (options.noHardening) {
    info("Hardening: disabled");
  }
  if (options.noRootSsh) {
    info("Root SSH login: disabled");
  }

  try {
    // Step 1: Install system dependencies
    installSystemDeps();

    // Step 2: Create ddev user
    createDdevUser();

    // Step 3: Install Docker
    if (!options.noDocker) {
      installDocker();
      configureDocker();
      setupDockerPrune();
    } else {
      step("Install Docker");
      info("Skipped (--no-docker)");
    }

    // Step 4: Install DDEV
    if (!options.noDdev) {
      installDdev();
      configureDdev(options.tld, options.email);
      configureTraefik({
        tld: options.tld,
        tls: {
          dnsProvider: options.dnsProvider,
          caServer: options.caServer,
          dnsEnv: options.dnsEnv ?? {},
          domains: options.tlsDomains,
        },
      });
      // After configureTraefik: the firewall opens only the tool ports that
      // its static config protects with forward auth. UFW cannot close
      // published ports: Docker's rules run before its chains.
      configureDockerFirewall(readRouterPorts());
    } else {
      step("Install DDEV");
      info("Skipped (--no-ddev)");
    }

    // Step 5: Install Node.js
    installNode();

    // Step 6: Install and configure agent
    installAgent();
    createAgentConfig({
      tld: options.tld,
      trustedProxyHops: options.trustedProxyHops,
      dnsProvider: options.dnsProvider,
      dnsEnv: options.dnsEnv,
    });
    createSystemdService();
    createUpgradeTimer();

    // Step 7: Server hardening
    if (!options.noHardening) {
      hardenServer({
        sshUsers: options.sshUsers ?? ["ddev"],
        noRootSsh: options.noRootSsh,
      });
    } else {
      step("Server hardening");
      info("Skipped (--no-hardening)");
    }

    // Mark all migrations as applied — fresh servers are already up-to-date
    markAllMigrationsApplied();

    // Done
    console.log("\n\x1b[32m✓ Setup complete!\x1b[0m\n");
    console.log("Next steps:");
    console.log(`  1. Edit /etc/ppreview/config.toml to configure authentication`);
    console.log(`  2. Add SSH public keys to /home/ddev/.ssh/authorized_keys`);
    console.log(`  3. Deploy your first project:`);
    console.log(`     npx ppreview deploy --host=<this-server> --name=my-app`);
    console.log(`\nYour projects will be available at https://<name>.${options.tld}`);
  } catch (err) {
    error(`Setup failed: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

/**
 * Run security audit
 */
export async function audit(): Promise<void> {
  const checks = runAudit();
  printAuditResults(checks);

  const failed = checks.filter((c) => c.status === "fail").length;
  if (failed > 0) {
    process.exit(1);
  }
}
