const fs = require('node:fs');
const path = require('node:path');
const { createRepository, extractRunScript, runScript } = require('./workflow-test-helpers');

const script = extractRunScript(
  'tf_plan_single_root.yml',
  'plan',
  'Detect build artifact directories'
);
const createScript = extractRunScript(
  'tf_plan_single_root.yml',
  'plan',
  'Create build artifact directories'
);
const namesScript = extractRunScript('tf_plan_single_root.yml', 'plan', 'Set artifact names');

const gitignore = 'dist\n.terraform\n';
const placeholder = '.terraform-plan-placeholder';

function modulesJson(...dirs) {
  return JSON.stringify({
    Modules: [
      { Key: '', Source: '', Dir: '.' },
      ...dirs.map(dir => ({ Key: path.basename(dir), Source: dir, Dir: dir })),
    ],
  });
}

function detectAndCheck(files, paths = [], { step = script, env } = {}) {
  const repository = createRepository({ '.gitignore': gitignore, ...files });
  try {
    const result = runScript(step, { cwd: path.join(repository, 'terraform/dev'), env });
    return {
      ...result,
      created: paths.filter(file => fs.existsSync(path.join(repository, file))),
    };
  } finally {
    fs.rmSync(repository, { recursive: true, force: true });
  }
}

describe('tf_plan_single_root Detect build artifact directories', () => {
  test('creates git-ignored directories referenced by the root and nested local modules', () => {
    const result = detectAndCheck(
      {
        'terraform/dev/main.tf': [
          'module "common" { source = "../modules/common" }',
          'output "a" { value = "${path.root}/../../lambdas/a/dist" }',
          'output "cwd" { value = "${path.cwd}/../../lambdas/cwd/dist" }',
        ].join('\n'),
        'terraform/dev/.terraform/modules/modules.json': modulesJson(
          '../modules/common',
          '../modules/common/inner'
        ),
        'terraform/modules/common/main.tf': [
          'module "inner" { source = "./inner" }',
          'module "lambda" {',
          '  source      = "terraform-aws-modules/lambda/aws"',
          '  source_path = "${path.module}/../../../lambdas/b/dist/out-tsc"',
          '}',
        ].join('\n'),
        'terraform/modules/common/inner/main.tf': [
          'locals {',
          '  source_path = [{',
          '    path             = "${path.module}/../../../../lambdas/c/dist"',
          '    npm_requirements = false',
          '  }]',
          '}',
        ].join('\n'),
      },
      ['lambdas/a/dist', 'lambdas/cwd/dist', 'lambdas/b/dist/out-tsc', 'lambdas/c/dist']
    );

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.created).toEqual([
      'lambdas/a/dist',
      'lambdas/cwd/dist',
      'lambdas/b/dist/out-tsc',
      'lambdas/c/dist',
    ]);
    expect(result.stdout).toContain('Creating: [lambdas/b/dist/out-tsc]');
    expect(result.stdout).toContain('Created 4 build artifact directories');
    expect(result.stdout).not.toContain('::');
  });

  test('skips remote modules and, without modules.json, local modules', () => {
    const remote = detectAndCheck(
      {
        'terraform/dev/main.tf': 'module "remote" { source = "example/remote/aws" }\n',
        'terraform/dev/.terraform/modules/modules.json': modulesJson('.terraform/modules/remote'),
        'terraform/dev/.terraform/modules/remote/main.tf':
          'output "x" { value = "${path.module}/dist" }\n',
      },
      ['terraform/dev/.terraform/modules/remote/dist']
    );
    const local = detectAndCheck(
      {
        'terraform/dev/main.tf': 'module "common" { source = "../modules/common" }\n',
        'terraform/modules/common/main.tf':
          'output "x" { value = "${path.module}/../../../lambdas/b/dist" }\n',
      },
      ['lambdas/b/dist']
    );

    for (const result of [remote, local]) {
      expect(result.status).toBe(0);
      expect(result.created).toEqual([]);
      expect(result.stdout).toContain('Created 0 build artifact directories');
      expect(result.stdout).not.toContain('::');
    }
  });

  test.each([
    ['dist/', 'lambdas/a/dist'],
    ['/lambdas/*/dist/', 'lambdas/a/dist'],
    ['**/dist/', 'lambdas/a/dist'],
    ['out-tsc/', 'lambdas/a/dist/out-tsc'],
  ])(
    'creates missing directories that the directory-only pattern %s ignores',
    (pattern, directory) => {
      const result = detectAndCheck(
        {
          '.gitignore': `${pattern}\n.terraform/\n`,
          'terraform/dev/main.tf': `output "x" { value = "\${path.module}/../../${directory}" }\n`,
        },
        [`${directory}/${placeholder}`]
      );

      expect(result.status).toBe(0);
      expect(result.created).toEqual([`${directory}/${placeholder}`]);
      expect(result.stdout).toContain('Created 1 build artifact directories');
      expect(result.stdout).not.toContain('::');
    }
  );

  test.each([['.terraform*'], ['*-placeholder']])(
    'does not create directories when %s ignores only the placeholder inside them',
    pattern => {
      const result = detectAndCheck(
        {
          '.gitignore': `${pattern}\n`,
          'terraform/dev/main.tf': 'output "x" { value = "${path.module}/../../lambdas/a/src" }\n',
        },
        ['lambdas/a/src']
      );

      expect(result.status).toBe(0);
      expect(result.created).toEqual([]);
      expect(result.stdout).toContain(
        "::notice::Not created: lambdas/a/src is missing, but git doesn't ignore it"
      );
    }
  );

  test('puts a placeholder file in each created directory, so archive_file can zip it', () => {
    const result = detectAndCheck(
      {
        'terraform/dev/main.tf': [
          'data "archive_file" "lambda" {',
          '  type        = "zip"',
          '  source_dir  = "${path.module}/../../lambdas/a/dist"',
          '  output_path = "${path.module}/dist/a.zip"',
          '}',
        ].join('\n'),
      },
      [`lambdas/a/dist/${placeholder}`, 'terraform/dev/dist']
    );

    expect(result.status).toBe(0);
    expect(result.created).toEqual([`lambdas/a/dist/${placeholder}`]);
    expect(result.stdout).toContain('Created 1 build artifact directories');
    expect(result.stdout).not.toContain('::');
  });

  test('leaves existing paths, commented lines and fileexists() arguments alone', () => {
    const result = detectAndCheck(
      {
        'lambdas/a/assets/logo.png': 'png',
        'lambdas/a/src/schema/1.sql': 'select 1;',
        'terraform/dev/main.tf': [
          'output "logo" { value = filemd5("${path.module}/../../lambdas/a/assets/logo.png") }',
          'output "sql" { value = "${path.module}/../../lambdas/a/src/schema/${each.value}" }',
          '# output "old" { value = "${path.module}/../../lambdas/old/dist" }',
          '  // output "old" { value = "${path.module}/../../lambdas/old2/dist" }',
          'output "e" { value = fileexists("${path.module}/../../lambdas/a/dist") }',
        ].join('\n'),
      },
      ['lambdas/old/dist', 'lambdas/old2/dist', 'lambdas/a/dist']
    );

    expect(result.status).toBe(0);
    expect(result.created).toEqual([]);
    expect(result.stdout).toBe('Created 0 build artifact directories\n');
  });

  test.each([
    [
      'missing paths that git does not ignore',
      '"${path.module}/../../lambdas/a/build"',
      'lambdas/a/build',
      "::notice::Not created: lambdas/a/build is missing, but git doesn't ignore it",
    ],
    [
      'paths that look like files',
      'filemd5("${path.module}/../../lambdas/a/dist/index.js")',
      'lambdas/a/dist',
      '::warning::Not created: lambdas/a/dist/index.js looks like a file',
    ],
    [
      'paths that depend on other values',
      '"${path.module}/../../lambdas/${var.name}/dist"',
      'lambdas',
      '::notice::Not created: ./../../lambdas/${var.name}/dist depends on other values',
    ],
    [
      'paths outside the repository',
      '"${path.root}/../../../outside/dist"',
      '../outside',
      '::notice::Not created: ./../../../outside/dist is outside the repository',
    ],
  ])('reports and does not create %s', (_case, expression, notCreated, message) => {
    const result = detectAndCheck(
      { 'terraform/dev/main.tf': `output "x" { value = ${expression} }\n` },
      [notCreated]
    );

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.created).toEqual([]);
    expect(result.stdout).toContain(message);
    expect(result.stdout).toContain('Created 0 build artifact directories');
  });

  test.each([
    ['indented', 2],
    ['compact', undefined],
  ])(
    'reads %s .tf.json files, skipping only output_path and fileexists() values',
    (_case, indent) => {
      const result = detectAndCheck(
        {
          'terraform/dev/main.tf.json': JSON.stringify(
            {
              data: {
                archive_file: {
                  lambda: {
                    type: 'zip',
                    source_dir: '${path.module}/../../lambdas/a/dist',
                    output_path: '${path.module}/dist/a.zip',
                  },
                },
              },
              output: {
                md5: { value: '${filemd5("${path.module}/../../lambdas/b/dist/index.js")}' },
                exists: { value: '${fileexists("${path.module}/../../lambdas/c/dist")}' },
              },
            },
            null,
            indent
          ),
        },
        [`lambdas/a/dist/${placeholder}`, 'terraform/dev/dist', 'lambdas/b/dist', 'lambdas/c/dist']
      );

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.created).toEqual([`lambdas/a/dist/${placeholder}`]);
      expect(result.stdout).toContain(
        '::warning::Not created: lambdas/b/dist/index.js looks like a file'
      );
      expect(result.stdout).toContain('Created 1 build artifact directories');
    }
  );

  test.each([
    ['fileexists("${path.module}/../../lambdas/c/dist")'],
    ['fileexists(abspath("${path.module}/../../lambdas/c/dist"))'],
    ['fileexists( pathexpand( trimspace("${path.module}/../../lambdas/c/dist")))'],
  ])('skips only the argument of %s on an HCL line with other references', call => {
    const result = detectAndCheck(
      {
        'terraform/dev/main.tf': `output "x" { value = ${call} ? "" : "\${path.module}/../../lambdas/d/dist" }\n`,
      },
      ['lambdas/c/dist', 'lambdas/d/dist']
    );

    expect(result.status).toBe(0);
    expect(result.created).toEqual(['lambdas/d/dist']);
    expect(result.stdout).toContain('Created 1 build artifact directories');
  });

  test('skips wrapped fileexists() arguments in escaped .tf.json strings', () => {
    const result = detectAndCheck(
      {
        'terraform/dev/main.tf.json': JSON.stringify({
          output: {
            e: { value: '${fileexists(abspath("${path.module}/../../lambdas/c/dist"))}' },
            d: { value: '${path.module}/../../lambdas/d/dist' },
          },
        }),
      },
      ['lambdas/c/dist', 'lambdas/d/dist']
    );

    expect(result.status).toBe(0);
    expect(result.created).toEqual(['lambdas/d/dist']);
  });

  test('creates each directory once when several modules reference it', () => {
    const result = detectAndCheck({
      'terraform/dev/main.tf': [
        'output "a" { value = "${path.module}/../../lambdas/a/dist" }',
        'output "b" { value = "${path.root}/../../lambdas/a/dist" }',
        'output "c" { value = "${path.module}/../../lambdas/a/../a/dist" }',
      ].join('\n'),
    });

    expect(result.status).toBe(0);
    expect(result.stdout.match(/Creating: \[lambdas\/a\/dist\]/g)).toHaveLength(1);
    expect(result.stdout).toContain('Created 1 build artifact directories');
  });
});

describe('tf_plan_single_root Create build artifact directories', () => {
  test('creates the listed directories with a placeholder only when they are empty', () => {
    const result = detectAndCheck(
      {
        'lambdas/built/dist/index.js': 'exports.handler = () => {};',
        'terraform/dev/main.tf': '',
      },
      [
        `lambdas/a/dist/${placeholder}`,
        `lambdas/b/dist/${placeholder}`,
        'lambdas/built/dist/index.js',
        `lambdas/built/dist/${placeholder}`,
      ],
      {
        step: createScript,
        env: {
          BUILD_ARTIFACT_DIRECTORY:
            '../../lambdas/a/dist\r\n\n  ../../lambdas/b/dist  \n../../lambdas/built/dist\n',
        },
      }
    );

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.created).toEqual([
      `lambdas/a/dist/${placeholder}`,
      `lambdas/b/dist/${placeholder}`,
      'lambdas/built/dist/index.js',
    ]);
  });
});

describe('tf_plan_single_root Set artifact names', () => {
  const names = env =>
    runScript(namesScript, {
      env: { TF_ENVIRONMENT: 'dev', WRITE_ARTIFACT: 'true', SUMMARIZE_RISK: 'true', ...env },
    });

  test('keeps the per-environment names when there is no suffix', () => {
    const result = names({ ARTIFACT_SUFFIX: '' });

    expect(result.status).toBe(0);
    expect(result.outputs).toEqual({
      'plan-artifact-name': 'terraform-plan-dev',
      'risk-artifact-name': 'terraform-plan-risk-dev',
    });
  });

  test('appends the suffix and replaces characters artifact names cannot hold', () => {
    const result = names({ ARTIFACT_SUFFIX: 'terraform/dev/static:a*b' });

    expect(result.status).toBe(0);
    expect(result.outputs).toEqual({
      'plan-artifact-name': 'terraform-plan-dev-terraform-dev-static-a-b',
      'risk-artifact-name': 'terraform-plan-risk-dev-terraform-dev-static-a-b',
    });
  });

  test('sets only the names for the artifacts the caller asked for', () => {
    expect(names({ ARTIFACT_SUFFIX: 'static', WRITE_ARTIFACT: 'false' }).outputs).toEqual({
      'risk-artifact-name': 'terraform-plan-risk-dev-static',
    });
    expect(names({ ARTIFACT_SUFFIX: 'static', SUMMARIZE_RISK: 'false' }).outputs).toEqual({
      'plan-artifact-name': 'terraform-plan-dev-static',
    });
  });
});
