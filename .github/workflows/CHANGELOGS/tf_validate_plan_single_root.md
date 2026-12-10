# Terraform Validate and Plan a Single Root Workflow Changelog

All notable changes to the **tf_validate_plan_single_root** reusable workflow are documented in
this file.

> **Deprecated:** replaced by [`tf_plan_single_root`](tf_plan_single_root.md). Only security
> fixes, such as 1.0.1, are released.

## 1.0.1

### Fixed

- Both `terraform init` steps run without `-upgrade` (HCSEC-2026-64). They now install the
  provider versions in the root's committed `.terraform.lock.hcl` instead of the newest versions the
  constraints allow. A root without a lock file still initializes and selects the newest allowed
  versions, so commit one to pin providers.

### Upgrading

- Callers pin commit SHAs, so the fix reaches a caller only after it bumps its ref. Get the commit
  with `git rev-list -n1 workflows/tf_validate_plan_single_root/1.0.1`; inputs, secrets, permissions
  and check names are unchanged from 1.0.0.
- If earlier `-upgrade` runs applied providers newer than the committed lock file, plan fails with
  "Resource instance managed by newer provider version". Run `terraform init -upgrade` in the root,
  review the lock-file diff against the versions the last apply used, and commit
  `.terraform.lock.hcl`.
- This workflow is still deprecated. Move to `tf_plan_single_root` 1.1.0 when you can.

## 1.0.0

### Changed

- **Breaking:** the job is renamed from `TF-Validate-Plan`
  (`Terraform Validate and Plan <environment>`) to `validate-plan` ("Validate Plan"), so the check
  reads `<caller job name> / Validate Plan`. Required status checks that use the old name must be
  updated.
- **Breaking:** the plan artifact is named `terraform-plan-<environment>` instead of
  `<environment>-tfplan-<run id>`. Read the name from the `plan-artifact-name` output.
- **Breaking:** workflow-level permissions are `{}` and the job requests `id-token: write` and
  `contents: read` itself, so the caller job must grant both.
- Step names are sentence case, workflow expressions in `run` scripts move into environment
  variables, run scripts pass shellcheck, and the checkout no longer persists credentials.

### Fixed

- The plan artifact uploads `<terraform-root>/tfplan.txt` instead of always
  `terraform/<environment>/tfplan.txt`.

### Removed

- The undeclared `ORG_GITHUB_PACKAGES_READ_WRITE_TOKEN` reference that set
  `TF_VAR_github_personal_access_token`. No caller passes that secret, so the variable was always
  empty.

## 0.2.1

### Fixed

- Lock-free plans (`with-lock: false`) no longer share the per-repository, per-environment
  concurrency group. GitHub keeps only one waiting run per group, so a burst of lock-free CI plans
  could cancel another waiting plan, including a deployment's. Each lock-free run now gets its own
  group. Locked plans still share the per-repository, per-environment group.

## 0.2.0

### Changed

- Updated the workflow job from Ubuntu 24.04 to Ubuntu 26.04.

## 0.1.0

### Changed

- Pinned the workflow job to Ubuntu 24.04 for a stable, versioned runner contract.
- Bumped `OpenSesame/gha-oidc-access/get-role-arn` from the `v2` commit to `v2.0.2`.
- Bumped `aws-actions/configure-aws-credentials` from `v6.2.4` to `v6.3.0`.

## 0.0.1

### Added

- Established the first versioned baseline of the existing reusable workflow.
- Documented the current inputs, secrets, output, permissions, plan artifact behavior, and
  live-system considerations.

This release records existing behavior and does not change the workflow implementation.
