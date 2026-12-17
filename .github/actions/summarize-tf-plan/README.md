# summarize-tf-plan Action

## 🧭 Summary

Turns a Terraform plan into a readable risk summary. It answers three questions a raw plan makes
hard to see:

- Did anything meaningful change, or only tags?
- Is a resource changing only because of an attribute nobody should track?
- How risky is the change, for example a destroy that is not part of a replace?

It writes a markdown summary for people and a machine-readable `tfplan-risk.json` that a merge gate
can read later.

## Scope/Limitations

- **Advisory.** The action never fails the step. If the plan cannot be read, the risk is `unknown`
  and a warning is logged. If the reports cannot be written, for example because `output-directory`
  is a file, the `risk` output is still set to `unknown` and the path outputs are empty.
- **Strict input.** A state snapshot, an unsupported `format_version`, a plan marked `errored` or
  `complete: false`, and a plan with `action_invocations` (provider actions) are reported as
  `unknown`, never as `none`. `none` means a valid, complete plan with no meaningful change.
- **Heuristic.** The tiers come from the rules, not from knowing what is safe. Treat `none` and
  `low` as "nothing alarming found", not as proof.
- **Computed values.** An attribute that is only known after apply is reported as meaningful unless
  a tag or noise rule matches it, because a value that becomes unknown can be the effect of a real change
  elsewhere.
- **Attribute values are never read.** The summary and risk file hold resource addresses, resource
  types, and attribute names, not attribute values. Addresses and attribute paths can still
  include `for_each` keys and map keys, which may hold customer data, so treat the reports as
  potentially sensitive and do not publish them outside the repository's audience. Error messages
  name the file and never quote its content. The plan JSON itself can contain secret values: do not
  upload it as an artifact.

### Risk tiers

| Tier     | Meaning                                                                                                                                                                                                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `high`   | A destroy that is not part of a replace, or a replace of a stateful resource.                                                                                                                                                                                                        |
| `medium` | Any other replace, an update to an access control resource, to a security-relevant attribute such as `kms_key_id`, or to a destination attribute such as `aws_cloudwatch_event_target.arn`. A stateful or access control resource deleted outside Terraform that the plan recreates. |
| `low`    | Creates, other updates, and anything in `lowRiskTypes`. Any other resource deleted outside Terraform that the plan recreates.                                                                                                                                                        |
| `none`   | No meaningful change. Tags-only, noise-only, moved, and imported resources and background drift are reported, but they do not raise the risk.                                                                                                                                        |
| unknown  | The plan could not be summarized.                                                                                                                                                                                                                                                    |

## 🔒 Permissions

No GitHub permissions are required.

## Dependencies

- Node.js 24, which the `node24` runner provides.
- A plan converted with `terraform show -json <planfile>`.

## ⚙️ Inputs

| Name                 | Required | Description                                                                                                                                                                |
| -------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan-json`          | ✅       | Path to the plan JSON from `terraform show -json`.                                                                                                                         |
| `rules-file`         | ❌       | JSON file whose lists add to the default rules. It never removes a default.                                                                                                |
| `title`              | ❌       | Heading detail, usually the environment.                                                                                                                                   |
| `output-directory`   | ❌       | Where `tfplan-risk.json` and `tfplan-risk.md` go. Defaults to a new directory under the runner's temp directory for each call, so two plans in one job do not share files. |
| `write-step-summary` | ❌       | `false` to skip appending the markdown to the job summary. Default `true`.                                                                                                 |

## 📤 Outputs

| Name             | Description                                    |
| ---------------- | ---------------------------------------------- |
| `risk`           | `none`, `low`, `medium`, `high`, or `unknown`. |
| `risk-json-path` | Path to `tfplan-risk.json`.                    |
| `markdown-path`  | Path to `tfplan-risk.md`.                      |
| `destroy-count`  | Resources destroyed without being replaced.    |
| `replace-count`  | Resources replaced.                            |

### Labels

A finding's `labels` say what kind of change it is. They never change the tier.

| Label                 | Meaning                                                                                       |
| --------------------- | --------------------------------------------------------------------------------------------- |
| `deploys-code`        | A `codeDeployAttributes` attribute changed, so the update redeploys code.                     |
| `reverts-drift`       | The plan updates an attribute that also drifted: an undone manual change or a perpetual diff. |
| `changes-aws-account` | `classifyValues`: the AWS account in a security or destination attribute changed.             |

### Drift

`resource_drift` lists changes made outside Terraform. The action hides tag-only and
`driftNoiseAttributes` and `driftNoiseAttributesByType` changes, which are mostly provider schema
additions after an upgrade, and all drift of `driftIgnoredTypes`, such as `local_file`, which lives
on the machine that runs the plan. It counts them in `counts.driftNoise`. With
`relevant_attributes` in the plan, each remaining entry has `affectsPlan` set when the plan
depends on it; without it every entry counts as used by the plan. Like Terraform's own plan output,
the markdown lists only drift the plan uses; background drift is in the JSON alone.

A deletion is listed on its own. When the plan recreates the resource (`recreatedByPlan`), it
raises the risk to medium for a stateful or access control type and to low otherwise. A deletion
the plan does not recreate, usually because the configuration no longer declares the resource,
counts in `counts.driftDeletedNotRecreated` and does not raise the risk. Drift whose every
attribute the plan changes back has `revertedByPlan` set and counts in `counts.driftReverted`
instead: the markdown reports it once, on the plan's `reverts-drift` finding.

### `classifyValues`

On by default, and, like every rule, a rules file cannot turn it off. The action compares the
AWS account IDs inside the old and new value of a security or destination attribute and adds the
`changes-aws-account` label when one differs. The IDs are compared in memory and dropped: no
report holds a value or an account ID.

### `tfplan-risk.json` (schema 1)

```json
{
  "schema": 1,
  "title": "prod",
  "risk": "high",
  "counts": {
    "create": 0,
    "update": 1,
    "destroy": 1,
    "replace": 0,
    "forget": 0,
    "other": 0,
    "tagsOnly": 4,
    "noiseOnly": 0,
    "moved": 1,
    "imported": 0,
    "driftDeleted": 0,
    "driftRelevant": 0,
    "driftBackground": 1,
    "driftNoise": 5,
    "driftReverted": 0,
    "driftDeletedNotRecreated": 0
  },
  "findings": [
    {
      "address": "aws_db_instance.main",
      "type": "aws_db_instance",
      "action": "delete",
      "tier": "high",
      "reasons": ["Destroys a stateful resource and its data"],
      "notes": [{ "tag": "stateful: its data is lost" }],
      "attributes": [],
      "replacePaths": [],
      "actionReason": null,
      "labels": []
    }
  ],
  "moves": [{ "address": "aws_iam_role.app", "type": "aws_iam_role", "previousAddress": "aws_iam_role.old" }],
  "imports": [],
  "tagsOnly": ["aws_s3_bucket.logs"],
  "noiseOnly": [],
  "noiseAttributes": [{ "attribute": "aws_lambda_function.last_modified", "count": 2 }],
  "drift": [
    {
      "address": "aws_lambda_function.app",
      "type": "aws_lambda_function",
      "action": "update",
      "attributes": ["description"],
      "affectsPlan": false,
      "tier": "none",
      "revertedByPlan": false,
      "recreatedByPlan": false
    }
  ]
}
```

`notes` are the short tags the markdown's Change column shows; `reasons` say the same as sentences.
The schema only gains fields within a major version, so a gate can rely on the ones above.

## Rules

The defaults live in [default-rules.json](default-rules.json) and cover AWS, GitHub, and Okta
resources. A `rules-file` adds to each list:

| Key                           | Effect                                                                                                                            |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `statefulTypes`               | Destroying or replacing these is high risk.                                                                                       |
| `accessControlTypes`          | Updating or replacing these is at least medium risk.                                                                              |
| `lowRiskTypes`                | Destroying or replacing these stays low, such as `null_resource`, unless a stateful or access control rule also matches the type. |
| `sensitiveAttributes`         | Changing one of these attributes, at any depth, makes an update medium risk.                                                      |
| `tagAttributes`               | Attributes that count as tags.                                                                                                    |
| `noiseAttributes`             | Attributes ignored for every type.                                                                                                |
| `noiseAttributesByType`       | Attributes ignored for one type, keyed by type.                                                                                   |
| `codeDeployAttributes`        | Attributes whose change labels a finding `deploys-code`, at any depth.                                                            |
| `driftNoiseAttributes`        | Attributes ignored in drift only, by default `region`, `attachment_count`, and the AWS provider 6.x additions.                    |
| `driftNoiseAttributesByType`  | Attributes ignored in drift only for one type, keyed by type.                                                                     |
| `driftIgnoredTypes`           | Types whose drift is ignored, by default `local_file` and `local_sensitive_file`.                                                 |
| `destinationAttributesByType` | Attributes, keyed by type, that set where data is sent. Updating one is medium risk.                                              |
| `classifyValues`              | On by default: the `changes-aws-account` label. See above.                                                                        |
| `maxListed`                   | How many items each list in the markdown shows before "…and N more".                                                              |

Access control types are listed by name. Wildcards such as `*_policy` and `*_permission` are not
used, because they also match scaling policies and similar resources.

Type and attribute entries accept `*` as a wildcard. An attribute entry also covers everything
nested under it.

## 🚀 Usage

```yaml
- name: Convert plan to JSON
  run: terraform show -json tfplan > tfplan.json

- name: Summarize plan
  id: summarize
  uses: OpenSesame/core-github-actions/.github/actions/summarize-tf-plan@actions/summarize-tf-plan/v1.1.0
  with:
    plan-json: tfplan.json
    title: ${{ inputs.environment }}
```
