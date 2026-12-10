# Terraform Validate and Plan Environment Roots Workflow Changelog

All notable changes to the **tf_validate_plan_env_roots** reusable workflow are documented in this
file.

> **Deprecated:** replaced by [`tf_plan_env_roots`](tf_plan_env_roots.md). Only security
> fixes, such as 1.0.1, are released.

## 1.0.1

### Fixed

- Composes `tf_validate_plan_single_root` 1.0.1, whose `terraform init` steps run without
  `-upgrade` (HCSEC-2026-64), so they use each root's committed `.terraform.lock.hcl` and fail if it
  doesn't satisfy the constraints. Without a lock file, init still picks the newest allowed
  versions, so commit one.

### Upgrading

- To get this fix, change your `uses:` line to the commit of the
  `workflows/tf_validate_plan_env_roots/1.0.1` tag (see the repo's Tags page). Nothing else in
  your workflow changes.
- If your plan then fails with "Resource instance managed by newer provider version", your lock
  file is older than what's deployed. On your machine, run `terraform init -upgrade` in that
  Terraform folder, review the `.terraform.lock.hcl` change, and commit it. CI no longer does this
  for you.
- This workflow is deprecated. Move to `tf_plan_env_roots` when you can.

## 1.0.0

### Changed

- **Breaking:** composes `tf_validate_plan_single_root` 1.0.0, and the matrix job is renamed from
  `TF-Validate-Plan-Roots` (`TF Validate/Plan ENV Roots (<environment>, false)`) to `environment`,
  named after its environment. With a caller job named `Terraform`, checks read
  `Terraform / <environment> / Validate Plan`. Required status checks that use the old names must be
  updated.
- **Breaking:** workflow-level permissions are `{}` and the job requests `id-token: write` and
  `contents: read`, so the caller job must grant both.

### Removed

- The `with-lock` matrix dimension, which was `false` for every environment. Plans stay lock-free.

## 0.2.1

### Fixed

- Composes `tf_validate_plan_single_root` 0.2.1, so the lock-free dev, stage, and prod plans no
  longer share a concurrency group with plans from other workflow runs. A burst of CI runs no longer
  cancels another run's waiting plan. Calls within one run that use the same environment and
  Terraform root still share a group.

## 0.2.0

### Changed

- Updated the composed environment plan jobs from Ubuntu 24.04 to Ubuntu 26.04.

## 0.1.0

### Changed

- Pinned the composed environment plan jobs to Ubuntu 24.04 for a stable, versioned runner
  contract.

## 0.0.1

### Added

- Established the first versioned baseline of the existing reusable workflow.
- Documented the current inputs, secrets, environment matrix, workspace selection, and
  live-system planning considerations.

This release records existing behavior and does not change the workflow implementation.
