// Waits for the ECR scan of a pushed image, reads its findings, and writes a severity summary.
//
// It handles Basic scanning (findings) and Enhanced/Inspector scanning (enhancedFindings) by
// reading both from `aws ecr describe-image-scan-findings` and normalizing them. By default it is
// report-only: it fails the step only when fail-on-severity names a threshold and the scan has
// findings at or above it (or, with a threshold set, the scan cannot be read).

const { execFile } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const SEVERITY_RANK = { CRITICAL: 5, HIGH: 4, MEDIUM: 3, LOW: 2, INFORMATIONAL: 1 };
const SEVERITIES = Object.keys(SEVERITY_RANK);
const SEVERITY_ICONS = {
  CRITICAL: '🔴',
  HIGH: '🟠',
  MEDIUM: '🟡',
  LOW: '🟢',
  INFORMATIONAL: '⚪',
  UNDEFINED: '❔',
};
const PENDING_STATUSES = new Set(['IN_PROGRESS', 'PENDING']);
// ACTIVE is the status of an image under Enhanced continuous scanning.
const READY_STATUSES = new Set(['COMPLETE', 'ACTIVE']);
const MAX_LISTED = 25;
const MAX_BUFFER = 256 * 1024 * 1024;

const singleLine = text => String(text).replace(/[\r\n]+/g, ' ');
const escapeCell = text => singleLine(text).replaceAll('|', String.raw`\|`);
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const rankOf = severity => SEVERITY_RANK[severity] ?? 0;
const withVersion = (name, version) => (version ? name + '@' + version : name);
const FIX_LABELS = new Map([
  [true, 'Available'],
  [false, 'None'],
]);

const readInputs = environment => {
  const input = name => (environment[`INPUT_${name.toUpperCase()}`] ?? '').trim();
  const failOnSeverity = (input('fail-on-severity') || 'none').toUpperCase();
  return {
    repository: input('repository'),
    imageTag: input('image-tag'),
    imageDigest: input('image-digest'),
    registryId: input('registry-id'),
    region: input('region'),
    timeoutSeconds: Number(input('timeout-seconds') || 600),
    pollIntervalSeconds: Number(input('poll-interval-seconds') || 10),
    failOnSeverity,
    fixableOnly: input('fixable-only').toLowerCase() === 'true',
    title: input('title'),
    writeStepSummary: input('write-step-summary').toLowerCase() !== 'false',
  };
};

const validateInputs = inputs => {
  if (!inputs.repository) throw new Error('The repository input is required');
  if (Boolean(inputs.imageTag) === Boolean(inputs.imageDigest)) {
    throw new Error('Set exactly one of image-tag and image-digest');
  }
  if (inputs.failOnSeverity !== 'NONE' && !SEVERITIES.includes(inputs.failOnSeverity)) {
    throw new Error(
      `fail-on-severity must be none, ${SEVERITIES.map(s => s.toLowerCase()).join(', ')}, not '${inputs.failOnSeverity.toLowerCase()}'`
    );
  }
  for (const [name, value] of [
    ['timeout-seconds', inputs.timeoutSeconds],
    ['poll-interval-seconds', inputs.pollIntervalSeconds],
  ]) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  }
};

const describeArgs = (inputs, nextToken) => [
  'ecr',
  'describe-image-scan-findings',
  '--repository-name',
  inputs.repository,
  '--image-id',
  inputs.imageTag ? `imageTag=${inputs.imageTag}` : `imageDigest=${inputs.imageDigest}`,
  '--output',
  'json',
  ...(inputs.registryId ? ['--registry-id', inputs.registryId] : []),
  ...(inputs.region ? ['--region', inputs.region] : []),
  ...(nextToken ? ['--next-token', nextToken] : []),
];

const defaultRun = async args => {
  const { stdout } = await execFileAsync('aws', args, { maxBuffer: MAX_BUFFER });
  return stdout;
};

const defaultSleep = milliseconds =>
  new Promise(resolve => {
    setTimeout(resolve, milliseconds);
  });

// Reads every page of findings. The status and counts come from the first page.
const fetchFindings = async (inputs, run) => {
  let page = JSON.parse(await run(describeArgs(inputs)));
  const result = {
    status: page.imageScanStatus?.status ?? 'UNKNOWN',
    description: page.imageScanStatus?.description ?? '',
    basic: [],
    enhanced: [],
    counts: page.imageScanFindings?.findingSeverityCounts ?? {},
  };
  for (;;) {
    result.basic.push(...(page.imageScanFindings?.findings ?? []));
    result.enhanced.push(...(page.imageScanFindings?.enhancedFindings ?? []));
    if (!page.nextToken) return result;
    page = JSON.parse(await run(describeArgs(inputs, page.nextToken)));
  }
};

// Polls until the scan finishes. A scan that has not started yet is reported as NOT_STARTED,
// since ECR returns ScanNotFoundException until the scan record exists.
const waitForScan = async (inputs, { run, sleep, now }) => {
  const deadline = now() + inputs.timeoutSeconds * 1000;
  let last = { status: 'NOT_STARTED' };
  for (;;) {
    try {
      last = await fetchFindings(inputs, run);
      if (!PENDING_STATUSES.has(last.status)) return last;
    } catch (error) {
      if (!String(error?.stderr ?? error?.message).includes('ScanNotFoundException')) throw error;
    }
    if (now() + inputs.pollIntervalSeconds * 1000 > deadline) return { ...last, timedOut: true };
    await sleep(inputs.pollIntervalSeconds * 1000);
  }
};

const normalizeBasic = finding => {
  const attribute = key => finding.attributes?.find(item => item.key === key)?.value;
  const packageName = attribute('package_name');
  return {
    id: finding.name ?? 'unknown',
    severity: finding.severity ?? 'UNDEFINED',
    package: packageName ? withVersion(packageName, attribute('package_version')) : '',
    // Basic findings carry no fix information.
    fixable: undefined,
    url: finding.uri ?? '',
  };
};

const FIXABLE = { YES: true, PARTIAL: true, NO: false };

const normalizeEnhanced = finding => {
  const details = finding.packageVulnerabilityDetails ?? {};
  const packages = (details.vulnerablePackages ?? []).map(({ name, version }) =>
    withVersion(name, version)
  );
  return {
    id: details.vulnerabilityId ?? finding.title ?? 'unknown',
    severity: finding.severity ?? 'UNDEFINED',
    package: packages.join(', '),
    fixable: FIXABLE[finding.fixAvailable],
    url: finding.packageVulnerabilityDetails?.sourceUrl ?? '',
  };
};

const normalizeFindings = ({ basic, enhanced }) => {
  const findings = [
    ...basic.map(normalizeBasic),
    // Suppressed and closed Inspector findings are not open issues.
    ...enhanced.filter(finding => (finding.status ?? 'ACTIVE') === 'ACTIVE').map(normalizeEnhanced),
  ];
  const seen = new Set();
  return findings
    .filter(finding => {
      const key = `${finding.id}|${finding.package}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => rankOf(b.severity) - rankOf(a.severity) || a.id.localeCompare(b.id));
};

const countBySeverity = findings => {
  const counts = {};
  for (const { severity } of findings) counts[severity] = (counts[severity] ?? 0) + 1;
  return counts;
};

// With fixable-only, a finding is skipped only when the scan says no fix exists. Basic findings
// say nothing about fixes, so they still count.
const isBlocking = (finding, { failOnSeverity, fixableOnly }) =>
  failOnSeverity !== 'NONE' &&
  rankOf(finding.severity) >= rankOf(failOnSeverity) &&
  !(fixableOnly && finding.fixable === false);

const evaluate = (inputs, scan) => {
  const enhanced = scan.enhanced.length > 0;
  const base = {
    status: scan.status,
    scanType: enhanced ? 'enhanced' : 'basic',
    findings: [],
    counts: {},
    blocking: [],
  };
  if (!READY_STATUSES.has(scan.status) || scan.timedOut) {
    return {
      ...base,
      status: scan.timedOut ? 'TIMED_OUT' : scan.status,
      unreadable: true,
      note: scan.timedOut
        ? `The scan did not finish within ${inputs.timeoutSeconds} seconds.`
        : `The scan ended as ${scan.status}. ${scan.description}`.trim(),
    };
  }
  const findings = normalizeFindings(scan);
  return {
    ...base,
    findings,
    counts: countBySeverity(findings),
    blocking: findings.filter(finding => isBlocking(finding, inputs)),
    unreadable: false,
  };
};

const imageName = ({ repository, imageTag, imageDigest }) =>
  imageTag ? `${repository}:${imageTag}` : `${repository}@${imageDigest}`;

const thresholdLabel = ({ failOnSeverity, fixableOnly }) =>
  fixableOnly ? `${failOnSeverity} (fixable only)` : failOnSeverity;

const severityRows = counts =>
  [...SEVERITIES, 'UNDEFINED']
    .sort((a, b) => rankOf(b) - rankOf(a))
    .filter(severity => severity !== 'UNDEFINED' || counts[severity] > 0)
    .map(severity => `| ${SEVERITY_ICONS[severity]} ${severity} | ${counts[severity] ?? 0} |`);

const findingRow = finding => {
  const id = finding.url ? `[${escapeCell(finding.id)}](${finding.url})` : escapeCell(finding.id);
  const fix = FIX_LABELS.get(finding.fixable) ?? '-';
  return `| ${finding.severity} | ${id} | ${escapeCell(finding.package || '-')} | ${fix} |`;
};

const findingLines = findings => {
  const listed = findings.filter(finding => rankOf(finding.severity) >= rankOf('HIGH'));
  if (listed.length === 0) return [];
  const lines = [
    '',
    '### High and critical findings',
    '',
    '| Severity | Finding | Package | Fix |',
    '| --- | --- | --- | --- |',
    ...listed.slice(0, MAX_LISTED).map(findingRow),
  ];
  if (listed.length > MAX_LISTED) lines.push('', `…and ${listed.length - MAX_LISTED} more.`);
  return lines;
};

const verdictLine = (inputs, result) => {
  if (inputs.failOnSeverity === 'NONE') return [];
  const threshold = thresholdLabel(inputs);
  return [
    '',
    result.blocking.length > 0
      ? `❌ ${plural(result.blocking.length, 'finding')} at or above ${threshold}.`
      : `✅ No findings at or above ${threshold}.`,
  ];
};

const renderMarkdown = (inputs, result) => {
  const heading = inputs.title ? ` — ${escapeCell(inputs.title)}` : '';
  const lines = [
    `## Security Scan Results${heading}`,
    '',
    `Image \`${singleLine(imageName(inputs))}\` · ${result.scanType} scanning · status ${result.status}`,
    '',
  ];
  if (result.unreadable) return [...lines, `⚠️ ${escapeCell(result.note)}`].join('\n');
  return [
    ...lines,
    '| Severity | Findings |',
    '| --- | ---: |',
    ...severityRows(result.counts),
    ...findingLines(result.findings),
    ...verdictLine(inputs, result),
  ].join('\n');
};

const writeOutputs = (environment, values) => {
  if (!environment.GITHUB_OUTPUT) return;
  appendFileSync(
    environment.GITHUB_OUTPUT,
    `${Object.entries(values)
      .map(([name, value]) => `${name}=${singleLine(value)}`)
      .join('\n')}\n`
  );
};

const highestSeverity = findings => findings[0]?.severity ?? 'NONE';

const main = async (
  environment = process.env,
  { run = defaultRun, sleep = defaultSleep, now = Date.now } = {}
) => {
  const inputs = readInputs(environment);
  validateInputs(inputs);
  const scan = await waitForScan(inputs, { run, sleep, now });
  const result = evaluate(inputs, scan);
  const markdown = renderMarkdown(inputs, result);

  console.log(markdown);
  writeOutputs(environment, {
    'scan-status': result.status,
    'scan-type': result.scanType,
    'highest-severity': highestSeverity(result.findings),
    'findings-count': result.findings.length,
    'blocking-count': result.blocking.length,
    'counts-json': JSON.stringify(result.counts),
  });
  if (inputs.writeStepSummary && environment.GITHUB_STEP_SUMMARY) {
    appendFileSync(environment.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }

  return { ...result, failed: reportOutcome(inputs, result) };
};

// Prints the annotation for the outcome and returns whether the step should fail.
const reportOutcome = (inputs, result) => {
  const gating = inputs.failOnSeverity !== 'NONE';
  const annotate = (level, message) =>
    console.log(`::${level} title=ECR image scan::${singleLine(message)}`);
  if (result.unreadable) {
    annotate(gating ? 'error' : 'warning', result.note);
    return gating;
  }
  if (result.blocking.length === 0) return false;
  annotate(
    'error',
    `${plural(result.blocking.length, 'finding')} at or above ${thresholdLabel(inputs)}`
  );
  return true;
};

const entrypoint = async () => {
  try {
    const result = await main();
    if (result.failed) process.exitCode = 1;
  } catch (error) {
    // Report-only is the default, so an unreadable scan only fails when a threshold is set.
    const gating =
      (process.env['INPUT_FAIL-ON-SEVERITY'] ?? 'none').trim().toLowerCase() !== 'none';
    const message = singleLine(error?.stderr || error?.message || error);
    console.log(`::${gating ? 'error' : 'warning'} title=ECR image scan::${message}`);
    if (gating) process.exitCode = 1;
  }
};

if (require.main === module) {
  // entrypoint handles its own errors, so it never rejects.
  void entrypoint();
}

module.exports = {
  evaluate,
  isBlocking,
  main,
  normalizeFindings,
  readInputs,
  renderMarkdown,
  validateInputs,
  waitForScan,
};
