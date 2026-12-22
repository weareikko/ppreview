import { parseArgs } from "node:util";
import { loadConfig, parseTimeout, validateConfig } from "./utils/config.js";
import { startServer } from "./server.js";
import { startIdleScheduler } from "./tasks/stop-idle.js";
import { startCloudReporter } from "./tasks/cloud.js";
import { cancelScheduledDestroy, closeDb, getScheduledDestroys } from "./utils/db.js";
import { destroyProject, loadDestroyConfig, openDestroyDb } from "./tasks/destroy-project.js";
import {
  scheduleProjectDestroy,
  startScheduledDestroyScheduler,
} from "./tasks/destroy-scheduled.js";
import { startBackupSweepScheduler } from "./tasks/backup.js";
import { startProjectForDeploy } from "./tasks/start-project.js";
import { ACCESS_LOG_RETAIN_DAYS, startAccessLogSweepScheduler } from "./tasks/access-logs.js";
import { formatStatusTable, openExistingDb, readAgentStatus } from "./tasks/status.js";
import { DEFAULT_SINCE, exportAgentState, parseSince } from "./tasks/export.js";
import { setup, audit } from "./setup/index.js";
import { isRoot, setDryRun } from "./setup/steps.js";
import { listMigrations } from "./setup/migrations/index.js";
import { runUpgrade } from "./setup/upgrade.js";
import { connectCloud, DEFAULT_AGENT_CONFIG, disconnectCloud } from "./setup/cloud.js";
import type { AgentConfig } from "./types.js";
import SKILL from "../../../../skills/ppreview-agent/SKILL.md?raw";

declare const __VERSION__: string;

const HELP = `
ppreview agent — Server agent for DDEV preview environments

Usage:
  ppreview agent <command> [options]

Commands:
  start                   Start the agent server
  setup                   Setup a new server (Docker, DDEV, hardening)
  upgrade                 Install the latest agent, run migrations, upgrade DDEV, restart
                          the running projects when DDEV changed, restart the service
  update                  Alias for upgrade
  audit                   Run security audit checks
  destroy <name>          Remove a project: DDEV project, directory, database records,
                          now or after a delay
  start-project <name>    Start a project for ppreview deploy: within max_running_projects,
                          safe from the idle sweep while it starts
  status                  Show each project: status in the agent database and in DDEV,
                          last access, scheduled removal, drift between the two statuses
  export --dir <dir>      Write the state as files: projects.json,
                          scheduled-destroys.json, access-logs.ndjson
  cloud connect           Report to a control plane: write the [cloud] section of the
                          config, then restart the agent
  cloud disconnect        Stop reporting: remove the [cloud] section, restart the agent
  skill                   Print the agent skill (SKILL.md) of this version
  version                 Show version (also -v, --version)
  help                    Show this help (also -h, --help)

Start options:
  -c, --config <path>     Path to config file (default: first of /etc/ppreview/config.toml,
                          ./config.toml, ./ppreview.toml)
  -p, --port <port>       Override port from config

Setup options:
  --tld <domain>          TLD for DDEV projects (required on first run, reused from config on re-runs)
  --email <email>         Email for Let's Encrypt certificates
  --dns-provider <name>   DNS-01 provider (lego name, e.g. cloudflare). Turns on the
                          wildcard *.<tld> certificate; requires --email
  --dns-env KEY=VALUE     Credential for that provider, repeatable
  --no-hardening          Skip server hardening steps
  --no-root-ssh           Disable root SSH login (recovery via rescue mode only)
  --no-docker             Skip Docker installation
  --no-ddev               Skip DDEV installation
  --ssh-users <users>     Comma-separated list of SSH users to allow (default: ddev)
  --trusted-proxy-hops <n> Proxies in front of the agent (default: 1; 2 behind a CDN).
                          Written to the generated config; ignored if one exists
  --dry-run               Show what would be done without making changes

Destroy options:
  -c, --config <path>     Path to config file (default: first of /etc/ppreview/config.toml,
                          ./config.toml, ./ppreview.toml)
  --backup                Back up the database and upload directories first, to
                          [backup] dir. If the backup fails, nothing is removed
  --timeout <duration>    Time limit of the backup, the database dump and the files
                          archive together: 10m, 90s, 1h; a bare number is minutes
                          (default: 40m)
  --delay <duration>      Remove nothing now: schedule the removal after this delay
                          (hours, minutes, seconds only: 48h, 1h30m). The agent
                          removes the project when it is due
  --cancel                Cancel the scheduled removal of the project
  --list                  List the scheduled removals

Start-project options:
  -c, --config <path>     Path to config file (same default as destroy)

Status options:
  -c, --config <path>     Path to config file (default: first of /etc/ppreview/config.toml,
                          ./config.toml, ./ppreview.toml)
  --json                  Print the state as JSON (format: docs/agent.md)

Export options:
  -c, --config <path>     Path to config file (default: first of /etc/ppreview/config.toml,
                          ./config.toml, ./ppreview.toml)
  --dir <dir>             Directory of the files (required). Created when it does not exist.
                          Must belong to you, not be a symbolic link, and not be
                          writable by the group or others
  --since <duration>      Export the access logs of this last period: days, hours,
                          minutes, seconds (7d, 1d12h, 90m), 30d at most. Default: 7d

Cloud connect options:
  --url <url>             Base URL of the control plane (https)
  --server <name>         Name of this server in the control plane
  --token <token>         Token of this server. Prefer --token-stdin or the
                          PPREVIEW_CLOUD_TOKEN variable: a flag stays in the shell history
  --token-stdin           Read the token from the first line of stdin
  --mode <mode>           read-only, dry-run or execute (default: the current mode,
                          or dry-run)
  -c, --config <path>     Config to change (default: /etc/ppreview/config.toml)
  --no-restart            Change the config without restarting the agent

Cloud disconnect options:
  -c, --config <path>     Config to change (default: /etc/ppreview/config.toml)
  --no-restart            Change the config without restarting the agent

Upgrade/update options:
  --auto                  Install only the versions without breaking changes: the same
                          major (the same minor on 0.x). The weekly timer uses it
  --dry-run               Show what would be done without making changes
  --list                  List all migrations and their status (no install or restart)

Examples:
  # Start the agent
  ppreview agent start
  ppreview agent start --config /path/to/config.toml

  # Setup a new server
  sudo ppreview agent setup --tld=previews.example.com
  sudo ppreview agent setup --tld=previews.example.com --trusted-proxy-hops=2
  sudo ppreview agent setup --tld=previews.example.com --email=admin@example.com

  # Setup with one wildcard certificate instead of one per preview
  sudo ppreview agent setup --tld=previews.example.com --email=admin@example.com \\
    --dns-provider=cloudflare --dns-env=CF_DNS_API_TOKEN=xxx

  sudo ppreview agent setup --tld=previews.example.com --no-hardening --dry-run

  # Upgrade: install the latest agent, run migrations, upgrade DDEV, restart the running
  # projects one at a time when the DDEV version changed, restart the service
  sudo ppreview agent upgrade
  sudo ppreview agent upgrade --dry-run
  sudo ppreview agent upgrade --auto --dry-run
  ppreview agent upgrade --list
  sudo ppreview agent update          # alias for upgrade

  # Run security audit
  sudo ppreview agent audit

  # Report to a control plane; paste the token when asked
  sudo ppreview agent cloud connect --url https://cloud.example.com --server server-a --token-stdin
  sudo ppreview agent cloud disconnect

  # Remove a project (as the ddev user, never as root)
  ppreview agent destroy preview-42--my-app
  ppreview agent destroy preview-42--my-app --backup
  ppreview agent destroy preview-42--my-app --backup --timeout 1h
  ppreview agent destroy preview-42--my-app --delay 48h --backup
  ppreview agent destroy preview-42--my-app --cancel
  ppreview agent destroy --list

  # Start a project (as the ddev user; ppreview deploy runs it)
  ppreview agent start-project preview-42--my-app

  # Show the state of the projects (as the ddev user, never as root)
  ppreview agent status
  ppreview agent status --json

  # Write the state as files (as the ddev user, never as root)
  ppreview agent export --dir /var/lib/ppreview/export
  ppreview agent export --dir /var/lib/ppreview/export --since 30d
`;

function printHelp(): void {
  console.log(HELP.trim());
}

function printVersion(): void {
  console.log(__VERSION__);
}

/** Print the configuration errors and exit with code 1, if there are any. */
function exitOnConfigErrors(config: AgentConfig): void {
  const errors = validateConfig(config);

  if (errors.length > 0) {
    console.error("Configuration errors:");
    for (const error of errors) {
      console.error(`  - ${error}`);
    }
    process.exit(1);
  }
}

async function runStart(values: Record<string, unknown>): Promise<void> {
  // Load config
  const config = loadConfig(values.config as string | undefined);

  // Override port if specified
  if (values.port) {
    config.port = parseInt(values.port as string, 10);
  }

  exitOnConfigErrors(config);

  // Graceful shutdown
  const shutdown = (): void => {
    console.log("\nShutting down...");
    closeDb();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Start server and schedulers
  startServer(config);
  startIdleScheduler(config);
  startBackupSweepScheduler(config);
  startAccessLogSweepScheduler();
  startScheduledDestroyScheduler(config);
  // Only with a [cloud] section. Its starts run `ppreview agent start-project`,
  // which must read the same config
  startCloudReporter(config, values.config as string | undefined);
}

/**
 * Remove a project. Runs as the ddev user, next to the running service: both
 * open the same database, so the config is read the same way `start` reads it.
 */
async function runDestroy(
  values: Record<string, unknown>,
  name: string | undefined,
): Promise<void> {
  // DDEV refuses to run as root, so the directory would go and leave the
  // containers behind, and root could leave files in the database directory
  // that the service cannot write to
  if (isRoot()) {
    console.error("Error: run ppreview agent destroy as the ddev user, not root");
    process.exit(1);
  }

  if (!name && !values.list) {
    console.error("Error: a project name is required");
    console.error("Example: ppreview agent destroy preview-42--my-app");
    process.exit(1);
  }

  // Reject a bad duration rather than quietly using the default: the flag
  // exists to raise the limit for a large backup
  const timeout = values.timeout as string | undefined;
  const timeoutMs = timeout === undefined ? undefined : parseTimeout(timeout);

  if (timeout !== undefined && timeoutMs === undefined) {
    console.error(`Error: invalid --timeout "${timeout}". Expected a duration such as 10m, 90s or 1h`);
    process.exit(1);
  }

  const backup = values.backup as boolean | undefined;
  const delay = values.delay as string | undefined;

  try {
    const config = loadDestroyConfig(values.config as string | undefined);
    // A relative or empty backup.dir would put the backup in the working
    // directory, which start refuses
    exitOnConfigErrors(config);
    openDestroyDb(config.dbPath);

    if (values.list) {
      printScheduledDestroys();
    } else if (values.cancel) {
      cancelDestroy(name!);
    } else if (delay !== undefined) {
      const destroyAt = scheduleProjectDestroy(name!, delay, config, { backup, timeoutMs });
      console.log(
        `Scheduled the removal of ${name} at ${destroyAt.toISOString()}${backup ? ", after a backup" : ""}`,
      );
    } else {
      await destroyProject(name!, config, { backup, timeoutMs });
    }
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = 1;
  } finally {
    closeDb();
  }
}

/**
 * Start a project for `ppreview deploy`. Runs as the ddev user, like
 * destroy, and opens the same database as the service.
 */
async function runStartProject(
  values: Record<string, unknown>,
  name: string | undefined,
): Promise<void> {
  // DDEV refuses to run as root
  if (isRoot()) {
    console.error("Error: run ppreview agent start-project as the ddev user, not root");
    process.exit(1);
  }

  if (!name) {
    console.error("Error: a project name is required");
    console.error("Example: ppreview agent start-project preview-42--my-app");
    process.exit(1);
  }

  try {
    const config = loadDestroyConfig(values.config as string | undefined);
    exitOnConfigErrors(config);
    openDestroyDb(config.dbPath);
    await startProjectForDeploy(name!, config);
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = 1;
  } finally {
    closeDb();
  }
}

/**
 * Print the state of every project. Runs as the ddev user, like destroy:
 * DDEV refuses to run as root, and root could leave files in the database
 * directory that the service cannot write to.
 */
async function runStatus(values: Record<string, unknown>): Promise<void> {
  if (isRoot()) {
    console.error("Error: run ppreview agent status as the ddev user, not root");
    process.exit(1);
  }

  try {
    const config = loadDestroyConfig(values.config as string | undefined);
    openExistingDb(config.dbPath);
    const status = await readAgentStatus();
    console.log(values.json ? JSON.stringify(status, null, 2) : formatStatusTable(status));
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = 1;
  } finally {
    closeDb();
  }
}

/**
 * Write the state of the agent as files. Runs as the ddev user, like status.
 */
async function runExport(values: Record<string, unknown>): Promise<void> {
  if (isRoot()) {
    console.error("Error: run ppreview agent export as the ddev user, not root");
    process.exit(1);
  }

  const dir = values.dir as string | undefined;

  if (!dir) {
    console.error("Error: --dir is required");
    console.error("Example: ppreview agent export --dir /var/lib/ppreview/export");
    process.exit(1);
  }

  const since = (values.since as string | undefined) ?? DEFAULT_SINCE;
  const sinceMs = parseSince(since);

  if (sinceMs === undefined) {
    console.error(`Error: invalid --since "${since}". Expected a duration of ${ACCESS_LOG_RETAIN_DAYS}d or less, such as 7d, 1d12h or 90m`);
    process.exit(1);
  }

  try {
    const config = loadDestroyConfig(values.config as string | undefined);
    openExistingDb(config.dbPath);
    const result = await exportAgentState(dir, sinceMs);
    const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
    console.log(
      `Wrote ${count(result.projects, "project")}, ${count(result.scheduledDestroys, "scheduled removal")} ` +
        `and ${count(result.accessLogs, "access log")} since ${result.since} to ${dir}`,
    );
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = 1;
  } finally {
    closeDb();
  }
}

/**
 * Cancel the scheduled removal of a project. Fails when the sweep already
 * removes the project, so a deploy that cancels first stops there.
 */
function cancelDestroy(name: string): void {
  const result = cancelScheduledDestroy(name);

  if (result === "removing") {
    throw new Error(`the removal of ${name} is in progress, it is too late to cancel it`);
  }

  console.log(
    result === "cancelled" ? `Cancelled the scheduled removal of ${name}` : `No removal scheduled for ${name}`,
  );
}

/** Print the scheduled removals, soonest first. */
function printScheduledDestroys(): void {
  const scheduled = getScheduledDestroys();

  if (scheduled.length === 0) {
    console.log("No removal scheduled");
    return;
  }

  for (const { name, destroyAt, backup, removing } of scheduled) {
    const notes = [backup && "backup", removing && "in progress"].filter(Boolean);
    console.log(`${new Date(destroyAt).toISOString()}  ${name}${notes.length ? `  (${notes.join(", ")})` : ""}`);
  }
}

/** Read the first line of stdin, with a prompt when it is a terminal. */
async function readTokenLine(): Promise<string> {
  const { createInterface } = await import("node:readline");

  if (process.stdin.isTTY) {
    process.stderr.write("Paste the server token, then press Enter: ");
  }

  const lines = createInterface({ input: process.stdin, terminal: false });

  for await (const line of lines) {
    lines.close();
    return line.trim();
  }

  return "";
}

/**
 * `ppreview agent cloud connect|disconnect`: write or remove the [cloud]
 * section of the config, then restart the agent. As root: the config is
 * `root:ddev`, mode 640, and the restart needs systemctl.
 */
async function runCloud(values: Record<string, unknown>, action: string | undefined): Promise<void> {
  if (action !== "connect" && action !== "disconnect") {
    console.error("Error: use ppreview agent cloud connect or ppreview agent cloud disconnect");
    process.exit(1);
    return;
  }

  if (!isRoot()) {
    console.error(`Error: run ppreview agent cloud ${action} as root (sudo)`);
    process.exit(1);
    return;
  }

  const configPath = (values.config as string | undefined) ?? DEFAULT_AGENT_CONFIG;
  const restart = !values["no-restart"];

  try {
    if (action === "disconnect") {
      const removed = disconnectCloud(configPath, undefined, restart);
      console.log(removed ? `Removed [cloud] from ${configPath}${restart ? ", restarted ppreview-agent" : ""}` : `No [cloud] section in ${configPath}: nothing to do`);
      return;
    }

    const sources = [values.token !== undefined, !!values["token-stdin"]].filter(Boolean).length;

    if (sources > 1) {
      throw new Error("give the token with --token or --token-stdin, not both");
    }

    const token = values["token-stdin"]
      ? await readTokenLine()
      : ((values.token as string | undefined) ?? process.env.PPREVIEW_CLOUD_TOKEN ?? "");

    const cloud = connectCloud(
      {
        url: (values.url as string | undefined) ?? "",
        server: (values.server as string | undefined) ?? "",
        token,
        mode: values.mode as string | undefined,
      },
      configPath,
      undefined,
      restart,
    );

    console.log(`Wrote [cloud] to ${configPath}: ${cloud.server} on ${new URL(cloud.url).origin}, mode ${cloud.mode}`);
    console.log(restart ? "Restarted ppreview-agent. Follow the reports: journalctl -u ppreview-agent -f | grep cloud" : "Restart the agent to apply it: sudo systemctl restart ppreview-agent");
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}

function handleUpgrade(values: Record<string, unknown>): void {
  const dryRun = values["dry-run"] as boolean | undefined;
  const list = values.list as boolean | undefined;
  setDryRun(dryRun ?? false);

  if (list) {
    const entries = listMigrations();
    console.log("\nMigrations:\n");

    for (const { migration, status } of entries) {
      const icon = status === "applied" ? "\x1b[32m✓\x1b[0m" : "\x1b[36m→\x1b[0m";
      const label = status === "applied" ? "\x1b[90m(applied)\x1b[0m" : "(pending)";
      console.log(`  ${icon} \x1b[1m${migration.id.padEnd(30)}\x1b[0m ${migration.description.padEnd(55)} ${label}`);
    }

    console.log("");
    return;
  }

  console.log("\n\x1b[1m🚦 ppreview Server Upgrade\x1b[0m\n");

  if (dryRun) {
    console.log("\x1b[33m⚠ Dry-run mode: no changes will be made\x1b[0m\n");
  }

  const auto = values.auto as boolean | undefined;
  const result = runUpgrade({ dryRun, auto });

  if (result === "locked") {
    // The timer runs again next week: a taken lock is not an error for it
    process.exit(auto ? 0 : 1);
  } else if (result === "failed") {
    // After the service restart: systemd records the failure of the timer run
    console.error("\n\x1b[31m✗ Upgrade complete, but some projects did not restart\x1b[0m\n");
    process.exit(1);
  } else if (!dryRun) {
    console.log("\n\x1b[32m✓ Upgrade complete!\x1b[0m\n");
  }
}

/**
 * Parse --trusted-proxy-hops, failing loudly rather than writing a config
 * that would quietly break the IP allowlist.
 */
function parseTrustedProxyHops(raw?: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const hops = Number(raw);

  if (!Number.isInteger(hops) || hops < 1) {
    console.error(
      `Error: --trusted-proxy-hops must be a whole number of 1 or more, got "${raw}"`,
    );
    console.error("  1 = ddev-router/Traefik alone, 2 = a CDN in front of it");
    process.exit(1);
  }

  return hops;
}

/**
 * Parse repeated --dns-env KEY=VALUE pairs.
 *
 * A bad entry stops setup: a provider silently missing its token fails much
 * later, as an ACME error in the router log.
 */
function parseDnsEnv(entries?: string[]): Record<string, string> {
  const env: Record<string, string> = {};

  for (const entry of entries ?? []) {
    const separator = entry.indexOf("=");
    const key = separator === -1 ? entry : entry.slice(0, separator);

    if (separator === -1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      console.error(`Error: --dns-env must be KEY=VALUE, got "${entry}"`);
      process.exit(1);
    }

    env[key] = entry.slice(separator + 1);
  }

  return env;
}

async function runSetup(values: Record<string, unknown>): Promise<void> {
  // Load existing config to use as defaults on re-runs
  const existingConfig = loadConfig();
  const tld = (values.tld as string | undefined) ?? (existingConfig.tld || undefined);

  if (!tld) {
    console.error("Error: --tld is required for setup");
    console.error("Example: ppreview agent setup --tld=previews.example.com");
    process.exit(1);
  }

  // Re-runs keep what the config already says, so a setup run for another
  // reason cannot silently drop the wildcard certificate
  const dnsProvider =
    (values["dns-provider"] as string | undefined) ?? existingConfig.tls.dnsProvider;
  const dnsEnv = {
    ...existingConfig.tls.dnsEnv,
    ...parseDnsEnv(values["dns-env"] as string[] | undefined),
  };

  if (dnsProvider && !values.email) {
    console.error("Error: --dns-provider requires --email");
    console.error("  Let's Encrypt refuses an ACME account without one");
    process.exit(1);
  }

  await setup({
    tld,
    dnsProvider,
    dnsEnv,
    // Not a flag: a CA override is a config-file decision, kept across re-runs
    caServer: existingConfig.tls.caServer,
    tlsDomains: existingConfig.tls.domains,
    trustedProxyHops: parseTrustedProxyHops(values["trusted-proxy-hops"] as string | undefined),
    email: values.email as string | undefined,
    noHardening: values["no-hardening"] as boolean | undefined,
    noRootSsh: values["no-root-ssh"] as boolean | undefined,
    noDocker: values["no-docker"] as boolean | undefined,
    noDdev: values["no-ddev"] as boolean | undefined,
    sshUsers: values["ssh-users"]
      ? (values["ssh-users"] as string).split(",").map((s) => s.trim())
      : undefined,
    dryRun: values["dry-run"] as boolean | undefined,
  });
}

/**
 * Run an agent command: `ppreview agent <args>`. The CLI imports this module
 * only for that command, so a CI job never loads the agent code.
 */
export async function runAgent(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      // Common
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },

      // Start options
      config: { type: "string", short: "c" },
      port: { type: "string", short: "p" },

      // Setup options
      tld: { type: "string" },
      email: { type: "string" },
      "no-hardening": { type: "boolean" },
      "no-root-ssh": { type: "boolean" },
      "no-docker": { type: "boolean" },
      "no-ddev": { type: "boolean" },
      "ssh-users": { type: "string" },
      "dns-provider": { type: "string" },
      "dns-env": { type: "string", multiple: true },
      "trusted-proxy-hops": { type: "string" },
      "dry-run": { type: "boolean" },

      // Upgrade and destroy options
      list: { type: "boolean" },

      // Upgrade options
      auto: { type: "boolean" },

      // Destroy options
      backup: { type: "boolean" },
      timeout: { type: "string" },
      delay: { type: "string" },
      cancel: { type: "boolean" },

      // Status options
      json: { type: "boolean" },

      // Export options
      dir: { type: "string" },
      since: { type: "string" },

      // Cloud options
      url: { type: "string" },
      server: { type: "string" },
      token: { type: "string" },
      "token-stdin": { type: "boolean" },
      mode: { type: "string" },
      "no-restart": { type: "boolean" },
    },
  });

  const command = positionals[0] ?? "help";

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  if (values.version) {
    printVersion();
    return;
  }

  // Other commands would ignore it, and a script would read text as JSON
  if (values.json && command !== "status") {
    console.error(`Error: --json is only for ppreview agent status, not ${command}`);
    process.exit(1);
  }

  switch (command) {
    case "help":
      printHelp();
      break;

    case "version":
      printVersion();
      break;

    case "skill":
      // The skill bundled at build time, so it matches this version
      process.stdout.write(SKILL);
      break;

    case "start":
      await runStart(values);
      break;

    case "setup":
      await runSetup(values);
      break;

    case "upgrade":
    case "update":
      handleUpgrade(values);
      break;

    case "audit":
      await audit();
      break;

    case "destroy":
      await runDestroy(values, positionals[1]);
      break;

    case "start-project":
      await runStartProject(values, positionals[1]);
      break;

    case "status":
      await runStatus(values);
      break;

    case "export":
      await runExport(values);
      break;

    case "cloud":
      await runCloud(values, positionals[1]);
      break;

    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}
