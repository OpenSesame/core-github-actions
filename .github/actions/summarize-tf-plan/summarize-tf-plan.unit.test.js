const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  collectChanges,
  compileRules,
  loadRules,
  main,
  mergeRules,
  renderMarkdown,
  summarizePlan,
  validatePlan,
} = require('./summarize-tf-plan');

const prodPlan = require('./fixtures/prod-provider-upgrade.plan.json');
const stagePlan = require('./fixtures/stage-cross-account.plan.json');

const PLAN_ENVELOPE = { format_version: '1.2', planned_values: {} };

const SECRET = 'hunter2-do-not-print';

const rules = compileRules(loadRules());

// action_reason sits beside change in a real plan, so it is lifted out of the change options.
const resource = (address, actions, { before = {}, after = {}, action_reason, ...rest } = {}) => ({
  address,
  type: address.split('.')[0],
  ...(action_reason && { action_reason }),
  change: { actions, before, after, ...rest },
});

const summarize = (resourceChanges, extra = {}) =>
  summarizePlan({ ...PLAN_ENVELOPE, resource_changes: resourceChanges, ...extra }, rules, {
    title: 'dev',
  });

describe('collectChanges', () => {
  const diff = (before, after, unknown) => {
    const changes = [];
    collectChanges(before, after, unknown, '', changes);
    return changes;
  };

  it('reports nested attribute paths that differ', () => {
    expect(diff({ a: { b: 1, c: 2 } }, { a: { b: 1, c: 3 } })).toEqual([
      { path: 'a.c', computed: false },
    ]);
  });

  it('folds array positions into the array attribute', () => {
    const changes = diff(
      { rule: [{ port: 1 }, { port: 2 }] },
      { rule: [{ port: 1 }, { port: 3 }] }
    );
    expect(changes).toEqual([{ path: 'rule.port', computed: false }]);
  });

  it('reports added and removed attributes', () => {
    const paths = diff({ a: 1 }, { b: 2 }).map(({ path }) => path);
    expect(paths.sort()).toEqual(['a', 'b']);
  });

  it('marks unknown values as computed', () => {
    expect(diff({ arn: 'x' }, {}, { arn: true })).toEqual([{ path: 'arn', computed: true }]);
  });

  it('reports nothing when the values match', () => {
    expect(diff({ a: [1, 2], b: { c: null } }, { a: [1, 2], b: { c: null } })).toEqual([]);
  });
});

describe('summarizePlan', () => {
  it('reports no risk for an empty plan', () => {
    const result = summarize([]);
    expect(result.risk).toBe('none');
    expect(result.findings).toEqual([]);
  });

  it('ignores no-ops and data source reads', () => {
    const result = summarize([
      resource('aws_s3_bucket.a', ['no-op']),
      resource('data.aws_caller_identity.me', ['read']),
    ]);
    expect(result.risk).toBe('none');
    expect(result.counts).toMatchObject({ create: 0, update: 0, destroy: 0, tagsOnly: 0 });
  });

  it('puts an update that changes only tags in tags-only and keeps the risk at none', () => {
    const result = summarize([
      resource('aws_s3_bucket.logs', ['update'], {
        before: { tags: { Team: 'a' }, tags_all: { Team: 'a' }, acl: 'private' },
        after: { tags: { Team: 'b' }, tags_all: { Team: 'b' }, acl: 'private' },
      }),
    ]);
    expect(result.tagsOnly).toEqual(['aws_s3_bucket.logs']);
    expect(result.findings).toEqual([]);
    expect(result.risk).toBe('none');
  });

  it('treats tags_all that only becomes known after apply as a tag change', () => {
    const result = summarize([
      resource('aws_s3_bucket.logs', ['update'], {
        before: { tags: { Team: 'a' }, tags_all: { Team: 'a' } },
        after: { tags: { Team: 'b' } },
        after_unknown: { tags_all: true },
      }),
    ]);
    expect(result.tagsOnly).toEqual(['aws_s3_bucket.logs']);
  });

  it('puts an update that changes only noise attributes in noise-only and tallies them', () => {
    const result = summarize([
      resource('aws_lambda_function.a', ['update'], {
        before: { last_modified: '1', handler: 'h' },
        after: { last_modified: '2', handler: 'h' },
      }),
      resource('aws_lambda_function.b', ['update'], {
        before: { last_modified: '1' },
        after: { last_modified: '3' },
      }),
    ]);
    expect(result.noiseOnly).toEqual(['aws_lambda_function.a', 'aws_lambda_function.b']);
    expect(result.noiseAttributes).toEqual([
      { attribute: 'aws_lambda_function.last_modified', count: 2 },
    ]);
    expect(result.risk).toBe('none');
  });

  it('applies per-type noise only to that type', () => {
    const result = summarize([
      resource('aws_s3_object.a', ['update'], {
        before: { version_id: 'v1' },
        after: { version_id: 'v2' },
      }),
      resource('aws_instance.b', ['update'], {
        before: { version_id: 'v1' },
        after: { version_id: 'v2' },
      }),
    ]);
    expect(result.noiseOnly).toEqual(['aws_s3_object.a']);
    expect(result.findings.map(({ address }) => address)).toEqual(['aws_instance.b']);
  });

  it('rates an ordinary update low and names the changed attribute', () => {
    const result = summarize([
      resource('aws_instance.a', ['update'], {
        before: { instance_type: 't3.small' },
        after: { instance_type: 't3.large' },
      }),
    ]);
    expect(result.risk).toBe('low');
    expect(result.findings[0]).toMatchObject({ tier: 'low', attributes: ['instance_type'] });
  });

  it('rates an update to a security-relevant attribute medium', () => {
    const result = summarize([
      resource('aws_db_instance.a', ['update'], {
        before: { deletion_protection: true },
        after: { deletion_protection: false },
      }),
    ]);
    expect(result.risk).toBe('medium');
    expect(result.findings[0].reasons[0]).toContain('deletion_protection');
  });

  it('rates an update to an access control type medium', () => {
    const result = summarize([
      resource('okta_group_membership.a', ['update'], {
        before: { users: ['a'] },
        after: { users: ['b'] },
      }),
    ]);
    expect(result.risk).toBe('medium');
  });

  it('rates an update to a nested security-relevant attribute medium', () => {
    const result = summarize([
      resource('aws_launch_template.a', ['update'], {
        before: { block_device_mappings: [{ ebs: [{ kms_key_id: 'key-1' }] }] },
        after: { block_device_mappings: [{ ebs: [{ kms_key_id: 'key-2' }] }] },
      }),
    ]);
    expect(result.risk).toBe('medium');
    expect(result.findings[0].attributes).toEqual(['block_device_mappings.ebs.kms_key_id']);
  });

  it('sees a computed security-relevant child when an object appears', () => {
    const result = summarize([
      resource('aws_launch_template.a', ['update'], {
        before: { settings: null },
        after: { settings: {} },
        after_unknown: { settings: { kms_key_id: true } },
      }),
    ]);
    expect(result.risk).toBe('medium');
    expect(result.findings[0].attributes).toEqual([
      'settings',
      'settings.kms_key_id (known after apply)',
    ]);
  });

  it('sees a known security-relevant child when a block is added', () => {
    const result = summarize([
      resource('aws_launch_template.a', ['update'], {
        before: { block_device_mappings: [] },
        after: { block_device_mappings: [{ ebs: [{ kms_key_id: 'key-1', volume_size: 10 }] }] },
      }),
    ]);
    expect(result.risk).toBe('medium');
    expect(result.findings[0].attributes).toContain('block_device_mappings.ebs.kms_key_id');
  });

  it('rates an ECS task definition change and an S3 etag change as meaningful', () => {
    const result = summarize([
      resource('aws_ecs_service.a', ['update'], {
        before: { task_definition: 'a:1' },
        after: { task_definition: 'a:2' },
      }),
      resource('aws_s3_object.b', ['update'], {
        before: { etag: 'x' },
        after: { etag: 'y' },
      }),
    ]);
    expect(result.noiseOnly).toEqual([]);
    expect(result.risk).toBe('low');
    expect(result.findings).toHaveLength(2);
  });

  it('keeps an update to a nested attribute that is not security-relevant low', () => {
    const result = summarize([
      resource('aws_launch_template.a', ['update'], {
        before: { block_device_mappings: [{ ebs: [{ volume_size: 10 }] }] },
        after: { block_device_mappings: [{ ebs: [{ volume_size: 20 }] }] },
      }),
    ]);
    expect(result.risk).toBe('low');
  });

  it('rates a pure destroy high and counts it apart from replaces', () => {
    const result = summarize([
      resource('aws_instance.a', ['delete'], {
        action_reason: 'delete_because_no_resource_config',
      }),
    ]);
    expect(result.risk).toBe('high');
    expect(result.counts).toMatchObject({ destroy: 1, replace: 0 });
    expect(result.findings[0].reasons[0]).toContain('removed from the configuration');
  });

  it('rates a destroy of a low-risk type low', () => {
    const result = summarize([resource('null_resource.a', ['delete'])]);
    expect(result.risk).toBe('low');
  });

  it.each([
    ['delete', 'create'],
    ['create', 'delete'],
  ])('treats %s then %s as a replace, not a destroy', (first, second) => {
    const result = summarize([
      resource('aws_instance.a', [first, second], {
        before: { ami: 'a' },
        after: { ami: 'b' },
        replace_paths: [['ami']],
        action_reason: 'replace_because_cannot_update',
      }),
    ]);
    expect(result.counts).toMatchObject({ replace: 1, destroy: 0 });
    expect(result.findings[0]).toMatchObject({
      tier: 'medium',
      replacePaths: ['ami'],
      actionReason: 'replace_because_cannot_update',
    });
  });

  it('rates a replace of a stateful type high', () => {
    const result = summarize([
      resource('aws_db_instance.a', ['delete', 'create'], {
        before: { engine: 'a' },
        after: { engine: 'b' },
      }),
    ]);
    expect(result.risk).toBe('high');
  });

  it('rates a create low', () => {
    const result = summarize([
      resource('aws_s3_bucket.a', ['create'], { before: null, after: {} }),
    ]);
    expect(result.risk).toBe('low');
    expect(result.counts.create).toBe(1);
  });

  it('keeps an update with computed values meaningful', () => {
    const result = summarize([
      resource('aws_instance.a', ['update'], {
        before: { subnet_id: 's-1' },
        after: {},
        after_unknown: { subnet_id: true },
      }),
    ]);
    expect(result.findings[0].attributes).toEqual(['subnet_id (known after apply)']);
  });

  it('takes the highest tier across findings', () => {
    const result = summarize([
      resource('aws_instance.a', ['create'], { before: null, after: {} }),
      resource('aws_instance.b', ['delete']),
      resource('aws_s3_bucket.c', ['update'], {
        before: { tags: {} },
        after: { tags: { a: 'b' } },
      }),
    ]);
    expect(result.risk).toBe('high');
    expect(result.counts).toMatchObject({ create: 1, destroy: 1, tagsOnly: 1 });
  });

  it('reports drift that changed outside Terraform', () => {
    const result = summarize([], {
      resource_drift: [
        resource('aws_instance.a', ['update'], {
          before: { instance_type: 'a' },
          after: { instance_type: 'b' },
        }),
        resource('aws_s3_bucket.b', ['update'], {
          before: { tags: {} },
          after: { tags: { a: 'b' } },
        }),
      ],
    });
    expect(result.drift).toEqual([
      {
        address: 'aws_instance.a',
        type: 'aws_instance',
        action: 'update',
        attributes: ['instance_type'],
        affectsPlan: true,
        tier: 'none',
        revertedByPlan: false,
        recreatedByPlan: false,
      },
    ]);
    expect(result.counts.driftNoise).toBe(1);
    expect(result.risk).toBe('none');
  });

  it('flags an unrecognized action as medium', () => {
    const result = summarize([resource('aws_instance.a', ['mystery'])]);
    expect(result.risk).toBe('medium');
    expect(result.counts.other).toBe(1);
  });

  it('rejects input that is not a plan object', () => {
    expect(() => summarizePlan([], rules)).toThrow('must be an object');
  });

  it('never puts attribute values in the result or the markdown', () => {
    const result = summarize([
      resource('aws_db_instance.a', ['update'], {
        before: { password: 'old', note: SECRET },
        after: { password: SECRET, note: 'new' },
        before_sensitive: { password: true },
        after_sensitive: { password: true },
      }),
    ]);
    const output = JSON.stringify(result) + renderMarkdown(result);
    expect(output).not.toContain(SECRET);
    expect(result.findings[0].attributes.sort()).toEqual(['note', 'password']);
  });
});

describe('validatePlan', () => {
  it('accepts a complete plan, with or without changes', () => {
    expect(() => validatePlan({ ...PLAN_ENVELOPE, complete: true })).not.toThrow();
    expect(() => validatePlan({ format_version: '1.2', resource_changes: [] })).not.toThrow();
  });

  it.each([
    ['a state snapshot', { format_version: '1.0', values: { root_module: {} } }],
    ['an unsupported format', { ...PLAN_ENVELOPE, format_version: '2.0' }],
    ['a missing format version', { planned_values: {} }],
    ['an errored plan', { ...PLAN_ENVELOPE, errored: true }],
    ['an incomplete plan', { ...PLAN_ENVELOPE, complete: false }],
    ['a plan with provider actions', { ...PLAN_ENVELOPE, action_invocations: [{}] }],
  ])('rejects %s', (_name, plan) => {
    expect(() => validatePlan(plan)).toThrow();
  });
});

describe('mergeRules', () => {
  const base = readJson();

  function readJson() {
    return JSON.parse(readFileSync(join(__dirname, 'default-rules.json'), 'utf8'));
  }

  it('adds to the defaults without removing any', () => {
    const merged = mergeRules(base, {
      statefulTypes: ['aws_custom_db'],
      noiseAttributesByType: { aws_s3_object: ['content_type'], aws_custom: ['x'] },
    });
    expect(merged.statefulTypes).toEqual(
      expect.arrayContaining(['aws_db_instance', 'aws_custom_db'])
    );
    expect(merged.noiseAttributesByType.aws_s3_object).toEqual(['version_id', 'content_type']);
    expect(merged.noiseAttributesByType.aws_custom).toEqual(['x']);
  });

  it('applies added rules', () => {
    const custom = compileRules(mergeRules(base, { statefulTypes: ['aws_custom_db'] }));
    const result = summarizePlan(
      { resource_changes: [resource('aws_custom_db.a', ['delete'])] },
      custom
    );
    expect(result.findings[0].reasons[0]).toContain('stateful');
  });

  it.each([
    [{ statefulTypes: 'aws_db_instance' }, 'must be a list of strings'],
    [{ noiseAttributesByType: [] }, 'must be an object'],
    [{ maxListed: 0 }, 'positive integer'],
    [[], 'must contain a JSON object'],
  ])('rejects invalid rules %j', (extra, message) => {
    expect(() => mergeRules(base, extra)).toThrow(message);
  });
});

describe('renderMarkdown', () => {
  it('leads with the risk and lists high-risk findings in a table', () => {
    const markdown = renderMarkdown(
      summarize([
        resource('aws_db_instance.main', ['delete']),
        resource('aws_s3_bucket.logs', ['update'], {
          before: { tags: {} },
          after: { tags: { a: 'b' } },
        }),
      ])
    );
    expect(markdown.startsWith('## 🔴 Terraform plan risk: HIGH · dev')).toBe(true);
    expect(markdown).toContain('1 destroy · 1 tags only');
    expect(markdown).toContain(
      '| 🔴 high | Destroy | `aws_db_instance.main` | stateful: its data is lost |'
    );
    expect(markdown).not.toContain('aws_s3_bucket.logs');
  });

  it('says so when nothing changed', () => {
    expect(renderMarkdown(summarize([]))).toContain('No changes.');
  });

  it('caps long lists', () => {
    const many = Array.from({ length: 5 }, (_, index) =>
      resource(`aws_instance.n${index}`, ['create'], { before: null, after: {} })
    );
    const markdown = renderMarkdown(summarize(many), { maxListed: 2 });
    expect(markdown).toContain('…and 3 more');
    expect(markdown).not.toContain('aws_instance.n4');
  });

  it('escapes pipes and backticks in addresses and reasons', () => {
    const markdown = renderMarkdown(summarize([resource('aws_instance.a["x|y`z"]', ['delete'])]));
    expect(markdown).toContain('| Destroy | `aws_instance.a["x\\|y\'z"]` |');
  });

  it('keeps every findings table row at four cells when an address holds a pipe', () => {
    const markdown = renderMarkdown(summarize([resource('aws_instance.a["x|y"]', ['delete'])]));
    const row = markdown.split('\n').find(line => line.includes('aws_instance.a'));
    // Unescaped pipes: the leading one, three between cells, and the trailing one.
    expect(row.split(/(?<!\\)\|/)).toHaveLength(6);
  });

  it('reports a failure as unknown', () => {
    const markdown = renderMarkdown({
      risk: 'unknown',
      error: 'boom',
      title: '',
      counts: {},
    });
    expect(markdown).toContain('Terraform plan risk: UNKNOWN');
    expect(markdown).toContain('boom');
  });
});

describe('main', () => {
  let directory;
  let logSpy;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'summarize-tf-plan-'));
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  });

  const environment = (inputs, extra = {}) => ({
    'INPUT_PLAN-JSON': join(directory, 'plan.json'),
    'INPUT_OUTPUT-DIRECTORY': join(directory, 'out'),
    GITHUB_OUTPUT: join(directory, 'github_output'),
    GITHUB_STEP_SUMMARY: join(directory, 'github_summary'),
    ...inputs,
    ...extra,
  });

  const writePlan = resourceChanges =>
    writeFileSync(
      join(directory, 'plan.json'),
      JSON.stringify({ ...PLAN_ENVELOPE, resource_changes: resourceChanges })
    );

  it('writes the risk file, the markdown, and the outputs', () => {
    writePlan([resource('aws_db_instance.a', ['delete'])]);
    const env = environment({ INPUT_TITLE: 'prod' });

    const result = main(env);

    expect(result.risk).toBe('high');
    const riskFile = JSON.parse(readFileSync(join(directory, 'out', 'tfplan-risk.json'), 'utf8'));
    expect(riskFile).toMatchObject({ schema: 1, title: 'prod', risk: 'high' });
    expect(readFileSync(join(directory, 'out', 'tfplan-risk.md'), 'utf8')).toContain('HIGH');
    const outputs = readFileSync(env.GITHUB_OUTPUT, 'utf8');
    expect(outputs).toContain('risk=high');
    expect(outputs).toContain('destroy-count=1');
    expect(outputs).toContain('replace-count=0');
    expect(outputs).toContain(`markdown-path=${join(directory, 'out', 'tfplan-risk.md')}`);
  });

  it('appends to the job summary by default and skips it when set to false', () => {
    writePlan([]);
    main(environment({ 'INPUT_WRITE-STEP-SUMMARY': 'false' }));
    expect(() => readFileSync(join(directory, 'github_summary'), 'utf8')).toThrow();

    main(environment({}));
    expect(readFileSync(join(directory, 'github_summary'), 'utf8')).toContain(
      'Terraform plan risk'
    );
  });

  it('rates a type that is both low risk and stateful as high', () => {
    writePlan([resource('aws_custom_db.a', ['delete'])]);
    const rulesFile = join(directory, 'rules.json');
    writeFileSync(
      rulesFile,
      JSON.stringify({ lowRiskTypes: ['aws_custom_db'], statefulTypes: ['aws_custom_db'] })
    );
    expect(main(environment({ 'INPUT_RULES-FILE': rulesFile })).risk).toBe('high');
  });

  it('reports unknown for an errored plan instead of none', () => {
    writeFileSync(
      join(directory, 'plan.json'),
      JSON.stringify({ ...PLAN_ENVELOPE, errored: true, resource_changes: [] })
    );
    expect(main(environment({})).risk).toBe('unknown');
  });

  it('gives each call its own report directory by default', () => {
    const env = environment({ 'INPUT_OUTPUT-DIRECTORY': '' }, { RUNNER_TEMP: directory });
    writePlan([resource('aws_db_instance.a', ['delete'])]);
    expect(main(env).risk).toBe('high');
    writePlan([]);
    expect(main(env).risk).toBe('none');
    const paths = readFileSync(env.GITHUB_OUTPUT, 'utf8').match(/^risk-json-path=.*$/gm);
    expect(paths).toHaveLength(2);
    expect(new Set(paths).size).toBe(2);
  });

  it('applies a rules file', () => {
    writePlan([resource('aws_custom_db.a', ['delete'])]);
    const rulesFile = join(directory, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ lowRiskTypes: ['aws_custom_db'] }));
    expect(main(environment({ 'INPUT_RULES-FILE': rulesFile })).risk).toBe('low');
  });

  it('reports unknown and warns when the plan is not valid JSON', () => {
    writeFileSync(join(directory, 'plan.json'), 'not json');
    const env = environment({});

    const result = main(env);

    expect(result.risk).toBe('unknown');
    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain('risk=unknown');
    expect(logSpy.mock.calls.flat().join('\n')).toContain('::warning');
  });

  it('keeps content of a malformed plan out of the logs, outputs, and reports', () => {
    writeFileSync(join(directory, 'plan.json'), `{"password": "${SECRET}" oops}`);
    const env = environment({});

    const result = main(env);

    expect(result.error).toBe(`${join(directory, 'plan.json')} is not valid JSON`);
    const written = [
      logSpy.mock.calls.flat().join('\n'),
      readFileSync(env.GITHUB_OUTPUT, 'utf8'),
      readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'),
      readFileSync(join(directory, 'out', 'tfplan-risk.json'), 'utf8'),
      readFileSync(join(directory, 'out', 'tfplan-risk.md'), 'utf8'),
    ].join('\n');
    expect(written).not.toContain(SECRET);
  });

  it('names a malformed rules file without quoting it', () => {
    writePlan([]);
    const rulesFile = join(directory, 'rules.json');
    writeFileSync(rulesFile, `{"statefulTypes": "${SECRET}" oops}`);

    const result = main(environment({ 'INPUT_RULES-FILE': rulesFile }));

    expect(result.risk).toBe('unknown');
    expect(result.error).toBe(`${rulesFile} is not valid JSON`);
  });

  it('still sets risk=unknown when the reports cannot be written', () => {
    writePlan([]);
    const notADirectory = join(directory, 'file');
    writeFileSync(notADirectory, 'x');
    const env = environment({ 'INPUT_OUTPUT-DIRECTORY': notADirectory });

    expect(() => main(env)).toThrow();

    expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('risk=unknown\n');
  });

  it('replaces the fallback risk output with the real one once the reports are written', () => {
    writePlan([resource('aws_db_instance.a', ['delete'])]);
    const env = environment({});

    main(env);

    const lines = readFileSync(env.GITHUB_OUTPUT, 'utf8').split('\n');
    expect(lines.filter(line => line.startsWith('risk='))).toEqual(['risk=unknown', 'risk=high']);
  });

  it('reports unknown when the plan file is missing', () => {
    expect(main(environment({})).risk).toBe('unknown');
  });

  it('reports unknown when plan-json is empty', () => {
    expect(main(environment({ 'INPUT_PLAN-JSON': '' })).risk).toBe('unknown');
  });
});

describe('low-tier detail and labels', () => {
  const lambdaUpdate = (before, after) =>
    resource('aws_lambda_function.a', ['update'], { before, after });

  it.each(['source_code_hash', 'image_uri', 's3_object_version', 'filename', 's3_key'])(
    'labels a change to %s as deploys-code',
    attribute => {
      const { findings } = summarize([lambdaUpdate({ [attribute]: 'a' }, { [attribute]: 'b' })]);
      expect(findings[0].labels).toEqual(['deploys-code']);
      expect(findings[0].tier).toBe('low');
    }
  );

  it('adds no label to a change that does not deploy code', () => {
    const { findings } = summarize([lambdaUpdate({ timeout: 1 }, { timeout: 2 })]);
    expect(findings[0].labels).toEqual([]);
  });

  it('names the changed attributes and labels of low findings in the collapsed list', () => {
    const many = Array.from({ length: 10 }, (_, index) =>
      resource(`aws_lambda_function.f${index}`, ['update'], {
        before: { source_code_hash: 'a' },
        after: { source_code_hash: 'b' },
      })
    );
    const markdown = renderMarkdown(summarize(many));
    expect(markdown).toContain(
      '- `aws_lambda_function.f0`: Update in place · `source_code_hash` · deploys code'
    );
    expect(markdown).toContain('<summary>10 lower-risk changes</summary>');
  });

  it('shows every tier in one table when there are few findings', () => {
    const markdown = renderMarkdown(summarize([lambdaUpdate({ a: 1 }, { a: 2 })]));
    expect(markdown).toContain('| Risk | Action | Resource | Change |');
    expect(markdown).toContain('| 🟢 low | Update in place | `aws_lambda_function.a` | `a` |');
    expect(markdown).not.toContain('lower-risk change');
  });

  it('accepts extra code deploy attributes from a rules file', () => {
    const custom = compileRules(mergeRules(loadRules(), { codeDeployAttributes: ['layers'] }));
    const result = summarizePlan(
      {
        ...PLAN_ENVELOPE,
        resource_changes: [lambdaUpdate({ layers: ['a'] }, { layers: ['b'] })],
      },
      custom
    );
    expect(result.findings[0].labels).toEqual(['deploys-code']);
  });
});

describe('moves and imports', () => {
  it('counts moved and imported resources, including no-ops, and keeps the risk at none', () => {
    const result = summarizePlan(prodPlan, rules);
    expect(result.moves).toEqual([
      {
        address: 'aws_iam_role.worker',
        type: 'aws_iam_role',
        previousAddress: 'module.legacy.aws_iam_role.worker',
      },
      {
        address: 'aws_iam_role_policy.worker',
        type: 'aws_iam_role_policy',
        previousAddress: 'module.legacy.aws_iam_role_policy.worker',
      },
    ]);
    expect(result.imports).toEqual([{ address: 'aws_sqs_queue.jobs', type: 'aws_sqs_queue' }]);
    expect(result.counts).toMatchObject({ moved: 2, imported: 1 });
    expect(JSON.stringify(result)).not.toContain('fake-import-id');
  });

  it('ignores data sources and a previous address equal to the address', () => {
    const result = summarize([
      { ...resource('data.aws_x.a', ['read']), mode: 'data', previous_address: 'data.aws_x.b' },
      { ...resource('aws_s3_bucket.a', ['no-op']), previous_address: 'aws_s3_bucket.a' },
    ]);
    expect(result.moves).toEqual([]);
  });

  it('keeps the risk of a moved resource that also changes', () => {
    const result = summarize([
      {
        ...resource('aws_iam_role.a', ['update'], {
          before: { assume_role_policy: 'a' },
          after: { assume_role_policy: 'b' },
        }),
        previous_address: 'aws_iam_role.old',
      },
    ]);
    expect(result.risk).toBe('medium');
    expect(result.counts).toMatchObject({ moved: 1, update: 1 });
  });

  it('renders collapsed blocks and the verdict line', () => {
    const markdown = renderMarkdown(summarizePlan(prodPlan, rules));
    expect(markdown).toContain('<summary>2 resources moved</summary>');
    expect(markdown).toContain('- `aws_iam_role.worker` (was `module.legacy.aws_iam_role.worker`)');
    expect(markdown).toContain('<summary>1 resource imported</summary>');
    expect(markdown).toContain('2 moved · 1 imported');
  });
});

describe('drift', () => {
  const drifted = summarizePlan(prodPlan, rules);

  it('splits drift by relevant_attributes and ignores provider schema additions', () => {
    expect(drifted.drift.map(({ address, affectsPlan }) => [address, affectsPlan])).toEqual([
      ['aws_lambda_function.worker', false],
      ['aws_cloudwatch_log_subscription_filter.worker', true],
      ['aws_iam_role_policy_attachment.worker_logs', false],
    ]);
    expect(drifted.counts).toMatchObject({
      driftDeleted: 1,
      driftRelevant: 0,
      driftBackground: 1,
      driftNoise: 1,
      driftReverted: 1,
    });
  });

  it('reports resource drift that only changes noise attributes as ignored', () => {
    const log = drifted.drift.find(({ address }) => address.includes('log_group'));
    expect(log).toBeUndefined();
  });

  it('treats all drift as affecting the plan when relevant_attributes is absent', () => {
    const { relevant_attributes: _omitted, ...older } = prodPlan;
    const result = summarizePlan(older, rules);
    expect(result.drift.every(({ affectsPlan }) => affectsPlan)).toBe(true);
    expect(result.counts.driftBackground).toBe(0);
  });

  it('matches a relevant attribute only against the drifted attribute', () => {
    const plan = {
      ...PLAN_ENVELOPE,
      resource_changes: [],
      relevant_attributes: [{ resource: 'aws_instance.a', attribute: ['ami'] }],
      resource_drift: [
        resource('aws_instance.a', ['update'], {
          before: { instance_type: 'a' },
          after: { instance_type: 'b' },
        }),
        resource('aws_instance.b', ['update'], { before: { ami: 'a' }, after: { ami: 'b' } }),
      ],
    };
    expect(summarizePlan(plan, rules).drift.map(({ affectsPlan }) => affectsPlan)).toEqual([
      false,
      false,
    ]);
    plan.relevant_attributes.push({ resource: 'aws_instance.a', attribute: ['instance_type', 0] });
    expect(summarizePlan(plan, rules).drift[0].affectsPlan).toBe(true);
  });

  it('compares nested relevant attributes by path overlap', () => {
    const drifting = path =>
      resource('aws_lambda_function.a', ['update'], {
        before: { environment: [{ variables: { [path]: 'a' } }] },
        after: { environment: [{ variables: { [path]: 'b' } }] },
      });
    const affects = (attribute, drift) =>
      summarizePlan(
        {
          ...PLAN_ENVELOPE,
          resource_changes: [],
          relevant_attributes: [{ resource: 'aws_lambda_function.a', attribute }],
          resource_drift: [drift],
        },
        rules
      ).drift[0].affectsPlan;
    const used = ['environment', 0, 'variables', 'USED'];
    expect(affects(used, drifting('OTHER'))).toBe(false);
    expect(affects(used, drifting('USED'))).toBe(true);
    expect(affects(['environment', 0], drifting('OTHER'))).toBe(true);
    expect(affects([], drifting('OTHER'))).toBe(true);
    const parentDrift = resource('aws_lambda_function.a', ['update'], {
      before: { environment: [{ variables: { USED: 'a' } }] },
      after: { environment: [] },
    });
    expect(affects(used, parentDrift)).toBe(true);
  });

  const deletedOutside = (address, resourceChanges = []) =>
    summarize(resourceChanges, {
      resource_drift: [resource(address, ['delete'], { before: { name: 'a' } })],
    });
  const recreate = address => resource(address, ['create'], { before: null, after: { name: 'a' } });

  it('shows a deletion the plan recreates on its own and raises the risk for access control', () => {
    const address = 'aws_iam_role_policy_attachment.a';
    const result = deletedOutside(address, [recreate(address)]);
    expect(result.drift[0]).toMatchObject({ tier: 'medium', recreatedByPlan: true });
    expect(result.risk).toBe('medium');
    const markdown = renderMarkdown(result);
    expect(markdown).toContain('### ⚠️ 1 deleted outside Terraform');
    expect(markdown).toContain('the plan recreates them');
    expect(markdown).toContain('1 create · 1 deleted outside Terraform');
  });

  it('keeps a recreated deletion of an ordinary resource at low risk', () => {
    expect(deletedOutside('aws_instance.a', [recreate('aws_instance.a')]).risk).toBe('low');
  });

  it('does not raise the risk for a deletion the plan does not recreate', () => {
    const attachment = drifted.drift.find(({ action }) => action === 'delete');
    expect(attachment).toMatchObject({ tier: 'none', recreatedByPlan: false });
    expect(drifted.counts).toMatchObject({ driftDeleted: 1, driftDeletedNotRecreated: 1 });
    const markdown = renderMarkdown(drifted);
    expect(markdown).not.toContain('### ⚠️');
    expect(markdown).toContain(
      '<summary>1 resource deleted outside Terraform that the plan does not recreate</summary>'
    );
    expect(markdown).toContain('`aws_iam_role_policy_attachment.worker_logs`');
    expect(markdown).toContain('1 deleted outside Terraform, not recreated');
  });

  it('treats every deletion as recreated when the plan has no resource_changes', () => {
    const result = summarizePlan(
      {
        ...PLAN_ENVELOPE,
        resource_drift: [resource('aws_db_instance.a', ['delete'], { before: { name: 'a' } })],
      },
      rules
    );
    expect(result.drift[0]).toMatchObject({ recreatedByPlan: true, tier: 'medium' });
  });

  it('ignores attachment_count and log resource policy schema additions in drift', () => {
    const result = summarize([], {
      resource_drift: [
        resource('aws_iam_policy.a', ['update'], {
          before: { attachment_count: 1 },
          after: { attachment_count: 0 },
        }),
        resource('aws_cloudwatch_log_resource_policy.a', ['update'], {
          before: { policy_scope: null, resource_arn: null, revision_id: null },
          after: { policy_scope: 'ACCOUNT', resource_arn: 'x', revision_id: 'y' },
        }),
        resource('aws_lambda_permission.a', ['update'], {
          before: { revision_id: null },
          after: { revision_id: 'y' },
        }),
      ],
    });
    expect(result.counts.driftNoise).toBe(2);
    expect(result.drift.map(({ address }) => address)).toEqual(['aws_lambda_permission.a']);
  });

  it('accepts extra per-type drift noise attributes from a rules file', () => {
    const custom = compileRules(
      mergeRules(loadRules(), {
        driftNoiseAttributesByType: { aws_lambda_permission: ['revision_id'] },
      })
    );
    const result = summarizePlan(
      {
        ...PLAN_ENVELOPE,
        resource_changes: [],
        resource_drift: [
          resource('aws_lambda_permission.a', ['update'], {
            before: { revision_id: null },
            after: { revision_id: 'y' },
          }),
        ],
      },
      custom
    );
    expect(result.counts.driftNoise).toBe(1);
  });

  it('leaves background drift out of the markdown and keeps it in the JSON', () => {
    const markdown = renderMarkdown(drifted);
    expect(drifted.counts).toMatchObject({ driftBackground: 1, driftNoise: 1 });
    expect(drifted.drift.some(({ address }) => address === 'aws_lambda_function.worker')).toBe(
      true
    );
    expect(markdown).not.toContain('background drift');
    expect(markdown).not.toContain('does not use');
    expect(markdown).not.toContain('`aws_lambda_function.worker`: update (description)');
    expect(markdown).not.toContain('region');
  });

  it('ignores drift on files local to the machine running the plan', () => {
    const result = summarize(
      [resource('local_file.archive', ['create'], { before: null, after: { a: 1 } })],
      {
        resource_drift: [
          resource('local_file.archive', ['delete'], { before: { a: 1 } }),
          resource('local_sensitive_file.key', ['delete'], { before: { a: 1 } }),
        ],
      }
    );
    expect(result.drift).toEqual([]);
    expect(result.counts).toMatchObject({ driftDeleted: 0, driftNoise: 2 });
    expect(renderMarkdown(result)).not.toContain('deleted outside Terraform');
  });

  it('lists drift this plan uses, open, when the plan does not revert it', () => {
    const result = summarize([], {
      relevant_attributes: [{ resource: 'aws_instance.a', attribute: ['ami'] }],
      resource_drift: [
        resource('aws_instance.a', ['update'], { before: { ami: 'a' }, after: { ami: 'b' } }),
      ],
    });
    const markdown = renderMarkdown(result);
    expect(result.counts.driftRelevant).toBe(1);
    expect(markdown).toContain('1 drifted resource used by this plan');
    expect(markdown).toContain(
      '<details open>\n<summary>1 resource changed outside Terraform that this plan uses</summary>'
    );
  });

  it('accepts extra drift noise attributes from a rules file', () => {
    const custom = compileRules(
      mergeRules(loadRules(), { driftNoiseAttributes: ['filter_pattern'] })
    );
    const result = summarizePlan(prodPlan, custom);
    expect(result.counts).toMatchObject({ driftRelevant: 0, driftReverted: 0, driftNoise: 2 });
  });
});

describe('resource column', () => {
  const row = address =>
    renderMarkdown(summarize([resource(address, ['delete'])]))
      .split('\n')
      .find(line => line.startsWith('| 🔴'));

  it('puts the resource first and then each module, innermost first', () => {
    expect(
      row(
        'module.common.module.lambda.module.trigger.aws_cloudwatch_log_subscription_filter.instance'
      )
    ).toContain(
      '| `aws_cloudwatch_log_subscription_filter.instance`<br>`module.trigger`<br>`module.lambda`<br>`module.common` |'
    );
  });

  it('keeps index keys whole, even when they hold dots', () => {
    expect(row('module.a["x.y"].module.b[0].aws_s3_bucket.c["k.v"]')).toContain(
      '| `aws_s3_bucket.c["k.v"]`<br>`module.b[0]`<br>`module.a["x.y"]` |'
    );
    expect(row('module.a["q\\".r"].aws_s3_bucket.c')).toContain(
      '| `aws_s3_bucket.c`<br>`module.a["q\\".r"]` |'
    );
  });

  it('keeps data sources together and leaves a root resource on one line', () => {
    expect(row('module.a.data.aws_iam_policy_document.d')).toContain(
      '| `data.aws_iam_policy_document.d`<br>`module.a` |'
    );
    expect(row('aws_instance.a')).toContain('| `aws_instance.a` |');
  });
});

describe('change column', () => {
  const cell = (resourceChange, extra) =>
    renderMarkdown(summarize([resourceChange], extra))
      .split('\n')
      .find(line => line.startsWith('| 🔴') || line.startsWith('| 🟠') || line.startsWith('| 🟢'));

  it('names each attribute once, under the rule that flagged it', () => {
    const row = cell(
      resource('aws_cloudwatch_event_permission.a', ['update'], {
        before: { principal: '111111111111', statement_id: 'a' },
        after: { principal: '222222222222', statement_id: 'b' },
      })
    );
    expect(row).toContain(
      '| 🟠 medium | Update in place | `aws_cloudwatch_event_permission.a` | security: `principal`<br>`statement_id`<br>⚠️ other AWS account |'
    );
    expect(row).not.toContain('Changes');
  });

  it('shows a destination change and its account switch', () => {
    const row = cell(
      resource('aws_cloudwatch_event_target.a', ['update'], {
        before: { arn: 'arn:aws:events:us-west-1:111111111111:event-bus/default' },
        after: { arn: 'arn:aws:events:us-west-1:222222222222:event-bus/default' },
      })
    );
    expect(row).toContain('| destination: `arn`<br>⚠️ other AWS account |');
    expect(row).not.toMatch(/\d{12}/);
  });

  it('says what forced a replace and why a resource is destroyed', () => {
    expect(
      cell(
        resource('aws_instance.a', ['delete', 'create'], {
          before: { ami: 'a' },
          after: { ami: 'b' },
          replace_paths: [['ami']],
          action_reason: 'replace_because_cannot_update',
        })
      )
    ).toContain('| Replace | `aws_instance.a` | cannot update in place<br>forced by: `ami` |');
    expect(
      cell(
        resource('aws_instance.b', ['delete'], {
          action_reason: 'delete_because_no_resource_config',
        })
      )
    ).toContain('| Destroy | `aws_instance.b` | removed from the configuration |');
  });

  it('names a new resource with an empty change', () => {
    expect(cell(resource('aws_instance.a', ['create'], { before: null, after: {} }))).toContain(
      '| 🟢 low | New | `aws_instance.a` |  |'
    );
  });

  it('keeps the reason sentences and notes in the JSON', () => {
    const [finding] = summarize([
      resource('aws_sns_topic.a', ['update'], { before: { policy: 'a' }, after: { policy: 'b' } }),
    ]).findings;
    expect(finding.reasons).toEqual(['Changes a security-relevant attribute: policy']);
    expect(finding.notes).toEqual([{ tag: 'security', attributes: ['policy'] }]);
  });
});

describe('drift the plan reverts', () => {
  // The dev salesforce-order-automation case: AWS drops filter_pattern, and the plan sets it again.
  const filter = (address, before, after) =>
    resource(address, ['update'], {
      before: { name: 'n', filter_pattern: before },
      after: { name: 'n', filter_pattern: after },
    });
  const addresses = [
    'aws_cloudwatch_log_subscription_filter.a',
    'aws_cloudwatch_log_subscription_filter.b',
  ];
  const perpetual = summarize(
    addresses.map(address => filter(address, null, ' ')),
    {
      relevant_attributes: [],
      resource_drift: addresses.map(address => filter(address, ' ', null)),
    }
  );

  it('marks drift the plan changes back and leaves it out of the drift counts', () => {
    expect(perpetual.drift.map(({ revertedByPlan }) => revertedByPlan)).toEqual([true, true]);
    expect(perpetual.counts).toMatchObject({
      update: 2,
      driftRelevant: 0,
      driftBackground: 0,
      driftReverted: 2,
    });
  });

  it('reports each resource once, on its finding', () => {
    const markdown = renderMarkdown(perpetual);
    expect(markdown).toContain('\n2 updates\n');
    expect(markdown).not.toContain('outside Terraform that this plan');
    expect(markdown).not.toContain('background drift');
    expect(markdown).not.toContain('reverts-drift');
    expect(markdown.match(/\| `filter_pattern`<br>reverts drift \|/g)).toHaveLength(2);
  });

  it('keeps drift listed when the plan changes back only some of its attributes', () => {
    const result = summarize(
      [resource('aws_instance.a', ['update'], { before: { ami: 'b' }, after: { ami: 'a' } })],
      {
        relevant_attributes: [],
        resource_drift: [
          resource('aws_instance.a', ['update'], {
            before: { ami: 'a', instance_type: 'a' },
            after: { ami: 'b', instance_type: 'b' },
          }),
        ],
      }
    );
    expect(result.findings[0].labels).toEqual(['reverts-drift']);
    expect(result.drift[0].revertedByPlan).toBe(false);
    expect(result.counts.driftBackground).toBe(1);
    const listed = summarize(
      [resource('aws_instance.a', ['update'], { before: { ami: 'b' }, after: { ami: 'a' } })],
      {
        relevant_attributes: [{ resource: 'aws_instance.a', attribute: ['instance_type'] }],
        resource_drift: result.drift.map(() =>
          resource('aws_instance.a', ['update'], {
            before: { ami: 'a', instance_type: 'a' },
            after: { ami: 'b', instance_type: 'b' },
          })
        ),
      }
    );
    expect(renderMarkdown(listed)).toContain('`aws_instance.a`: update (ami, instance_type)');
  });

  it('never folds a deletion outside Terraform into a finding', () => {
    const result = summarize(
      [resource('aws_sqs_queue.a', ['create'], { before: null, after: { name: 'q' } })],
      { resource_drift: [resource('aws_sqs_queue.a', ['delete'], { before: { name: 'q' } })] }
    );
    expect(result.drift[0].revertedByPlan).toBe(false);
    expect(renderMarkdown(result)).toContain('### ⚠️ 1 deleted outside Terraform');
  });
});

describe('rule gaps and destinations', () => {
  const stage = summarizePlan(stagePlan, rules);

  it.each([
    'aws_cloudwatch_event_permission',
    'aws_cloudwatch_event_bus_policy',
    'aws_cloudwatch_log_resource_policy',
    'aws_ecr_repository_policy',
    'aws_lambda_layer_version_permission',
    'aws_api_gateway_rest_api_policy',
  ])('treats %s as access control', type => {
    const result = summarize([
      resource(`${type}.a`, ['update'], { before: { x: 1 }, after: { x: 2 } }),
    ]);
    expect(result.findings[0].tier).toBe('medium');
  });

  it('does not treat scaling policies as access control', () => {
    const result = summarize([
      resource('aws_autoscaling_policy.a', ['update'], { before: { x: 1 }, after: { x: 2 } }),
    ]);
    expect(result.findings[0].tier).toBe('low');
  });

  it.each(['principal', 'principals', 'source_account', 'source_arn', 'condition'])(
    'treats a change to %s as security-relevant',
    attribute => {
      const result = summarize([
        resource('aws_sns_topic.a', ['update'], {
          before: { [attribute]: 'a' },
          after: { [attribute]: 'b' },
        }),
      ]);
      expect(result.findings[0]).toMatchObject({ tier: 'medium' });
      expect(result.findings[0].reasons[0]).toContain(attribute);
    }
  );

  it.each([
    ['aws_cloudwatch_event_target', 'arn'],
    ['aws_sns_topic_subscription', 'endpoint'],
    ['aws_lambda_event_source_mapping', 'function_name'],
    ['aws_kinesis_firehose_delivery_stream', 'extended_s3_configuration.bucket_arn'],
  ])('raises an update to %s.%s to medium', (type, attribute) => {
    const [head, ...rest] = attribute.split('.');
    const nest = value =>
      rest.length > 0 ? { [head]: [{ [rest.join('.')]: value }] } : { [head]: value };
    const result = summarize([
      resource(`${type}.a`, ['update'], { before: nest('a'), after: nest('b') }),
    ]);
    expect(result.findings[0].tier).toBe('medium');
    expect(result.findings[0].reasons).toContain('Changes where data is sent');
  });

  it.each(['splunk', 'http_endpoint', 'opensearch'])(
    'raises a change to only the nested %s S3 bucket to medium',
    destination => {
      const nest = value => ({ [`${destination}_configuration`]: [{ s3_configuration: [value] }] });
      const update = (before, after) =>
        summarize([
          resource('aws_kinesis_firehose_delivery_stream.a', ['update'], {
            before: nest(before),
            after: nest(after),
          }),
        ]).findings[0].tier;
      expect(update({ bucket_arn: 'a' }, { bucket_arn: 'b' })).toBe('medium');
      expect(update({ buffering_size: 1 }, { buffering_size: 2 })).toBe('low');
    }
  );

  it.each([
    ['elasticsearch_configuration', 'domain_arn'],
    ['redshift_configuration', 'cluster_jdbcurl'],
    ['extended_s3_configuration', 's3_backup_configuration.bucket_arn'],
    ['redshift_configuration', 's3_backup_configuration.bucket_arn'],
  ])('raises a change to only %s.%s to medium', (block, attribute) => {
    const nest = value => {
      const [head, ...rest] = attribute.split('.');
      const inner = rest.length > 0 ? { [head]: [{ [rest[0]]: value }] } : { [head]: value };
      return { [block]: [inner] };
    };
    const tier = (before, after) =>
      summarize([
        resource('aws_kinesis_firehose_delivery_stream.a', ['update'], {
          before: before,
          after: after,
        }),
      ]).findings[0].tier;
    expect(tier(nest('a'), nest('b'))).toBe('medium');
    expect(tier({ [block]: [{ buffering_size: 1 }] }, { [block]: [{ buffering_size: 2 }] })).toBe(
      'low'
    );
  });

  it('keeps an update to another attribute of a destination type low', () => {
    const result = summarize([
      resource('aws_cloudwatch_event_target.a', ['update'], {
        before: { input: 'a' },
        after: { input: 'b' },
      }),
    ]);
    expect(result.findings[0].tier).toBe('low');
  });

  it('rates the cross-account stage plan medium for both resources', () => {
    expect(stage.findings.map(({ tier }) => tier)).toEqual(['medium', 'medium']);
    expect(stage.findings[1].reasons).toContain('Changes where data is sent');
    expect(stage.findings[0].reasons[0]).toContain('principal');
  });

  it('adds destination rules from a rules file without removing defaults', () => {
    const merged = mergeRules(loadRules(), {
      destinationAttributesByType: { aws_cloudwatch_event_target: ['role_arn'], custom_x: ['to'] },
    });
    expect(merged.destinationAttributesByType.aws_cloudwatch_event_target).toEqual([
      'arn',
      'role_arn',
    ]);
    expect(merged.destinationAttributesByType.custom_x).toEqual(['to']);
    expect(() => mergeRules(loadRules(), { destinationAttributesByType: [] })).toThrow(
      'destinationAttributesByType'
    );
  });
});

describe('reverts-drift label', () => {
  it('labels an update of an attribute that also drifted', () => {
    const result = summarizePlan(prodPlan, rules);
    const filter = result.findings.find(({ address }) => address.includes('subscription_filter'));
    expect(filter.labels).toEqual(['reverts-drift']);
  });

  it('does not label an update of a different attribute of a drifted resource', () => {
    const result = summarize(
      [resource('aws_instance.a', ['update'], { before: { ami: 'a' }, after: { ami: 'b' } })],
      {
        resource_drift: [
          resource('aws_instance.a', ['update'], {
            before: { instance_type: 'a' },
            after: { instance_type: 'b' },
          }),
        ],
      }
    );
    expect(result.findings[0].labels).toEqual([]);
  });

  it('keeps deploys-code first and shows labels in the table', () => {
    const result = summarize(
      [
        resource('aws_lambda_function.a', ['update'], {
          before: { source_code_hash: 'a' },
          after: { source_code_hash: 'b' },
        }),
      ],
      {
        resource_drift: [
          resource('aws_lambda_function.a', ['update'], {
            before: { source_code_hash: 'z' },
            after: { source_code_hash: 'a' },
          }),
        ],
      }
    );
    expect(result.findings[0].labels).toEqual(['deploys-code', 'reverts-drift']);
    expect(renderMarkdown(result)).toContain(
      '| `source_code_hash`<br>deploys code · reverts drift |'
    );
  });
});

describe('account change classification', () => {
  const custom = compileRules(mergeRules(loadRules(), { classifyValues: true }));

  it('is on by default, and a rules file cannot turn it off', () => {
    expect(loadRules().classifyValues).toBe(true);
    expect(mergeRules(loadRules(), { classifyValues: false }).classifyValues).toBe(true);
    expect(summarizePlan(stagePlan, rules).findings[0].labels).toEqual(['changes-aws-account']);
  });

  it('labels a changed account without emitting any account id', () => {
    const result = summarizePlan(stagePlan, custom);
    expect(result.findings.map(({ labels }) => labels)).toEqual([
      ['changes-aws-account'],
      ['changes-aws-account'],
    ]);
    const output = JSON.stringify(result) + renderMarkdown(result);
    expect(output).not.toMatch(/\d{12}/);
  });

  it('does not label a change within one account', () => {
    const result = summarizePlan(
      {
        ...PLAN_ENVELOPE,
        resource_changes: [
          resource('aws_cloudwatch_event_target.a', ['update'], {
            before: { arn: 'arn:aws:sqs:us-east-1:111111111111:a' },
            after: { arn: 'arn:aws:sqs:us-east-1:111111111111:b' },
          }),
        ],
      },
      custom
    );
    expect(result.findings[0].labels).toEqual([]);
  });

  it('cannot be turned off by a rules file', () => {
    expect(
      mergeRules({ ...loadRules(), classifyValues: true }, { classifyValues: false }).classifyValues
    ).toBe(true);
    expect(() => mergeRules(loadRules(), { classifyValues: 'yes' })).toThrow('classifyValues');
  });
});

describe('verdict and report safety', () => {
  it('summarizes updates, moves, deletions, and background drift in one line', () => {
    const markdown = renderMarkdown(summarizePlan(prodPlan, rules));
    expect(markdown).toContain(
      '2 updates · 2 moved · 1 imported · 1 tags only · 1 deleted outside Terraform, not recreated'
    );
  });

  it('never prints values from the fixtures', () => {
    const output =
      JSON.stringify(summarizePlan(prodPlan, rules)) +
      renderMarkdown(summarizePlan(prodPlan, rules));
    for (const value of [
      'fake-hash-new',
      'fake-invoke-arn',
      '111111111111',
      'example-worker-role',
    ]) {
      expect(output).not.toContain(value);
    }
  });
});
