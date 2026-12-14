const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  evaluate,
  isBlocking,
  main,
  normalizeFindings,
  readInputs,
  renderMarkdown,
  validateInputs,
} = require('./check-ecr-scan');

const baseEnvironment = {
  INPUT_REPOSITORY: 'idp-api',
  'INPUT_IMAGE-TAG': 'abc123',
};

const basicFinding = (name, severity, packageName = 'openssl') => ({
  name,
  severity,
  uri: `https://example.test/${name}`,
  attributes: [
    { key: 'package_name', value: packageName },
    { key: 'package_version', value: '1.0' },
  ],
});

const enhancedFinding = (id, severity, fixAvailable, extra = {}) => ({
  severity,
  fixAvailable,
  title: `${id} - zlib`,
  packageVulnerabilityDetails: {
    vulnerabilityId: id,
    sourceUrl: `https://example.test/${id}`,
    vulnerablePackages: [{ name: 'zlib', version: '1.2' }],
  },
  ...extra,
});

const page = (status, { findings, enhancedFindings, nextToken } = {}) =>
  JSON.stringify({
    imageScanStatus: { status, description: `${status} description` },
    imageScanFindings: { findings, enhancedFindings, findingSeverityCounts: {} },
    ...(nextToken && { nextToken }),
  });

const scanInputs = overrides => ({
  ...readInputs({ ...baseEnvironment }),
  ...overrides,
});

describe('readInputs and validateInputs', () => {
  it('defaults to report-only', () => {
    const inputs = readInputs(baseEnvironment);
    expect(inputs).toMatchObject({
      repository: 'idp-api',
      imageTag: 'abc123',
      failOnSeverity: 'NONE',
      fixableOnly: false,
      writeStepSummary: true,
      timeoutSeconds: 600,
    });
    expect(() => validateInputs(inputs)).not.toThrow();
  });

  it.each([
    [{ INPUT_REPOSITORY: '' }, /repository input is required/],
    [{ 'INPUT_IMAGE-TAG': '' }, /exactly one of image-tag and image-digest/],
    [{ 'INPUT_IMAGE-DIGEST': 'sha256:1' }, /exactly one of image-tag and image-digest/],
    [{ 'INPUT_FAIL-ON-SEVERITY': 'severe' }, /fail-on-severity must be/],
    [{ 'INPUT_TIMEOUT-SECONDS': '0' }, /timeout-seconds must be a positive number/],
    [{ 'INPUT_POLL-INTERVAL-SECONDS': 'x' }, /poll-interval-seconds must be a positive number/],
  ])('rejects %j', (overrides, message) => {
    expect(() => validateInputs(readInputs({ ...baseEnvironment, ...overrides }))).toThrow(message);
  });
});

describe('normalizeFindings', () => {
  it('reads Basic findings and sorts the worst first', () => {
    const findings = normalizeFindings({
      basic: [basicFinding('CVE-1', 'LOW'), basicFinding('CVE-2', 'CRITICAL')],
      enhanced: [],
    });
    expect(findings.map(({ id }) => id)).toEqual(['CVE-2', 'CVE-1']);
    expect(findings[0]).toMatchObject({ package: 'openssl@1.0', fixable: undefined });
  });

  it('reads Enhanced findings, skips suppressed ones, and maps fix availability', () => {
    const findings = normalizeFindings({
      basic: [],
      enhanced: [
        enhancedFinding('CVE-1', 'HIGH', 'YES'),
        enhancedFinding('CVE-2', 'HIGH', 'NO'),
        enhancedFinding('CVE-3', 'HIGH', 'YES', { status: 'SUPPRESSED' }),
      ],
    });
    expect(findings.map(({ id, fixable }) => [id, fixable])).toEqual([
      ['CVE-1', true],
      ['CVE-2', false],
    ]);
  });

  it('drops duplicates of the same finding and package', () => {
    const findings = normalizeFindings({
      basic: [basicFinding('CVE-1', 'HIGH'), basicFinding('CVE-1', 'HIGH')],
      enhanced: [],
    });
    expect(findings).toHaveLength(1);
  });
});

describe('isBlocking', () => {
  const options = { failOnSeverity: 'HIGH', fixableOnly: false };

  it('never blocks without a threshold', () => {
    expect(isBlocking({ severity: 'CRITICAL' }, { ...options, failOnSeverity: 'NONE' })).toBe(
      false
    );
  });

  it('blocks at and above the threshold only', () => {
    expect(isBlocking({ severity: 'HIGH' }, options)).toBe(true);
    expect(isBlocking({ severity: 'MEDIUM' }, options)).toBe(false);
  });

  it('skips findings with no fix when fixable-only, but keeps unknown fixability', () => {
    const fixable = { ...options, fixableOnly: true };
    expect(isBlocking({ severity: 'HIGH', fixable: false }, fixable)).toBe(false);
    expect(isBlocking({ severity: 'HIGH', fixable: true }, fixable)).toBe(true);
    expect(isBlocking({ severity: 'HIGH', fixable: undefined }, fixable)).toBe(true);
  });
});

describe('evaluate and renderMarkdown', () => {
  it('reports an unfinished scan as unreadable', () => {
    const result = evaluate(scanInputs(), {
      status: 'FAILED',
      description: 'boom',
      basic: [],
      enhanced: [],
    });
    expect(result).toMatchObject({ unreadable: true, status: 'FAILED' });
    expect(renderMarkdown(scanInputs(), result)).toContain('boom');
  });

  it('renders counts, high findings, and the verdict', () => {
    const inputs = scanInputs({ failOnSeverity: 'HIGH', title: 'dev' });
    const result = evaluate(inputs, {
      status: 'COMPLETE',
      basic: [basicFinding('CVE-1|x', 'HIGH'), basicFinding('CVE-2', 'LOW')],
      enhanced: [],
    });
    const markdown = renderMarkdown(inputs, result);
    expect(markdown).toContain('## Security Scan Results — dev');
    expect(markdown).toContain('| 🟠 HIGH | 1 |');
    expect(markdown).toContain(String.raw`CVE-1\|x`);
    expect(markdown).toContain('❌ 1 finding at or above HIGH.');
  });

  it('says a clean scan passed', () => {
    const inputs = scanInputs({ failOnSeverity: 'HIGH', fixableOnly: true });
    const result = evaluate(inputs, { status: 'ACTIVE', basic: [], enhanced: [] });
    expect(renderMarkdown(inputs, result)).toContain(
      '✅ No findings at or above HIGH (fixable only).'
    );
  });
});

describe('main', () => {
  let directory;
  let environment;
  const sleep = jest.fn(async () => {});

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'check-ecr-scan-'));
    environment = {
      ...baseEnvironment,
      GITHUB_OUTPUT: join(directory, 'output'),
      GITHUB_STEP_SUMMARY: join(directory, 'summary'),
    };
    writeFileSync(environment.GITHUB_OUTPUT, '');
    writeFileSync(environment.GITHUB_STEP_SUMMARY, '');
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const outputs = () =>
    Object.fromEntries(
      readFileSync(environment.GITHUB_OUTPUT, 'utf8')
        .trim()
        .split('\n')
        .map(line => line.split(/=(.*)/s).slice(0, 2))
    );

  it('is report-only by default, even with critical findings', async () => {
    const run = jest.fn(async () =>
      page('COMPLETE', { findings: [basicFinding('CVE-1', 'CRITICAL')] })
    );
    const result = await main(environment, { run, sleep });
    expect(result.failed).toBe(false);
    expect(outputs()).toMatchObject({
      'scan-status': 'COMPLETE',
      'scan-type': 'basic',
      'highest-severity': 'CRITICAL',
      'findings-count': '1',
      'blocking-count': '0',
    });
    expect(readFileSync(environment.GITHUB_STEP_SUMMARY, 'utf8')).toContain(
      'Security Scan Results'
    );
  });

  it('fails when a finding meets the threshold', async () => {
    const run = async () =>
      page('COMPLETE', { enhancedFindings: [enhancedFinding('CVE-1', 'HIGH', 'YES')] });
    const result = await main({ ...environment, 'INPUT_FAIL-ON-SEVERITY': 'high' }, { run, sleep });
    expect(result).toMatchObject({ failed: true, scanType: 'enhanced' });
    expect(outputs()['blocking-count']).toBe('1');
  });

  it('skips the job summary when asked', async () => {
    const run = async () => page('COMPLETE');
    await main({ ...environment, 'INPUT_WRITE-STEP-SUMMARY': 'false' }, { run, sleep });
    expect(readFileSync(environment.GITHUB_STEP_SUMMARY, 'utf8')).toBe('');
  });

  it('waits while the scan runs and while ECR has no scan record yet', async () => {
    const notFound = Object.assign(new Error('failed'), { stderr: 'ScanNotFoundException' });
    const responses = [notFound, page('IN_PROGRESS'), page('COMPLETE')];
    const run = jest.fn(async () => {
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    });
    const result = await main(environment, { run, sleep, now: () => 0 });
    expect(run).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(result.status).toBe('COMPLETE');
  });

  it('reads every page of findings', async () => {
    const responses = [
      page('COMPLETE', { findings: [basicFinding('CVE-1', 'LOW')], nextToken: 'next' }),
      page('COMPLETE', { findings: [basicFinding('CVE-2', 'LOW')] }),
    ];
    const run = jest.fn(async () => responses.shift());
    const result = await main(environment, { run, sleep });
    expect(result.findings).toHaveLength(2);
    expect(run.mock.calls[1][0]).toEqual(expect.arrayContaining(['--next-token', 'next']));
  });

  it('passes the image digest, registry, and region to the AWS CLI', async () => {
    const run = jest.fn(async () => page('COMPLETE'));
    await main(
      {
        INPUT_REPOSITORY: 'idp-api',
        'INPUT_IMAGE-DIGEST': 'sha256:1',
        'INPUT_REGISTRY-ID': '123456789012',
        INPUT_REGION: 'us-west-2',
      },
      { run, sleep }
    );
    expect(run.mock.calls[0][0]).toEqual(
      expect.arrayContaining([
        'imageDigest=sha256:1',
        '--registry-id',
        '123456789012',
        '--region',
        'us-west-2',
      ])
    );
  });

  it('times out as a warning when report-only and as a failure when gating', async () => {
    const run = async () => page('IN_PROGRESS');
    let clock = 0;
    const now = () => (clock += 1000);
    const reportOnly = await main(
      { ...environment, 'INPUT_TIMEOUT-SECONDS': '5' },
      { run, sleep, now }
    );
    expect(reportOnly).toMatchObject({ failed: false, status: 'TIMED_OUT' });

    clock = 0;
    const gating = await main(
      { ...environment, 'INPUT_TIMEOUT-SECONDS': '5', 'INPUT_FAIL-ON-SEVERITY': 'critical' },
      { run, sleep, now }
    );
    expect(gating.failed).toBe(true);
  });

  it('rethrows AWS errors other than a missing scan', async () => {
    const run = async () => {
      throw Object.assign(new Error('denied'), { stderr: 'AccessDeniedException' });
    };
    await expect(main(environment, { run, sleep })).rejects.toThrow('denied');
  });
});
