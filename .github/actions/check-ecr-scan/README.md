# Check ECR Scan

Waits for the ECR scan of a pushed image, reads the findings, and writes a "Security Scan Results"
summary. Works with Basic and Enhanced (Inspector) scanning. Report-only by default.

## 🚀 Usage

Run it after the image push, with AWS credentials that allow `ecr:DescribeImageScanFindings`.
The runner needs the AWS CLI.

```yaml
- uses: OpenSesame/core-github-actions/.github/actions/check-ecr-scan@<immutable-commit-sha> # actions/check-ecr-scan/1.0.0
  with:
    repository: idp-api
    image-tag: ${{ github.sha }}
    # Optional: block on fixable high and critical findings.
    # fail-on-severity: high
    # fixable-only: true
```

## 📥 Inputs

| Name                    | Required | Description                                                                                          |
| ----------------------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `repository`            | ✅       | ECR repository name.                                                                                 |
| `image-tag`             | ⚠️       | Image tag. Set exactly one of `image-tag` and `image-digest`.                                        |
| `image-digest`          | ⚠️       | Image digest, such as `sha256:abc`.                                                                  |
| `registry-id`           | ❌       | Registry account ID. Defaults to the caller's account.                                               |
| `region`                | ❌       | Repository region. Defaults to the AWS CLI's region.                                                 |
| `timeout-seconds`       | ❌       | How long to wait for the scan. Default `600`.                                                        |
| `poll-interval-seconds` | ❌       | Seconds between checks. Default `10`.                                                                |
| `fail-on-severity`      | ❌       | `critical`, `high`, `medium`, `low`, or `informational`. Default `none`: never fails.                |
| `fixable-only`          | ❌       | `true` ignores Enhanced findings with no fix. Basic findings carry no fix data, so they still count. |
| `title`                 | ❌       | Detail for the summary heading, such as the environment.                                             |
| `write-step-summary`    | ❌       | `false` skips the job summary. Default `true`.                                                       |

## 📤 Outputs

| Name               | Description                                     |
| ------------------ | ----------------------------------------------- |
| `scan-status`      | `COMPLETE`, `ACTIVE`, `FAILED`, or `TIMED_OUT`. |
| `scan-type`        | `basic` or `enhanced`.                          |
| `highest-severity` | Highest severity found, or `NONE`.              |
| `findings-count`   | Number of findings.                             |
| `blocking-count`   | Findings at or above `fail-on-severity`.        |
| `counts-json`      | Finding counts by severity, as a JSON object.   |

## Behavior

- Report-only: findings, a scan that times out or fails, or an AWS error never fail the step.
- With `fail-on-severity` set, the step fails on a finding at or above it, and also when the scan
  cannot be read, so a missing scan is never a pass.
- Invalid inputs, such as no image or a bad `fail-on-severity`, always fail the step.
- `timeout-seconds` covers the whole wait, including each AWS call. A scan ECR has not started yet
  is waited for until then.
- `UNTRIAGED` and other unrecognized severities are listed but never block.
- `scan-type` is `enhanced` for an `ACTIVE` scan or one that returns Inspector findings. A clean
  scan-on-push Enhanced scan that ends as `COMPLETE` reads as `basic`.
