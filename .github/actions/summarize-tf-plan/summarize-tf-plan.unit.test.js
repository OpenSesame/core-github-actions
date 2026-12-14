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
      },
    ]);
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
    expect(markdown).toContain('| 🔴 high | `aws_db_instance.main` | delete |');
    expect(markdown).toContain('1 resource with tag changes only');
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
    expect(markdown).toContain('| `aws_instance.a["x\\|y\'z"]` | delete |');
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

  it('appends to the job summary only when asked', () => {
    writePlan([]);
    main(environment({}));
    expect(() => readFileSync(join(directory, 'github_summary'), 'utf8')).toThrow();

    main(environment({ 'INPUT_WRITE-STEP-SUMMARY': 'true' }));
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
    const env = environment({ 'INPUT_WRITE-STEP-SUMMARY': 'true' });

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
