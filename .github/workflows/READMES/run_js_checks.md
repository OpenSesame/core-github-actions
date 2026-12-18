# Run JS Checks

Lints and format-checks JavaScript and TypeScript with the repo's `lint:js` and `format:prettier`
scripts. It doesn't look for JavaScript or TypeScript files itself, so call it only when the
repository has them. [`run_repo_checks`](run_repo_checks.md) does that, and most repositories should
call it instead.

## Usage

```yaml
jobs:
  js:
    name: JS
    needs: ci-context
    if: ${{ needs.ci-context.outputs.should-run-ci == 'true' }}
    uses: OpenSesame/core-github-actions/.github/workflows/run_js_checks.yml@<released-sha> # workflows/run_js_checks/1.1.0
    permissions:
      contents: read # Required to check out the code to check.
    with:
      commit-identifier: ${{ needs.ci-context.outputs.commit-identifier }}
    secrets:
      ORG_GITHUB_PACKAGES_READ_ONLY_TOKEN: ${{ secrets.ORG_GITHUB_PACKAGES_READ_ONLY_TOKEN }}
```

`ci-context` is the caller's [`resolve_ci_context`](resolve_ci_context.md) job, which picks the commit
to check and skips pushes that an open pull request already covers.

The check is reported as `JS / Checks`.

## Contract

The job sets up Node from `.nvmrc`, runs `npm ci --ignore-scripts` (the tools are npm
devDependencies), then runs each script with `npm run`:

| Script            | Step             | Typical command    |
| ----------------- | ---------------- | ------------------ |
| `lint:js`         | Lint             | `eslint`           |
| `format:prettier` | Check formatting | `prettier --check` |

- Every script step runs even when an earlier one failed, as long as `npm ci` succeeded.
- A missing script fails its own step; npm logs `Missing script: "<name>"`.
- `npm ci` reads `@opensesame` packages from GitHub Packages with `ORG_GITHUB_PACKAGES_READ_ONLY_TOKEN`.
  The secret is optional; without it, repositories that depend on private packages fail to install.
  Pull requests from forks don't get Actions secrets, so private packages fail to install in them.
  Dependabot runs only see Dependabot secrets, so store the token as a Dependabot secret with the same
  name for those.
- With `install-nested-packages: true`, it then runs `npm ci --ignore-scripts` in every other directory
  with a tracked `package-lock.json` (ignoring `.core-services`, `node_modules`, `.terraform`, `dist`,
  `build`, `coverage` and `vendor`), using the same token. Use it when ESLint needs the types in
  sub-packages' `node_modules`. The step lists the directories it found, warns about and skips any
  with a `package.json` but no tracked lockfile (such as vendored code or workspace members), and
  fails if an `npm ci` fails, which skips the script steps. The Node cache covers every
  `package-lock.json`.
- With `node-max-old-space-size` set to a number of MB, the Lint step runs with
  `NODE_OPTIONS=--max-old-space-size=<n>` (appended to any existing `NODE_OPTIONS`). Use it when
  type-aware ESLint dies with "JavaScript heap out of memory". A value that isn't a positive integer
  fails the Lint step. Install and format are unaffected.
- The job fails if any step failed.

## Inputs

| Input                     | Default               | Description                                                                   |
| ------------------------- | --------------------- | ----------------------------------------------------------------------------- |
| `commit-identifier`       | Triggering ref or SHA | Commit SHA, tag, or branch to check                                           |
| `install-nested-packages` | `false`               | Also run `npm ci` in every other directory with a tracked `package-lock.json` |
| `node-max-old-space-size` | empty                 | Node heap limit in MB for the Lint step only; empty keeps Node's default      |

## Secrets

| Secret                                | Required | Description                                                                                    |
| ------------------------------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `ORG_GITHUB_PACKAGES_READ_ONLY_TOKEN` | No       | Read-only token for the org's GitHub Packages npm registry, for private `@opensesame` packages |

## Outputs

| Output      | Value                                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `lint`      | Outcome of the lint step: `success`, `failure`, `cancelled` or `skipped`                                                               |
| `format`    | Outcome of the format-check step: `success`, `failure`, `cancelled` or `skipped`                                                       |
| `baselined` | Number of inline `// eslint-disable…`, `/* eslint-disable…`, `// prettier-ignore` and `/* prettier-ignore` comments in JS and TS files |

## Contribution

Update the workflow, README, and changelog together, and set a version label per
[VERSIONING.md](../../../VERSIONING.md).
