const { readWorkflow, runStepInRepository } = require('./workflow-test-helpers');

const workflowFile = 'run_js_checks.yml';

describe('run_js_checks baselined count', () => {
  const count = files =>
    runStepInRepository(workflowFile, 'checks', 'Count baselined issues', files);

  test('counts each inline ESLint disable and Prettier ignore comment in JS and TS files', () => {
    const result = count({
      'src/a.js':
        '// eslint-disable-next-line no-console\nconsole.log(1);\n/* eslint-disable */\nfoo(); // eslint-disable-line no-undef\n',
      'src/b.ts': '//prettier-ignore\nconst x = [1,2];\n',
      'src/c.tsx':
        'const v = (\n  <div>\n    {/* prettier-ignore */}\n    <span />\n  </div>\n);\n',
      'src/d.mjs': '/* eslint-disable no-console */ /* prettier-ignore */ console.log(2);\n',
    });

    expect(result.status).toBe(0);
    expect(result.outputs.count).toBe('7');
  });

  test("doesn't count the comment names in strings, docs, other files or .core-services", () => {
    const result = count({
      'test/fixture.test.js':
        "const files = { 'a.js': '// eslint-disable-next-line\\n/* prettier-ignore */\\n' };\n",
      'README.md': '// eslint-disable\n/* prettier-ignore */\n',
      'CHANGELOG.md': '- Counts inline `eslint-disable` and `prettier-ignore` comments.\n',
      '.core-services/generated/validate-repo.mjs': '/* eslint-disable */\n',
      [`.github/workflows/${workflowFile}`]: readWorkflow(workflowFile),
    });

    expect(result.status).toBe(0);
    expect(result.outputs.count).toBe('0');
  });
});

describe('run_js_checks nested package install', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runStepInRepository: runInRepository } = require('./workflow-test-helpers');

  const install = (files, { failIn = '' } = {}) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-npm-'));
    const log = path.join(bin, 'calls.log');
    fs.writeFileSync(
      path.join(bin, 'npm'),
      `#!/bin/bash\necho "$(basename "$PWD"):$*:token=\${NODE_AUTH_TOKEN:-}" >> "${log}"\n[[ "$(basename "$PWD")" == "${failIn}" ]] && exit 1\nexit 0\n`,
      { mode: 0o755 }
    );
    try {
      const result = runInRepository(workflowFile, 'checks', 'Install nested packages', files, {
        PATH: `${bin}:${process.env.PATH}`,
        NODE_AUTH_TOKEN: 'test-token',
      });
      const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
      return { ...result, calls: calls.filter(Boolean) };
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  };

  const monorepo = {
    'package.json': '{}',
    'package-lock.json': '{}',
    'lambdas/a/package.json': '{}',
    'lambdas/a/package-lock.json': '{}',
    'lambdas/b/package.json': '{}',
    'lambdas/b/package-lock.json': '{}',
    'node_modules/pkg/package.json': '{}',
    'node_modules/pkg/package-lock.json': '{}',
    'dist/x/package.json': '{}',
    'vendor/y/package.json': '{}',
    '.core-services/z/package.json': '{}',
  };

  test('installs each nested lockfile directory but not the root or excluded directories', () => {
    const result = install(monorepo);

    expect(result.status).toBe(0);
    expect(result.calls).toEqual([
      'a:ci --ignore-scripts:token=test-token',
      'b:ci --ignore-scripts:token=test-token',
    ]);
    expect(result.stdout).toContain('::group::Nested packages: 2 directories');
    expect(result.stdout).toContain('lambdas/a');
  });

  test('succeeds without installing when there are no nested packages', () => {
    const result = install({ 'package.json': '{}', 'package-lock.json': '{}' });

    expect(result.status).toBe(0);
    expect(result.calls).toEqual([]);
  });

  test('warns about and skips a nested package.json without a lockfile, installing the rest', () => {
    const result = install({ ...monorepo, 'tools/c/package.json': '{}' });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      '::warning::Skipping tools/c: it has a package.json but no tracked package-lock.json'
    );
    expect(result.stdout).toContain('::group::Nested packages: 2 directories');
    expect(result.calls).toEqual([
      'a:ci --ignore-scripts:token=test-token',
      'b:ci --ignore-scripts:token=test-token',
    ]);
  });

  test('fails when a nested npm ci fails and stops installing', () => {
    const result = install(monorepo, { failIn: 'a' });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::npm ci failed in lambdas/a');
    expect(result.calls).toHaveLength(1);
  });
});
