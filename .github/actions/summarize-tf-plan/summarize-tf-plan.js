// Summarizes a Terraform plan (the output of `terraform show -json`) for people and, later,
// for merge gates.
//
// Every resource change is sorted into a tier. A destroy that is not part of a replace and a
// replace of a stateful resource are high. Other replaces, and updates that touch access control
// or encryption, are medium. Everything else that changes is low. Updates that change only tags,
// or only attributes the rules call noise, are reported apart so they never look meaningful.
//
// The action writes a machine-readable risk file (schema 1) and a markdown summary, and sets
// outputs. It reports only addresses, types, and attribute names from the plan, never attribute
// values: values are compared in memory, for equality and for the AWS account in security and
// destination attributes, and then dropped. Addresses and paths can still hold for_each or map
// keys. It is advisory: a failure is
// reported as risk "unknown" with a warning, and never fails the step.
//
// Beyond the tiers, a finding can carry labels (what kind of change it is, such as deploys-code),
// the plan lists resources that were moved or imported, and drift (changes made outside
// Terraform) is split into what this plan uses, what is background, and what was deleted. Drift
// that the plan puts back is reported once, on the plan's own finding.

const { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const SCHEMA_VERSION = 1;
const TIERS = ['none', 'low', 'medium', 'high'];
const RISK_ICONS = { high: '🔴', medium: '🟠', low: '🟢', none: '⚪', unknown: '❔' };
const DEFAULT_RULES_PATH = join(__dirname, 'default-rules.json');
const RULE_LISTS = [
  'tagAttributes',
  'noiseAttributes',
  'statefulTypes',
  'accessControlTypes',
  'lowRiskTypes',
  'sensitiveAttributes',
  'codeDeployAttributes',
  'driftNoiseAttributes',
];
const TYPE_RULE_LISTS = [
  'noiseAttributesByType',
  'destinationAttributesByType',
  'driftNoiseAttributesByType',
];
// Below this many findings the markdown lists every tier in the table instead of collapsing the
// low ones.
const FULL_TABLE_BELOW = 10;
const ATTRIBUTES_SHOWN = 5;
const REVERTS_DRIFT = 'reverts-drift';
// How the markdown names each action and label. The JSON keeps the raw values.
const ACTION_LABELS = {
  create: 'New',
  update: 'Update in place',
  delete: 'Destroy',
  replace: 'Replace',
  forget: 'Remove from state',
  other: 'Unrecognized',
};
const LABEL_TEXT = {
  'deploys-code': 'deploys code',
  [REVERTS_DRIFT]: 'reverts drift',
  'changes-aws-account': '⚠️ other AWS account',
};
const ACCOUNT_IN_ARN = /^arn:[^:]*:[^:]*:[^:]*:(\d{12}):/;
const ACCOUNT_ID = /^\d{12}$/;
const KNOWN_ACTIONS = new Set(['create', 'update', 'delete', 'no-op', 'read', 'forget']);
const COUNT_KEYS = { create: 'create', update: 'update', delete: 'destroy', replace: 'replace' };

// Each Terraform action_reason, as the end of a reason sentence (why) and as a short note for the
// markdown (tag).
const ACTION_REASONS = {
  replace_because_cannot_update: {
    why: 'the provider cannot update it in place',
    tag: 'cannot update in place',
  },
  replace_because_tainted: { why: 'it is tainted', tag: 'tainted' },
  replace_by_request: { why: 'a replace was requested', tag: 'replace requested' },
  replace_by_triggers: { why: 'replace_triggered_by fired', tag: 'replace_triggered_by' },
  delete_because_no_resource_config: {
    why: 'it was removed from the configuration',
    tag: 'removed from the configuration',
  },
  delete_because_no_module: { why: 'its module was removed', tag: 'module removed' },
  delete_because_wrong_repetition: {
    why: 'count or for_each changed',
    tag: 'count or for_each changed',
  },
  delete_because_count_index: {
    why: 'its count index was removed',
    tag: 'count index removed',
  },
  delete_because_each_key: { why: 'its for_each key was removed', tag: 'for_each key removed' },
  delete_because_no_move_target: {
    why: 'its move target no longer exists',
    tag: 'move target gone',
  },
};

const singleLine = text => String(text).replace(/[\r\n]+/g, ' ');

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const escapeRegExp = text => text.replace(/[.+?^${}()|[\]\\]/g, String.raw`\$&`);

// A pattern matches the whole value; * matches any run of characters.
const matcher = patterns => {
  const expressions = patterns.map(
    pattern => new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`)
  );
  return value => expressions.some(expression => expression.test(value));
};

// An attribute pattern also matches everything nested under the attribute it names. With
// anyDepth it also matches the attribute when a block nests it, so `kms_key_id` covers
// `block_device_mappings.ebs.kms_key_id`.
const pathMatcher = (patterns, { anyDepth = false } = {}) => {
  const matches = matcher(patterns);
  return path => {
    const segments = path.split('.');
    const starts = anyDepth ? segments.length : 1;
    for (let start = 0; start < starts; start += 1) {
      for (let end = start + 1; end <= segments.length; end += 1) {
        if (matches(segments.slice(start, end).join('.'))) return true;
      }
    }
    return false;
  };
};

const asStringList = (value, name) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`Rules "${name}" must be a list of strings`);
  }
  return value;
};

const union = (...lists) => [...new Set(lists.flat())];

const mergeTypeRules = (base = {}, extra = {}, name = 'noiseAttributesByType') => {
  if (!isObject(base) || !isObject(extra)) {
    throw new Error(`Rules "${name}" must be an object of string lists`);
  }
  const merged = {};
  for (const key of union(Object.keys(base), Object.keys(extra))) {
    merged[key] = union(
      asStringList(base[key], `${name}.${key}`),
      asStringList(extra[key], `${name}.${key}`)
    );
  }
  return merged;
};

// Extra rules add to the defaults. They never remove a default, so a rules file can only make
// the summary more thorough.
const mergeRules = (base, extra = {}) => {
  if (!isObject(extra)) throw new Error('The rules file must contain a JSON object');
  const merged = {};
  for (const name of RULE_LISTS) {
    merged[name] = union(asStringList(base[name], name), asStringList(extra[name], name));
  }
  for (const name of TYPE_RULE_LISTS) {
    merged[name] = mergeTypeRules(base[name], extra[name], name);
  }
  if (extra.classifyValues !== undefined && typeof extra.classifyValues !== 'boolean') {
    throw new Error('Rules "classifyValues" must be true or false');
  }
  // On by default. Like every rule, a rules file can turn it on but never off.
  merged.classifyValues = base.classifyValues === true || extra.classifyValues === true;
  const maxListed = extra.maxListed ?? base.maxListed;
  if (!Number.isInteger(maxListed) || maxListed < 1) {
    throw new Error('Rules "maxListed" must be a positive integer');
  }
  merged.maxListed = maxListed;
  return merged;
};

// A parse error from JSON.parse can quote the text around the error, and a plan holds secret
// values, so the message names the file and nothing else.
const readJson = path => {
  const text = readFileSync(path, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
};

const loadRules = (customPath = '') =>
  mergeRules(readJson(DEFAULT_RULES_PATH), customPath ? readJson(customPath) : {});

const compileRules = rules => {
  const globalNoise = pathMatcher(rules.noiseAttributes);
  const byType = lists =>
    Object.entries(lists).map(([type, attributes]) => ({
      matchesType: matcher([type]),
      matchesPath: pathMatcher(attributes),
    }));
  const noiseByType = byType(rules.noiseAttributesByType);
  const destinationByType = byType(rules.destinationAttributesByType);
  const driftNoise = pathMatcher(rules.driftNoiseAttributes);
  const driftNoiseByType = byType(rules.driftNoiseAttributesByType);
  const isStateful = matcher(rules.statefulTypes);
  const isAccessControl = matcher(rules.accessControlTypes);
  const isListedLowRisk = matcher(rules.lowRiskTypes);
  return {
    isTag: pathMatcher(rules.tagAttributes),
    isStateful,
    isAccessControl,
    // A type that a rule marks as stateful or access control is never low risk, so a custom rule
    // can raise a type that the default lowRiskTypes lists.
    isLowRisk: type => isListedLowRisk(type) && !isStateful(type) && !isAccessControl(type),
    isSensitiveAttribute: pathMatcher(rules.sensitiveAttributes, { anyDepth: true }),
    isNoise: (type, path) =>
      globalNoise(path) ||
      noiseByType.some(rule => rule.matchesType(type) && rule.matchesPath(path)),
    isDriftNoise: (type, path) =>
      driftNoise(path) ||
      driftNoiseByType.some(rule => rule.matchesType(type) && rule.matchesPath(path)),
    isCodeDeploy: pathMatcher(rules.codeDeployAttributes, { anyDepth: true }),
    isDestination: (type, path) =>
      destinationByType.some(rule => rule.matchesType(type) && rule.matchesPath(path)),
    classifyValues: rules.classifyValues,
    maxListed: rules.maxListed,
  };
};

// Walks before and after together and records the attribute paths that differ. Array positions
// are folded into the array's own path, so a change inside a list reports the list's attribute.
// after_unknown marks values that are only known once applied; those paths are recorded as
// computed.
const collectObjectChanges = (before, after, unknown, path, changes) => {
  const unknownObject = isObject(unknown) ? unknown : {};
  const keys = union(Object.keys(before), Object.keys(after), Object.keys(unknownObject));
  for (const key of keys) {
    collectChanges(
      before[key],
      after[key],
      unknownObject[key],
      path ? `${path}.${key}` : key,
      changes
    );
  }
};

const collectListChanges = (before, after, unknown, path, changes) => {
  const unknownList = Array.isArray(unknown) ? unknown : [];
  const length = Math.max(before.length, after.length, unknownList.length);
  for (let index = 0; index < length; index += 1) {
    collectChanges(before[index], after[index], unknownList[index], path, changes);
  }
};

// Records every computed leaf under an after_unknown subtree. It runs when a value changes shape,
// for example null to an object, so computed children such as kms_key_id are still seen.
const collectUnknownChanges = (unknown, path, changes) => {
  if (unknown === true) {
    changes.push({ path, computed: true });
  } else if (Array.isArray(unknown)) {
    for (const item of unknown) collectUnknownChanges(item, path, changes);
  } else if (isObject(unknown)) {
    for (const [key, value] of Object.entries(unknown)) {
      collectUnknownChanges(value, path ? `${path}.${key}` : key, changes);
    }
  }
};

// Records the known leaves inside a container that appeared, disappeared, or changed type, so a
// nested attribute such as kms_key_id is judged by its own path and not hidden by its parent.
const collectContainerLeaves = (value, path, changes) => {
  if (Array.isArray(value)) {
    for (const item of value) collectContainerLeaves(item, path, changes);
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      if (isObject(child) || Array.isArray(child))
        collectContainerLeaves(child, childPath, changes);
      else if (child !== null && child !== undefined) {
        changes.push({ path: childPath, computed: false });
      }
    }
  }
};

const collectChanges = (before, after, unknown, path, changes) => {
  if (unknown === true) {
    changes.push({ path, computed: true });
  } else if (isObject(before) && isObject(after)) {
    collectObjectChanges(before, after, unknown, path, changes);
  } else if (Array.isArray(before) && Array.isArray(after)) {
    collectListChanges(before, after, unknown, path, changes);
  } else {
    if (!isDeepStrictEqual(before, after)) {
      changes.push({ path, computed: false });
      collectContainerLeaves(before, path, changes);
      collectContainerLeaves(after, path, changes);
    }
    collectUnknownChanges(unknown, path, changes);
  }
};

const diffAttributes = change => {
  const changes = [];
  collectChanges(change.before, change.after, change.after_unknown, '', changes);
  const byPath = new Map();
  for (const { path, computed } of changes) {
    if (path) byPath.set(path, (byPath.get(path) ?? true) && computed);
  }
  return [...byPath].map(([path, computed]) => ({ path, computed }));
};

const classifyPaths = (changes, type, rules, { drift = false } = {}) => {
  const groups = { tags: [], noise: [], meaningful: [] };
  for (const change of changes) {
    if (rules.isTag(change.path)) groups.tags.push(change.path);
    else if (rules.isNoise(type, change.path) || (drift && rules.isDriftNoise(type, change.path))) {
      groups.noise.push(change.path);
    } else groups.meaningful.push(change);
  }
  return groups;
};

const actionKind = actions => {
  const list = Array.isArray(actions) ? actions : [];
  if (list.includes('delete') && list.includes('create')) return 'replace';
  if (list.length === 1 && KNOWN_ACTIONS.has(list[0])) return list[0];
  return 'other';
};

const withActionReason = (reason, actionReason) =>
  ACTION_REASONS[actionReason] ? `${reason} because ${ACTION_REASONS[actionReason].why}` : reason;

const causeNotes = actionReason =>
  ACTION_REASONS[actionReason] ? [{ tag: ACTION_REASONS[actionReason].tag }] : [];

// Besides the reason sentences, each assessment returns notes: short tags, each with the
// attributes it is about, that the markdown shows in place of the sentences.
const assessDelete = (type, rules, actionReason) => {
  if (rules.isLowRisk(type)) {
    return {
      tier: 'low',
      reasons: ['Destroys a low-risk resource'],
      notes: [{ tag: 'low-risk type' }],
    };
  }
  const stateful = rules.isStateful(type);
  const reason = stateful
    ? 'Destroys a stateful resource and its data'
    : 'Destroys the resource without recreating it';
  return {
    tier: 'high',
    reasons: [withActionReason(reason, actionReason)],
    notes: [
      ...(stateful ? [{ tag: 'stateful: its data is lost' }] : []),
      ...causeNotes(actionReason),
    ],
  };
};

const assessReplace = (type, rules, actionReason) => {
  if (rules.isLowRisk(type)) {
    return {
      tier: 'low',
      reasons: ['Replaces a low-risk resource'],
      notes: [{ tag: 'low-risk type' }],
    };
  }
  if (rules.isStateful(type)) {
    const reason = 'Replaces a stateful resource, so its data may be lost';
    return {
      tier: 'high',
      reasons: [withActionReason(reason, actionReason)],
      notes: [{ tag: 'stateful: its data may be lost' }, ...causeNotes(actionReason)],
    };
  }
  return {
    tier: 'medium',
    reasons: [withActionReason('Destroys and recreates the resource', actionReason)],
    notes: causeNotes(actionReason),
  };
};

const assessUpdate = (type, meaningful, rules) => {
  const reasons = [];
  const notes = [];
  const sensitive = meaningful.filter(({ path }) => rules.isSensitiveAttribute(path));
  if (sensitive.length > 0) {
    const names = sensitive.map(({ path }) => path).join(', ');
    reasons.push(`Changes a security-relevant attribute: ${names}`);
    notes.push({ tag: 'security', attributes: sensitive.map(displayAttribute) });
  }
  const destinations = meaningful.filter(({ path }) => rules.isDestination(type, path));
  if (destinations.length > 0) {
    reasons.push('Changes where data is sent');
    notes.push({ tag: 'destination', attributes: destinations.map(displayAttribute) });
  }
  if (reasons.length === 0 && rules.isAccessControl(type)) {
    reasons.push('Changes an access control resource');
    notes.push({ tag: 'access control' });
  }
  if (reasons.length > 0) return { tier: 'medium', reasons, notes };
  return { tier: 'low', reasons: ['Changes the resource in place'], notes };
};

const assess = (kind, type, meaningful, rules, actionReason) => {
  switch (kind) {
    case 'delete':
      return assessDelete(type, rules, actionReason);
    case 'replace':
      return assessReplace(type, rules, actionReason);
    case 'update':
      return assessUpdate(type, meaningful, rules);
    case 'create':
      return { tier: 'low', reasons: ['Creates a new resource'], notes: [] };
    case 'forget':
      return {
        tier: 'low',
        reasons: ['Removes the resource from state without destroying it'],
        notes: [],
      };
    default:
      return {
        tier: 'medium',
        reasons: ['Has an action this summary does not recognize'],
        notes: [{ tag: 'unrecognized action' }],
      };
  }
};

// Collects the strings at a dotted path, looking through lists, since the diff folds list
// positions into the list's own path.
const collectStrings = (value, steps, found) => {
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, steps, found);
  } else if (steps.length === 0) {
    if (typeof value === 'string') found.push(value);
  } else if (isObject(value)) {
    collectStrings(value[steps[0]], steps.slice(1), found);
  }
};

// Only the 12-digit account of an ARN, or a bare 12-digit account, is kept. The ids are compared
// and dropped, so the report can say that an account changed and never which one.
const accountsAt = (object, path) => {
  const strings = [];
  collectStrings(object, path.split('.'), strings);
  const accounts = strings.map(
    text => ACCOUNT_IN_ARN.exec(text)?.[1] ?? (ACCOUNT_ID.test(text) ? text : null)
  );
  return new Set(accounts.filter(Boolean));
};

const changesAccount = (change, path) => {
  const before = accountsAt(change.before, path);
  const after = accountsAt(change.after, path);
  return before.size > 0 && [...after].some(account => !before.has(account));
};

const changeLabels = (change, type, meaningful, rules) => {
  const labels = [];
  if (meaningful.some(({ path }) => rules.isCodeDeploy(path))) labels.push('deploys-code');
  const watched = ({ path, computed }) =>
    !computed && (rules.isSensitiveAttribute(path) || rules.isDestination(type, path));
  if (rules.classifyValues && meaningful.some(c => watched(c) && changesAccount(change, c.path))) {
    labels.push('changes-aws-account');
  }
  return labels;
};

const displayAttribute = ({ path, computed }) => (computed ? `${path} (known after apply)` : path);

const replacePathNames = change =>
  (change.replace_paths ?? []).map(steps =>
    steps.filter(step => typeof step === 'string').join('.')
  );

// Returns null for changes that do nothing, such as no-ops and data source reads. Moves and
// imports of such resources are found separately by moveOrImport.
const classifyResource = (resourceChange, rules, { drift = false } = {}) => {
  const { address, type } = resourceChange;
  const change = resourceChange.change ?? {};
  const kind = actionKind(change.actions);
  if (kind === 'no-op' || kind === 'read') return null;

  const diffed = kind === 'update' || kind === 'replace';
  const groups = diffed
    ? classifyPaths(diffAttributes(change), type, rules, { drift })
    : { tags: [], noise: [], meaningful: [] };

  if (kind === 'update' && groups.meaningful.length === 0) {
    return {
      address,
      type,
      category: groups.tags.length > 0 ? 'tags-only' : 'noise-only',
      noise: groups.noise,
    };
  }

  // Terraform puts action_reason beside change in the resource change, not inside it.
  const actionReason = resourceChange.action_reason ?? null;
  const { tier, reasons, notes } = assess(kind, type, groups.meaningful, rules, actionReason);
  const replacePaths = replacePathNames(change);
  if (replacePaths.length > 0) notes.push({ tag: 'forced by', attributes: replacePaths });
  return {
    address,
    type,
    category: 'finding',
    action: kind,
    tier,
    reasons,
    notes,
    attributes: groups.meaningful.map(displayAttribute),
    paths: groups.meaningful.map(({ path }) => path),
    labels: diffed ? changeLabels(change, type, groups.meaningful, rules) : [],
    replacePaths,
    actionReason,
    noise: groups.noise,
  };
};

const emptyCounts = () => ({
  create: 0,
  update: 0,
  destroy: 0,
  replace: 0,
  forget: 0,
  other: 0,
  tagsOnly: 0,
  noiseOnly: 0,
  moved: 0,
  imported: 0,
  driftDeleted: 0,
  driftRelevant: 0,
  driftBackground: 0,
  driftNoise: 0,
  driftReverted: 0,
  driftDeletedNotRecreated: 0,
});

const toFinding = ({
  address,
  type,
  action,
  tier,
  reasons,
  notes,
  attributes,
  replacePaths,
  actionReason,
  labels,
}) => ({
  address,
  type,
  action,
  tier,
  reasons,
  notes,
  attributes,
  replacePaths,
  actionReason,
  labels,
});

// A resource that moved has a previous_address, and one that is being imported has
// change.importing, whatever its action is, including no-op. The import id is a value and is
// never read.
const moveOrImport = resourceChange => {
  if (resourceChange.mode === 'data') return {};
  const { address, type, previous_address: previous } = resourceChange;
  return {
    move:
      typeof previous === 'string' && previous !== address
        ? { address, type, previousAddress: previous }
        : null,
    imported: isObject(resourceChange.change?.importing) ? { address, type } : null,
  };
};

const highestTier = findings =>
  findings.reduce(
    (highest, { tier }) => (TIERS.indexOf(tier) > TIERS.indexOf(highest) ? tier : highest),
    'none'
  );

const tallyNoise = (entries, tally) => {
  for (const { type, noise } of entries) {
    for (const path of noise) {
      const key = `${type}.${path}`;
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
  }
};

// Maps each resource named in relevant_attributes to the dotted attribute paths Terraform found
// the plan depends on ('' when the whole resource), with list positions dropped as in the diff.
// Null when the plan has no relevant_attributes, as in older Terraform, so nothing is called
// background by guesswork.
const relevantIndex = plan => {
  if (!Array.isArray(plan.relevant_attributes)) return null;
  const index = new Map();
  for (const item of plan.relevant_attributes) {
    if (!isObject(item) || typeof item.resource !== 'string') continue;
    const steps = Array.isArray(item.attribute) ? item.attribute : [];
    const path = steps.filter(step => typeof step === 'string').join('.');
    index.set(item.resource, (index.get(item.resource) ?? new Set()).add(path));
  }
  return index;
};

// Two paths overlap when they are equal or one is inside the other, so a dependency on a parent
// covers a drifted child and the reverse, while sibling attributes do not overlap.
const pathsOverlap = (a, b) =>
  a === '' || b === '' || a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

const driftAffectsPlan = (index, { address, paths }) => {
  if (index === null) return true;
  const relevant = index.get(address);
  if (!relevant) return false;
  if (paths.length === 0) return true;
  return paths.some(path => [...relevant].some(used => pathsOverlap(path, used)));
};

// A resource deleted outside Terraform that the plan recreates raises the risk to medium when
// losing it matters (a stateful or access control resource) and to low otherwise. A deletion the
// plan does not recreate, usually because the configuration no longer declares the resource,
// changes nothing, and neither does other drift.
const driftTier = ({ action, type }, recreated, rules) => {
  if (action !== 'delete' || !recreated) return 'none';
  return rules.isStateful(type) || rules.isAccessControl(type) ? 'medium' : 'low';
};

// The addresses the plan creates, including replaces. Null when the plan has no
// resource_changes, so every deletion is then treated as recreated.
const createdAddresses = plan =>
  Array.isArray(plan.resource_changes)
    ? new Set(
        plan.resource_changes
          .filter(
            ({ change }) => Array.isArray(change?.actions) && change.actions.includes('create')
          )
          .map(({ address }) => address)
      )
    : null;

const summarizeDrift = (plan, rules) => {
  const index = relevantIndex(plan);
  const created = createdAddresses(plan);
  const drift = [];
  let ignored = 0;
  for (const item of plan.resource_drift ?? []) {
    const entry = classifyResource(item, rules, { drift: true });
    if (entry === null) continue;
    if (entry.category !== 'finding') {
      ignored += 1;
      continue;
    }
    const recreated = entry.action === 'delete' && (created === null || created.has(entry.address));
    drift.push({
      address: entry.address,
      type: entry.type,
      action: entry.action,
      attributes: entry.attributes,
      affectsPlan: driftAffectsPlan(index, entry),
      tier: driftTier(entry, recreated, rules),
      revertedByPlan: false,
      recreatedByPlan: recreated,
      paths: entry.paths,
    });
  }
  return { drift, ignored };
};

// Marks an update that changes an attribute which also drifted: the plan is putting back what
// changed outside Terraform, whether a manual edit or a provider that keeps seeing a difference.
// Returns the attributes each labeled finding changes, by address.
const markRevertsDrift = (entries, drift) => {
  const drifted = new Map();
  for (const { address, paths } of drift) {
    drifted.set(address, new Set([...(drifted.get(address) ?? []), ...paths]));
  }
  const reverting = new Map();
  for (const entry of entries) {
    const paths = drifted.get(entry.address);
    if (entry.category === 'finding' && paths && entry.paths.some(path => paths.has(path))) {
      entry.labels.push(REVERTS_DRIFT);
      reverting.set(entry.address, new Set(entry.paths));
    }
  }
  return reverting;
};

// Drift whose every attribute the plan changes back is already described by the plan's finding,
// so it is marked revertedByPlan and the markdown does not list it a second time. A deletion is
// never folded in: the resource is gone from the provider.
const markDriftRevertedByPlan = (drift, reverting) => {
  for (const item of drift) {
    const planned = reverting.get(item.address);
    item.revertedByPlan =
      item.action !== 'delete' &&
      planned !== undefined &&
      item.paths.length > 0 &&
      item.paths.every(path => planned.has(path));
  }
};

// Refuses input that cannot support an assessment, so it is reported as unknown and never as a
// clean plan: a state snapshot, an unsupported format, an errored or incomplete plan, or a plan
// that invokes provider actions, which resource_changes does not describe.
const validatePlan = plan => {
  if (!isObject(plan)) throw new Error('The plan JSON must be an object');
  if (!/^1\.\d+$/.test(String(plan.format_version ?? ''))) {
    throw new Error('The input is not a supported Terraform plan (format_version 1.x)');
  }
  if (!Array.isArray(plan.resource_changes) && !isObject(plan.planned_values)) {
    throw new Error(
      'The input is not a Terraform plan: it has no resource_changes or planned_values'
    );
  }
  if (plan.errored === true) throw new Error('The plan is marked errored');
  if (plan.complete === false) throw new Error('The plan is marked incomplete');
  if (Array.isArray(plan.action_invocations) && plan.action_invocations.length > 0) {
    throw new Error('The plan invokes provider actions, which this summary does not assess');
  }
};

const summarizePlan = (plan, rules, { title = '' } = {}) => {
  if (!isObject(plan)) throw new Error('The plan JSON must be an object');
  const counts = emptyCounts();
  const entries = (plan.resource_changes ?? [])
    .map(resourceChange => classifyResource(resourceChange, rules))
    .filter(Boolean);

  const { drift, ignored } = summarizeDrift(plan, rules);
  markDriftRevertedByPlan(drift, markRevertsDrift(entries, drift));

  const findings = [];
  const tagsOnly = [];
  const noiseOnly = [];
  for (const entry of entries) {
    if (entry.category === 'tags-only') {
      counts.tagsOnly += 1;
      tagsOnly.push(entry.address);
    } else if (entry.category === 'noise-only') {
      counts.noiseOnly += 1;
      noiseOnly.push(entry.address);
    } else {
      const countKey = COUNT_KEYS[entry.action] ?? (entry.action === 'forget' ? 'forget' : 'other');
      counts[countKey] += 1;
      findings.push(toFinding(entry));
    }
  }

  const moves = [];
  const imports = [];
  for (const resourceChange of plan.resource_changes ?? []) {
    const { move, imported } = moveOrImport(resourceChange);
    if (move) moves.push(move);
    if (imported) imports.push(imported);
  }
  counts.moved = moves.length;
  counts.imported = imports.length;
  counts.driftDeleted = drift.filter(({ action }) => action === 'delete').length;
  const unexplained = drift.filter(
    ({ action, revertedByPlan }) => action !== 'delete' && !revertedByPlan
  );
  counts.driftRelevant = unexplained.filter(({ affectsPlan }) => affectsPlan).length;
  counts.driftBackground = unexplained.filter(({ affectsPlan }) => !affectsPlan).length;
  counts.driftNoise = ignored;
  counts.driftReverted = drift.filter(({ revertedByPlan }) => revertedByPlan).length;
  counts.driftDeletedNotRecreated = drift.filter(
    ({ action, recreatedByPlan }) => action === 'delete' && !recreatedByPlan
  ).length;

  const noiseTally = new Map();
  tallyNoise(entries, noiseTally);
  const noiseAttributes = [...noiseTally]
    .map(([attribute, count]) => ({ attribute, count }))
    .sort((a, b) => b.count - a.count || a.attribute.localeCompare(b.attribute));

  return {
    schema: SCHEMA_VERSION,
    title,
    risk: highestTier([...findings, ...drift]),
    counts,
    findings,
    moves,
    imports,
    tagsOnly,
    noiseOnly,
    noiseAttributes,
    drift: drift.map(({ paths, ...entry }) => entry),
  };
};

const failureResult = (message, title = '') => ({
  schema: SCHEMA_VERSION,
  title,
  risk: 'unknown',
  error: singleLine(message),
  counts: emptyCounts(),
  findings: [],
  moves: [],
  imports: [],
  tagsOnly: [],
  noiseOnly: [],
  noiseAttributes: [],
  drift: [],
});

const markdownText = text => singleLine(text).replaceAll('`', "'");
const code = text => `\`${markdownText(text)}\``;
const tableCell = text => markdownText(text).replaceAll('|', String.raw`\|`);
const cellCode = text => `\`${tableCell(text)}\``;

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

const verdict = ({ counts }) => {
  const backgroundDrift = counts.driftBackground + counts.driftNoise;
  // driftDeletedNotRecreated is absent from results written before it existed.
  const deletedRecreated = counts.driftDeleted - (counts.driftDeletedNotRecreated ?? 0);
  const parts = [
    counts.destroy > 0 && `${plural(counts.destroy, 'destroy')}`,
    counts.replace > 0 && `${plural(counts.replace, 'replace')}`,
    counts.update > 0 && `${plural(counts.update, 'update')}`,
    counts.create > 0 && `${plural(counts.create, 'create')}`,
    counts.forget > 0 && `${counts.forget} removed from state`,
    counts.other > 0 && `${plural(counts.other, 'unrecognized change')}`,
    counts.moved > 0 && `${counts.moved} moved`,
    counts.imported > 0 && `${counts.imported} imported`,
    counts.tagsOnly > 0 && `${counts.tagsOnly} tags only`,
    counts.noiseOnly > 0 && `${counts.noiseOnly} noise only`,
    deletedRecreated > 0 && `${deletedRecreated} deleted outside Terraform`,
    counts.driftDeletedNotRecreated > 0 &&
      `${counts.driftDeletedNotRecreated} deleted outside Terraform, not recreated`,
    counts.driftRelevant > 0 &&
      `${plural(counts.driftRelevant, 'drifted resource')} used by this plan`,
    backgroundDrift > 0 && `${backgroundDrift} background drift ignored`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'No changes.';
};

const listLines = (items, limit, render) => {
  const lines = items.slice(0, limit).map(render);
  if (items.length > limit) lines.push(`- …and ${items.length - limit} more`);
  return lines;
};

const detailsBlock = (summary, lines, { open = false } = {}) => [
  open ? '<details open>' : '<details>',
  `<summary>${summary}</summary>`,
  '',
  ...lines,
  '',
  '</details>',
  '',
];

const actionLabel = action => ACTION_LABELS[action] ?? action;

// Names attributes in code, the first few only.
const attributeNames = (attributes, asCode) => {
  const extra = attributes.length - ATTRIBUTES_SHOWN;
  const shown = attributes.slice(0, ATTRIBUTES_SHOWN).map(asCode).join(', ');
  return extra > 0 ? `${shown}, +${extra} more` : shown;
};

// The Change column: one part per note, then the changed attributes no note names, then the
// labels. Each part is short, so the table stays narrow.
const changeParts = ({ notes = [], attributes = [], labels = [] }, { asCode, asText }) => {
  const named = new Set(notes.flatMap(note => note.attributes ?? []));
  const rest = attributes.filter(attribute => !named.has(attribute));
  const parts = notes.map(({ tag, attributes: about = [] }) =>
    about.length > 0 ? `${asText(tag)}: ${attributeNames(about, asCode)}` : asText(tag)
  );
  if (rest.length > 0) parts.push(attributeNames(rest, asCode));
  if (labels.length > 0) {
    parts.push(labels.map(label => asText(LABEL_TEXT[label] ?? label)).join(' · '));
  }
  return parts;
};

const attributeList = attributes => {
  if (attributes.length === 0) return '';
  const extra = attributes.length - ATTRIBUTES_SHOWN;
  const shown = attributes.slice(0, ATTRIBUTES_SHOWN).join(', ');
  const more = extra > 0 ? `, +${extra} more` : '';
  return ` (${markdownText(shown)}${more})`;
};

const lowerLine = finding => {
  const parts = changeParts(finding, { asCode: code, asText: markdownText });
  const change = parts.map(part => ` · ${part}`).join('');
  return `- ${code(finding.address)}: ${actionLabel(finding.action)}${change}`;
};

// Splits an address at the dots between its steps. A dot inside a quoted for_each key, such as
// ["a.b"], is part of the key, so the steps always join back into the address.
const addressSteps = address => {
  const steps = [''];
  let quoted = false;
  let escaped = false;
  for (const char of address) {
    if (escaped) escaped = false;
    else if (quoted && char === '\\') escaped = true;
    else if (char === '"') quoted = !quoted;
    else if (char === '.' && !quoted) {
      steps.push('');
      continue;
    }
    steps[steps.length - 1] += char;
  }
  return steps;
};

// Splits an address into lines for the table: the resource (type.name, or data.type.name) first,
// then each module it sits in, innermost first.
const addressLines = address => {
  const steps = addressSteps(address);
  const modules = [];
  let start = 0;
  while (steps[start] === 'module' && start + 2 < steps.length) {
    modules.unshift(`module.${steps[start + 1]}`);
    start += 2;
  }
  return [steps.slice(start).join('.'), ...modules];
};

const addressCell = address =>
  addressLines(address)
    .map(line => cellCode(line))
    .join('<br>');

const changeCell = finding =>
  changeParts(finding, { asCode: cellCode, asText: tableCell }).join('<br>');

const findingsTable = (findings, limit) => {
  const rows = findings
    .slice(0, limit)
    .map(
      finding =>
        `| ${RISK_ICONS[finding.tier]} ${finding.tier} | ${actionLabel(finding.action)} | ${addressCell(finding.address)} | ${changeCell(finding)} |`
    );
  if (findings.length > limit) rows.push(`| | | …and ${findings.length - limit} more | |`);
  return ['| Risk | Action | Resource | Change |', '| --- | --- | --- | --- |', ...rows, ''];
};

const renderMovesAndImports = (result, maxListed) => [
  ...(result.moves?.length > 0
    ? detailsBlock(
        plural(result.moves.length, 'resource') + ' moved',
        listLines(
          result.moves,
          maxListed,
          ({ address, previousAddress }) => `- ${code(address)} (was ${code(previousAddress)})`
        )
      )
    : []),
  ...(result.imports?.length > 0
    ? detailsBlock(
        plural(result.imports.length, 'resource') + ' imported',
        listLines(result.imports, maxListed, ({ address }) => `- ${code(address)}`)
      )
    : []),
];

const driftLine = ({ address, action, attributes }) =>
  `- ${code(address)}: ${action}${attributeList(attributes)}`;

// Drift is what changed outside Terraform. A deletion is shown on its own and open, since the
// resource is gone from the provider. The rest is split by relevant_attributes into what this
// plan uses and background that it does not. Drift the plan reverts is left to its finding.
const renderDrift = (result, maxListed) => {
  const drift = result.drift ?? [];
  const deleted = drift.filter(
    ({ action, recreatedByPlan }) => action === 'delete' && recreatedByPlan !== false
  );
  const gone = drift.filter(
    ({ action, recreatedByPlan }) => action === 'delete' && recreatedByPlan === false
  );
  const others = drift.filter(
    ({ action, revertedByPlan }) => action !== 'delete' && !revertedByPlan
  );
  const relevant = others.filter(({ affectsPlan }) => affectsPlan);
  const background = others.filter(({ affectsPlan }) => !affectsPlan);
  const lines = [];
  if (deleted.length > 0) {
    lines.push(
      `### ⚠️ ${deleted.length} deleted outside Terraform`,
      '',
      ...listLines(
        deleted,
        maxListed,
        ({ address, tier }) =>
          `- ${tier === 'medium' ? RISK_ICONS.medium : RISK_ICONS.low} ${code(address)}${tier === 'medium' ? ' (stateful or access control)' : ''}`
      ),
      '',
      'These no longer exist in the provider, and the plan recreates them.',
      ''
    );
  }
  if (gone.length > 0) {
    lines.push(
      ...detailsBlock(
        `${plural(gone.length, 'resource')} deleted outside Terraform that the plan does not recreate`,
        [
          ...listLines(gone, maxListed, ({ address }) => `- ${code(address)}`),
          '',
          'Usually the configuration no longer declares them, so applying changes nothing.',
        ]
      )
    );
  }
  if (relevant.length > 0) {
    lines.push(
      ...detailsBlock(
        `${plural(relevant.length, 'resource')} changed outside Terraform that this plan uses`,
        listLines(relevant, maxListed, driftLine),
        { open: true }
      )
    );
  }
  if (background.length > 0 || result.counts.driftNoise > 0) {
    const ignored = result.counts.driftNoise;
    const body = listLines(background, maxListed, driftLine);
    if (ignored > 0)
      body.push(`- ${plural(ignored, 'resource')} with only tag or noise attributes`);
    lines.push(
      ...detailsBlock(
        `${background.length + ignored} other changes outside Terraform that this plan does not use`,
        body
      )
    );
  }
  return lines;
};

const renderMarkdown = (result, { maxListed = 50 } = {}) => {
  const heading = `## ${RISK_ICONS[result.risk]} Terraform plan risk: ${result.risk.toUpperCase()}`;
  const lines = [result.title ? `${heading} · ${markdownText(result.title)}` : heading, ''];
  if (result.risk === 'unknown') {
    lines.push(`The plan could not be summarized: ${markdownText(result.error)}`, '');
    return lines.join('\n');
  }
  lines.push(verdict(result), '');

  // A small plan gets one table for every tier; a large one collapses the low-risk changes.
  const showAll = result.findings.length < FULL_TABLE_BELOW;
  const important = result.findings.filter(
    ({ tier }) => showAll || tier === 'high' || tier === 'medium'
  );
  const byTier = (a, b) => TIERS.indexOf(b.tier) - TIERS.indexOf(a.tier);
  if (important.length > 0) lines.push(...findingsTable([...important].sort(byTier), maxListed));

  const lower = showAll ? [] : result.findings.filter(({ tier }) => tier === 'low');
  if (lower.length > 0) {
    lines.push(
      ...detailsBlock(
        `${plural(lower.length, 'lower-risk change')}`,
        listLines(lower, maxListed, lowerLine)
      )
    );
  }
  lines.push(...renderMovesAndImports(result, maxListed));
  if (result.tagsOnly.length > 0) {
    lines.push(
      ...detailsBlock(
        `${plural(result.tagsOnly.length, 'resource')} with tag changes only`,
        listLines(result.tagsOnly, maxListed, address => `- ${code(address)}`)
      )
    );
  }
  if (result.noiseOnly.length > 0) {
    const noiseLines = listLines(result.noiseOnly, maxListed, address => `- ${code(address)}`);
    lines.push(
      ...detailsBlock(
        `${plural(result.noiseOnly.length, 'resource')} changing only attributes treated as noise`,
        noiseLines
      )
    );
  }
  if (result.noiseAttributes.length > 0) {
    const noiseLines = listLines(
      result.noiseAttributes,
      maxListed,
      ({ attribute, count }) => `- ${code(attribute)} on ${plural(count, 'resource')}`
    );
    lines.push(
      ...detailsBlock('Attributes ignored as noise', [
        ...noiseLines,
        '',
        'If these show up on every plan, consider `lifecycle { ignore_changes }` or the provider’s `ignore_tags`.',
      ])
    );
  }
  lines.push(...renderDrift(result, maxListed));
  return lines.join('\n');
};

const readInputs = environment => {
  const input = name => (environment[`INPUT_${name.toUpperCase()}`] ?? '').trim();
  return {
    planJson: input('plan-json'),
    rulesFile: input('rules-file'),
    title: input('title'),
    outputDirectory: input('output-directory'),
    writeStepSummary: input('write-step-summary').toLowerCase() !== 'false',
  };
};

const analyze = ({ planJson, rulesFile, title }) => {
  try {
    if (!planJson) throw new Error('The plan-json input is required');
    const rules = loadRules(rulesFile);
    const plan = readJson(planJson);
    validatePlan(plan);
    const result = summarizePlan(plan, compileRules(rules), { title });
    return { result, maxListed: rules.maxListed };
  } catch (error) {
    console.log(`::warning title=Summarize Terraform plan::${singleLine(error.message)}`);
    return { result: failureResult(error.message, title), maxListed: 50 };
  }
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

const makeReportDirectory = environment =>
  mkdtempSync(join(environment.RUNNER_TEMP || tmpdir(), 'tfplan-risk-'));

const main = (environment = process.env) => {
  const inputs = readInputs(environment);
  const { result, maxListed } = analyze(inputs);
  const markdown = renderMarkdown(result, { maxListed });

  // Publish the fallback first: if writing the reports fails, the step still has a risk output,
  // and the real outputs below replace it (the last value written for a name wins).
  writeOutputs(environment, { risk: 'unknown' });
  // Without an explicit directory each call gets its own, so two plans in one job cannot
  // overwrite each other's reports.
  const outputDirectory = inputs.outputDirectory || makeReportDirectory(environment);
  mkdirSync(outputDirectory, { recursive: true });
  const riskJsonPath = join(outputDirectory, 'tfplan-risk.json');
  const markdownPath = join(outputDirectory, 'tfplan-risk.md');
  writeFileSync(riskJsonPath, `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(markdownPath, `${markdown}\n`);

  console.log(`risk=${result.risk}: ${result.error ?? verdict(result)}`);
  writeOutputs(environment, {
    risk: result.risk,
    'risk-json-path': riskJsonPath,
    'markdown-path': markdownPath,
    'destroy-count': result.counts.destroy,
    'replace-count': result.counts.replace,
  });
  if (inputs.writeStepSummary && environment.GITHUB_STEP_SUMMARY) {
    appendFileSync(environment.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
  return result;
};

if (require.main === module) {
  try {
    main();
  } catch (error) {
    // Advisory only: a summary problem must never fail the plan job.
    console.log(`::warning title=Summarize Terraform plan::${singleLine(error?.message ?? error)}`);
  }
}

module.exports = {
  analyze,
  classifyResource,
  collectChanges,
  compileRules,
  diffAttributes,
  failureResult,
  loadRules,
  main,
  mergeRules,
  readInputs,
  renderMarkdown,
  summarizePlan,
  validatePlan,
};
