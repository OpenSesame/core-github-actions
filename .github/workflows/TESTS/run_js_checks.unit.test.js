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

  test('installs a directory whose name starts with a hyphen', () => {
    const result = install({
      'package.json': '{}',
      '-pkg/package.json': '{}',
      '-pkg/package-lock.json': '{}',
    });

    expect(result.status).toBe(0);
    expect(result.calls).toEqual(['-pkg:ci --ignore-scripts:token=test-token']);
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

  test('fails instead of installing at the root when a listed directory is gone', () => {
    const { createRepository, extractRunScript, runScript } = require('./workflow-test-helpers');
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-npm-'));
    fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/bash\necho "ran:$PWD"\n', { mode: 0o755 });
    const repository = createRepository({
      'package.json': '{}',
      'lambdas/a/package.json': '{}',
      'lambdas/a/package-lock.json': '{}',
    });
    fs.rmSync(path.join(repository, 'lambdas'), { recursive: true });
    try {
      const result = runScript(
        extractRunScript(workflowFile, 'checks', 'Install nested packages'),
        {
          cwd: repository,
          env: { PATH: `${bin}:${process.env.PATH}` },
        }
      );

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('::error::Installing lambdas/a failed');
      expect(result.stdout).not.toContain('ran:');
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
      fs.rmSync(repository, { recursive: true, force: true });
    }
  });

  test('fails when a nested npm ci fails and stops installing', () => {
    const result = install(monorepo, { failIn: 'a' });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::Installing lambdas/a failed');
    expect(result.calls).toHaveLength(1);
  });
});

describe('run_js_checks lint heap limit', () => {
  const { createRepository, extractRunScript, runScript } = require('./workflow-test-helpers');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const lint = (size, nodeOptions = '') => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-npm-'));
    fs.writeFileSync(
      path.join(bin, 'npm'),
      '#!/bin/bash\necho "ran:$*:options=${NODE_OPTIONS:-}"\n',
      { mode: 0o755 }
    );
    const repository = createRepository({ 'package.json': '{}' });
    try {
      return runScript(extractRunScript(workflowFile, 'checks', 'Lint'), {
        cwd: repository,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          MAX_OLD_SPACE_SIZE: size,
          NODE_OPTIONS: nodeOptions,
        },
      });
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
      fs.rmSync(repository, { recursive: true, force: true });
    }
  };

  test('leaves NODE_OPTIONS alone when the input is empty', () => {
    const result = lint('');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ran:run lint:js:options=\n');
  });

  test('sets the heap limit, keeping existing NODE_OPTIONS', () => {
    expect(lint('8192').stdout).toContain('options=--max-old-space-size=8192\n');
    expect(lint('4096', '--trace-warnings').stdout).toContain(
      'options=--trace-warnings --max-old-space-size=4096\n'
    );
  });

  test.each(['0', '-1', '8g', '08192', '1.5', ' 8192', '8192; echo hi'])(
    'fails without linting for the invalid value %j',
    value => {
      const result = lint(value);

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        '::error::node-max-old-space-size must be a positive integer'
      );
      expect(result.stdout).not.toContain('ran:');
    }
  );
});
