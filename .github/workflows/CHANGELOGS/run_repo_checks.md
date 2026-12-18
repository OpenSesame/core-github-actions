# Run Repo Checks Workflow Changelog

All notable changes to the **run_repo_checks** reusable workflow are documented in this file.

## 1.2.0

### Added

- An optional `install-nested-packages` input (default `false`), passed to the JS job, which calls
  `run_js_checks` 1.1.0 from the same commit.
- An optional `node-max-old-space-size` input (default empty), passed to the JS job.

## 1.1.0

### Added

- Passes the optional `ORG_READ_ONLY_SSH_KEY` secret to the Terraform job, which calls
  `run_terraform_checks` 1.1.0 from the same commit, so Terraform roots can use private git module
  sources over SSH.

## 1.0.4

### Fixed

- Calls `run_gha_checks` 1.0.4 from the same commit, which annotates actionlint and zizmor
  findings on their file and line.

## 1.0.3

### Fixed

- Calls the 1.0.2 or 1.0.3 per-technology workflows from the same commit, whose baselined counts
  include only real inline directives, counted once each.
- The Summary shows ❌ setup failed for a step that was skipped because its job's setup (mise or
  `npm ci`) failed. It showed ⏭️ skipped, so a failed job's row had no ❌.

## 1.0.2

### Changed

- Calls the 1.0.2 GHA, Terraform and Shell workflows from the same commit, which install mise
  2026.10.25.

## 1.0.1

### Changed

- Calls the 1.0.1 per-technology workflows and `run_repo_validation` 1.0.1 from the same commit,
  which bump `jdx/mise-action` to 5.2.5 and `actions/setup-node` to 7.1.0.
- Its `run_repo_validation` 1.0.1 sets up SSH with `configure-github-ssh` 1.0.0, which pins GitHub's
  host keys, for the latest-release lookup.

## 1.0.0

### Added

- First release, extracted from the Repo Checks trial in identity-infrastructure-template
  (`on_call_repo_checks.yml`), with an optional `commit-identifier` input, an optional
  `ORG_READ_ONLY_SSH_KEY` secret for Standard, and an optional `ORG_GITHUB_PACKAGES_READ_ONLY_TOKEN`
  secret for the Markdown and JS checks.
- `detect` ("Detect") counts GitHub Actions, Terraform, Markdown, Shell and JavaScript/TypeScript
  files among tracked files, ignoring `.core-services/` and generated or vendored directories, and
  counting `sh`, `bash` and `zsh` shebangs as shell.
- `gha`, `terraform`, `markdown`, `shell` and `js` call `run_gha_checks`, `run_terraform_checks`,
  `run_markdown_checks`, `run_shell_checks` and `run_js_checks` 1.0.0 from the same commit, each
  skipped when Detect finds none of its files.
- `standard` ("Standard") calls `run_repo_validation` 1.0.0 from the same commit with only the `ORG_READ_ONLY_SSH_KEY`
  secret.
- `summary` ("Summary") writes a table of files, init, validate, lint, format and scan results, and
  baselined counts per technology, plus the Standard result, even after failures.
