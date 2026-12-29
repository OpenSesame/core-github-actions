# Terraform Plan a Single Root Workflow Changelog

All notable changes to the **tf_plan_single_root** reusable workflow are documented in this file.

## 1.4.1

### Fixed

- Bumped `OpenSesame/gha-oidc-access/get-role-arn` from `v2.0.2` to `v2.0.3`. `v2.0.2` runs
  `actions/checkout@v6` by tag inside, so the sign-in step fails in any repository that requires
  actions to be pinned to a full-length commit SHA. `v2.0.3` pins that checkout (MP-1717).

## 1.4.0

### Added

- `artifact-suffix` input, empty by default. When set, it is added to the plan and plan risk
  artifact names, as `terraform-plan-<environment>-<suffix>` and
  `terraform-plan-risk-<environment>-<suffix>`, so a caller that plans two roots for the same
  environment in one run no longer uploads two artifacts with the same name. Characters that
  aren't letters, digits, `.`, `_` or `-` become `-`. Without it the names are unchanged.
- `plan-risk-artifact-name` output with the plan risk artifact's name. Empty when `summarize-risk`
  is `false`.

## 1.3.0

### Changed

- The plan risk summary now appears in the job summary between the plan details (workspace, AWS
  environment, root, and Terraform version) and the collapsed full plan, instead of after it.
- The collapsed full plan is written by its own step. GitHub drops a step's whole summary when it
  is over 1 MiB, so a very large plan can no longer hide the plan details and risk summary.
- Runs `summarize-tf-plan` 1.1.0, which adds change labels, moved and imported resources, and a
  split of drift into what the plan uses and background noise. Risk ratings can be higher than
  before for the same plan, for example for a change to where data is sent.

## 1.2.0

### Added

- `summarize-risk` input, `true` by default. After the plan, the workflow runs `summarize-tf-plan`
  1.0.0, which adds a summary of meaningful changes versus tag-only and noise changes, with a risk
  rating, to the job summary, and uploads `tfplan-risk.json` as `terraform-plan-risk-<environment>`.
  It is advisory and never fails the job. The plan JSON is kept in the runner's temp directory and
  deleted at the end of the job.
- `plan-risk` output with the highest risk tier: `none`, `low`, `medium`, `high`, or `unknown`.
  Empty when `summarize-risk` is `false`.

## 1.1.0

### Added

- `detect-build-artifact-directories` input, `true` by default. After `terraform init`, the workflow
  creates the missing, git-ignored directories that the root and its local modules reference with
  `${path.module}`, `${path.root}` or `${path.cwd}` strings in `.tf` and `.tf.json` files, so most
  callers no longer need
  `build-artifact-directory`. It skips remote modules, paths that look like files, paths with other
  interpolation, paths outside the repository, `fileexists()` arguments and `output_path` values,
  and annotates what it skips. `build-artifact-directory` still works, for paths that
  detection can't find.

### Changed

- Each detected directory, and each `build-artifact-directory` directory that is empty, gets an
  empty `.terraform-plan-placeholder` file, so `archive_file` can zip it. `archive_file` fails on
  an empty directory ("archive has not been created as it would be empty").

## 1.0.1

### Changed

- Bumped `actions/upload-artifact` from 7.0.1 to 7.0.2, pinned by commit SHA.
- SSH to github.com is set up by `configure-github-ssh` 1.0.0 instead of an inline step that ran
  `ssh-keyscan`. It pins GitHub's published host keys and keeps the key in `RUNNER_TEMP`, which the
  runner empties after the job. It fails if `~/.ssh/config` already exists with other content.

## 1.0.0

### Added

- First release, replacing `tf_validate_plan_single_root`, which is deprecated with no direct upgrade
  path. Inputs, secrets and the `plan-artifact-name` output match `tf_validate_plan_single_root`
  1.0.0.
- One job, `plan` ("Plan"), so the check reads `<caller job name> / Plan`. It runs `terraform init`,
  selects the workspace, and runs `terraform plan`, writing the plan to the job summary.
- Unlocked plans' concurrency group includes the Terraform workspace as well as the run and root, so
  plans of the same root into different workspaces in one run don't queue or cancel each other.
- The SSH key is written under `umask 077`, so it's never readable by other users, even briefly, and
  `ssh-keyscan` runs with a 30-second timeout so a stalled connection can't hang the job.
- No `terraform validate` step: validate runs in Repo Checks (`run_terraform_checks`
  `validate:terraform`) before plan, without a backend or credentials.
- `terraform init` runs with `-lockfile=readonly` instead of `-upgrade`. It installs the provider
  versions in the root's committed `.terraform.lock.hcl`, and fails when the lock file is missing or
  doesn't satisfy the version constraints, so a plan never picks its own provider versions.
- Before upgrading, refresh each root's lock file. Earlier runs used `-upgrade`, so state can record
  newer providers than the committed lock file, and Terraform refuses to run an older provider than
  the one that last wrote a resource ("Resource instance managed by newer provider version"). Run
  `terraform init -upgrade` in each root. It selects the newest providers the constraints allow and
  can also update modules, so review the lock-file diff against the versions the last apply used,
  raise the constraints if they no longer allow those versions, and commit `.terraform.lock.hcl`.
- To roll back after a later apply, don't plan or deploy the older commit again: its constraints and
  lock file can select providers older than state. Make a new commit from the older code with
  constraints and a lock file compatible with current state, plan it, and deploy that commit.
