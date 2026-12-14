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

| Tier     | Meaning                                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `high`   | A destroy that is not part of a replace, or a replace of a stateful resource.                                                   |
| `medium` | Any other replace, an update to an access control resource, or an update to a security-relevant attribute such as `kms_key_id`. |
| `low`    | Creates, other updates, and anything in `lowRiskTypes`.                                                                         |
| `none`   | No meaningful change. Tags-only and noise-only updates are listed, but they do not raise the risk.                              |
| unknown  | The plan could not be summarized.                                                                                               |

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
| `write-step-summary` | ❌       | `true` to also append the markdown to the job summary. Default `false`.                                                                                                    |

## 📤 Outputs

| Name             | Description                                    |
| ---------------- | ---------------------------------------------- |
| `risk`           | `none`, `low`, `medium`, `high`, or `unknown`. |
| `risk-json-path` | Path to `tfplan-risk.json`.                    |
| `markdown-path`  | Path to `tfplan-risk.md`.                      |
| `destroy-count`  | Resources destroyed without being replaced.    |
| `replace-count`  | Resources replaced.                            |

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
    "noiseOnly": 0
  },
  "findings": [
    {
      "address": "aws_db_instance.main",
      "type": "aws_db_instance",
      "action": "delete",
      "tier": "high",
      "reasons": ["Destroys a stateful resource and its data"],
      "attributes": [],
      "replacePaths": [],
      "actionReason": null
    }
  ],
  "tagsOnly": ["aws_s3_bucket.logs"],
  "noiseOnly": [],
  "noiseAttributes": [{ "attribute": "aws_lambda_function.last_modified", "count": 2 }],
  "drift": []
}
```

The schema only gains fields within a major version, so a gate can rely on the ones above.

## Rules

The defaults live in [default-rules.json](default-rules.json) and cover AWS, GitHub, and Okta
resources. A `rules-file` adds to each list:

| Key                     | Effect                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `statefulTypes`         | Destroying or replacing these is high risk.                                                                                       |
| `accessControlTypes`    | Updating or replacing these is at least medium risk.                                                                              |
| `lowRiskTypes`          | Destroying or replacing these stays low, such as `null_resource`, unless a stateful or access control rule also matches the type. |
| `sensitiveAttributes`   | Changing one of these attributes, at any depth, makes an update medium risk.                                                      |
| `tagAttributes`         | Attributes that count as tags.                                                                                                    |
| `noiseAttributes`       | Attributes ignored for every type.                                                                                                |
| `noiseAttributesByType` | Attributes ignored for one type, keyed by type.                                                                                   |
| `maxListed`             | How many items each list in the markdown shows before "…and N more".                                                              |

Type and attribute entries accept `*` as a wildcard. An attribute entry also covers everything
nested under it.

## 🚀 Usage

```yaml
- name: Convert plan to JSON
  run: terraform show -json tfplan > tfplan.json

- name: Summarize plan
  id: summarize
  uses: OpenSesame/core-github-actions/.github/actions/summarize-tf-plan@actions/summarize-tf-plan/v1.0.0
  with:
    plan-json: tfplan.json
    title: ${{ inputs.environment }}
    write-step-summary: 'true'
```
