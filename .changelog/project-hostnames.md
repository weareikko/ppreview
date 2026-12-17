### Added

- **Agent**: The agent reads the hostnames of each project from its DDEV config: `.ddev/config.yaml`, then each `.ddev/config.*.yaml` in DDEV's order, with `override_config`. A project gets `<name>.<tld>` and `<h>.<tld>` for each `additional_hostnames` entry, with its own `project_tld` or the global `tld`, and each `additional_fqdns` entry. Forward auth (the project's `auth_policy`), the access log and the waiting page apply to these hostnames.
- **Agent**: Wildcard hostnames such as `*.demo` match one label, like the Traefik rule of DDEV. An exact hostname comes before a wildcard.
- **Agent**: A deploy that changes `.ddev/config*.yaml` applies its hostnames without an agent restart: the agent checks the modification time of the files at most every 2 seconds.
- **Agent**: `[tls] domains = ["example.org"]` adds `<domain>` and `*.<domain>` to the certificate of the default TLS store, next to `<tld>`. It needs `dns_provider`. `ppreview agent upgrade` applies a changed list at each run, and `ppreview agent audit` checks the certificate of each domain.
