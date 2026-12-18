# Terraform Plan a Single Root

Runs `terraform init` and `plan` for one root in a GitHub environment and writes the plan to the job
summary. Validate runs in Repo Checks ([`run_terraform_checks`](run_terraform_checks.md)) instead,
and init uses the root's required, committed `.terraform.lock.hcl`. It never applies, but providers
and data sources may contact live systems.

## Pairing plan and apply

Pair this workflow with an apply that also uses the committed lock file: `tf_apply` 0.3.0, or
`deploy_environment` and `deploy_thru_prod` 0.4.0 or later. Earlier versions run
`terraform init -upgrade`, so they can apply newer providers than this plan showed.

## Prerequisites

- Commit `.terraform.lock.hcl` in the Terraform root with the provider versions approved for the
  plan. `terraform init` runs with `-lockfile=readonly`, so the plan fails when the lock file is
  missing or doesn't satisfy the version constraints.

## Usage

```yaml
jobs:
  terraform:
    name: Terraform
    uses: OpenSesame/core-github-actions/.github/workflows/tf_plan_single_root.yml@<released-sha> # workflows/tf_plan_single_root/1.2.0
    permissions:
      id-token: write # Required to assume the plan role.
      contents: read # Required to check out the Terraform code.
    with:
      environment: dev
      oidc-domain: core
      commit-identifier: ${{ github.sha }}
      terraform-workspace: dev
      terraform-root: terraform/dev
      terraform-version: 1.14.0
    secrets:
      ORG_READ_ONLY_SSH_KEY: ${{ secrets.ORG_READ_ONLY_SSH_KEY }}
      ORG_GITHUB_PACKAGES_READ_ONLY_TOKEN: ${{ secrets.ORG_GITHUB_PACKAGES_READ_ONLY_TOKEN }}
```

The check is reported as `<caller job name> / Plan`.

## Build artifact directories

Terraform that packages build output, like a Lambda `source_path` or an `archive_file`
`source_dir`, fails to plan when CI hasn't built it. After `terraform init`, the workflow reads the
`.tf` and `.tf.json` files of the root and every local module in `.terraform/modules/modules.json`,
and creates each directory that a string starting with `${path.module}`, `${path.root}`, or
`${path.cwd}` points to, when the directory:

- is missing and inside the repository
- is ignored by git, so it's build output and not a mistyped path
- doesn't look like a file (a last segment such as `index.js`)
- comes from a string with no other interpolation, such as `${var.name}`

It skips remote modules, commented lines, `output_path` values, which Terraform writes, and
`fileexists()` arguments, because it fails on a directory. It annotates what it doesn't create. List
any other directories in `build-artifact-directory`, or set `detect-build-artifact-directories` to
`false` to turn detection off.

Each created directory, and each empty directory from `build-artifact-directory`, gets an empty
`.terraform-plan-placeholder` file, because `archive_file` refuses to zip an empty directory. The
plan shows changed package hashes for that code, since it doesn't contain the real build output.

## Inputs

| Input                               | Required | Default | Description                                                                                                           |
| ----------------------------------- | -------- | ------- | --------------------------------------------------------------------------------------------------------------------- |
| `environment`                       | Yes      |         | GitHub environment and AWS account environment                                                                        |
| `oidc-domain`                       | Yes      |         | AWS role domain, such as `core` or `reveng`                                                                           |
| `commit-identifier`                 | Yes      |         | Commit SHA, tag, or branch to plan                                                                                    |
| `terraform-workspace`               | Yes      |         | Workspace to select or create                                                                                         |
| `terraform-root`                    | Yes      |         | Terraform directory relative to the repo root                                                                         |
| `terraform-version`                 | Yes      |         | Terraform CLI version                                                                                                 |
| `with-lock`                         | No       | `true`  | Lock state while planning; locked plans for an env run one at a time                                                  |
| `write-artifact`                    | No       | `false` | Upload the rendered plan as `terraform-plan-<environment>`                                                            |
| `build-artifact-directory`          | No       |         | Newline-separated directories to create before planning, as paths relative to `terraform-root`; `..` may leave it     |
| `detect-build-artifact-directories` | No       | `true`  | Create the missing build artifact directories that the Terraform references; see [above](#build-artifact-directories) |
| `summarize-risk`                    | No       | `true`  | Add a plan risk summary to the job summary and upload `terraform-plan-risk-<environment>`; see [below](#plan-risk)    |
| `artifact-suffix`                   | No       |         | Suffix for both artifact names, to plan two roots for one environment; see [below](#artifact-names)                   |

Outputs: `plan-artifact-name` (empty unless `write-artifact` is `true`), `plan-risk` and
`plan-risk-artifact-name` (see [below](#plan-risk)). Terraform gets no GitHub token.

## Plan risk

By default the workflow runs [`summarize-tf-plan`](../../actions/summarize-tf-plan/README.md)
on the plan. It adds a summary of which changes are meaningful and which are only tags or known
noise to the job summary, after the workspace and Terraform details and before the collapsed full
plan, and rates the plan `none`, `low`, `medium` or `high`. A destroy that isn't part
of a replace, or a replace of a stateful resource, is `high`.

- `plan-risk` is that rating. It is `unknown` when the plan couldn't be assessed, and empty when
  `summarize-risk` is `false`.
- The `terraform-plan-risk-<environment>` artifact, named in the `plan-risk-artifact-name` output,
  holds `tfplan-risk.json`, the machine-readable result a merge gate can read. It lists resource
  addresses, which can include `for_each` keys, but no attribute values.
- It is advisory. The steps use `continue-on-error`, so a failure to render or summarize the plan
  never fails the job. The plan JSON, which holds secret values, stays in the runner's temp directory
  and is deleted at the end of the job.

## Artifact names

The plan artifact is `terraform-plan-<environment>` and the plan risk artifact is
`terraform-plan-risk-<environment>`. A caller that plans more than one root for the same environment
in one run, such as `terraform/dev/application` and `terraform/dev/static`, must give each call a
different `artifact-suffix`, or the uploads collide. With `artifact-suffix: static` the names are
`terraform-plan-dev-static` and `terraform-plan-risk-dev-static`. Characters other than letters,
digits, `.`, `_` and `-` become `-`, so a root path such as `terraform/dev/static` also works.

## Contribution

Update the workflow, README, and changelog together, and set a version label per
[VERSIONING.md](../../../VERSIONING.md).
