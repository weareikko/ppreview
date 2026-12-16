### Fixed

- **Agent**: A new project gets the `auth_policy` of its `.ddev/config.ppreview.yaml` without an agent restart. The agent stopped to see the changes of DDEV's `project_list.yaml` after DDEV replaced the file for the first time, so a new preview got the default policy.
- **Agent**: A change to `.ddev/config.ppreview.yaml` (a deploy, for example) applies without an agent restart.
