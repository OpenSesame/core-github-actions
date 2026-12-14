# Check ECR Scan Changelog

All notable changes to the `check-ecr-scan` action are documented in this file.

## 1.0.0

### Added

- First release of the `check-ecr-scan` action. It waits for the ECR scan of an image, reads the
  findings, and writes a "Security Scan Results" summary to the job summary.
- Reads Basic findings and Enhanced (Inspector) findings, and skips suppressed Enhanced findings.
- Report-only by default. `fail-on-severity` and `fixable-only` make it block.
- Outputs `scan-status`, `scan-type`, `highest-severity`, `findings-count`, `blocking-count`, and
  `counts-json`.
