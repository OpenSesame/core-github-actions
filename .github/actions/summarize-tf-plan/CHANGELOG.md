# Summarize Terraform Plan Changelog

All notable changes to the `summarize-tf-plan` action are documented in this file.

## 1.2.0

### Changed

- Drift that the plan changes back is no longer listed a second time. It is reported once, on the
  `reverts-drift` finding. Such drift no longer counts as used by the plan or as background drift.
- The findings table has the columns Risk, Action (New, Update in place, Destroy, Replace), Resource,
  and Change. Change replaces the Why sentences with short notes, such as `security: principal`,
  `forced by: ami`, or `reverts drift`, and names each changed attribute once.
- The findings table shows each address on several lines: the resource (`type.name`) first, then
  each module it sits in, innermost first. The JSON keeps the full address.
- A resource deleted outside Terraform raises the risk only when the plan recreates it. One the plan
  does not recreate, usually because the configuration no longer declares it, is listed apart and
  counted as "deleted outside Terraform, not recreated".
- Drift ignores `attachment_count`, and `policy_scope`, `resource_arn`, and `revision_id` on
  `aws_cloudwatch_log_resource_policy`, which the AWS provider 6.x adds.
- The markdown no longer lists tag-only or noise-only resources: the verdict counts them. It also
  leaves out background drift, which Terraform's own plan output hides too, and its count. The JSON
  keeps all of them.
- Drift on `local_file` and `local_sensitive_file` is ignored: these files live on the machine that
  runs the plan, so on a fresh CI runner they always look deleted.
- `classifyValues` is on by default, so a security or destination attribute that moves to another
  AWS account is labeled `changes-aws-account` without a rules file. No account ID is reported.

### Added

- Each finding gains `notes`, the short tags the Change column shows, each with the attributes it
  is about. `reasons` keeps the same as sentences.
- Each `drift` entry gains `revertedByPlan` and `recreatedByPlan`, and `counts` gains
  `driftReverted` and `driftDeletedNotRecreated`.
- `driftNoiseAttributesByType`: drift noise attributes for one type, keyed by type.
- `driftIgnoredTypes`: types whose drift is ignored.

## 1.1.0

### Added

- Findings carry a `labels` list. `deploys-code` marks a change to a code-deploy attribute
  (`codeDeployAttributes`: `source_code_hash`, `image_uri`, `s3_object_version`, `filename`,
  `s3_key`), and `reverts-drift` marks an update of an attribute that also drifted.
- The markdown names the changed attributes and labels of lower-risk changes, and shows every tier
  in one table when a plan has fewer than 10 findings.
- Moved resources (`previous_address`) and imported resources (`importing`) are reported, even
  when the plan changes nothing else: `counts.moved`, `counts.imported`, and the `moves` and
  `imports` lists. They do not raise the risk.
- Drift is split with the plan's `relevant_attributes` into changes this plan uses and background
  changes, and `driftNoiseAttributes` (default `region` and the AWS provider 6.x additions) hides
  provider schema noise. Each `drift` entry gains `affectsPlan` and `tier`, and `counts` gains
  `driftDeleted`, `driftRelevant`, `driftBackground`, and `driftNoise`.
- A resource deleted outside Terraform is listed on its own. It raises the risk to medium when it
  is a stateful or access control type, and to low otherwise.
- `destinationAttributesByType`: changing an attribute that sets where data is sent, such as
  `aws_cloudwatch_event_target.arn`, makes an update medium ("Changes where data is sent").
- Default access control types: `aws_cloudwatch_event_permission`,
  `aws_cloudwatch_event_bus_policy`, `aws_cloudwatch_log_resource_policy`,
  `aws_ecr_repository_policy`, `aws_lambda_layer_version_permission`, and
  `aws_api_gateway_rest_api_policy`. Default sensitive attributes: `principal`, `principals`,
  `source_account`, `source_arn`, and `condition`.
- Opt-in `classifyValues` rule: labels a change as `changes-aws-account` when the AWS account in a
  security or destination attribute changed. It never emits an account ID.

### Changed

- The verdict line also counts moves, imports, deletions outside Terraform, drift used by the
  plan, and background drift. Without `relevant_attributes` all drift counts as used by the plan.
- Plans that now match the new default rules can have a higher risk than under 1.0.0.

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
