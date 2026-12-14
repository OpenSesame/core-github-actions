# Summarize Terraform Plan Changelog

All notable changes to the `summarize-tf-plan` action are documented in this file.

## 1.0.0

### Added

- Reads a plan from `terraform show -json` and sorts each resource change into a risk tier: a
  destroy that is not part of a replace and a replace of a stateful resource are high, other
  replaces and updates to access control or security-relevant attributes are medium, and the rest
  are low.
- Reports updates that change only tags, or only attributes the rules treat as noise, apart from
  meaningful changes, and lists the noisy attributes so they can be ignored at the source.
- Writes `tfplan-risk.json` (schema 1) and `tfplan-risk.md`, and sets the `risk`,
  `risk-json-path`, `markdown-path`, `destroy-count`, and `replace-count` outputs.
- Default rules for AWS, GitHub, and Okta resources, extended by an optional `rules-file`.
