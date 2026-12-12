// Lint rules encode the conventions in docs/conventions/. When a rule here and a doc disagree,
// fix one of them in the same change. To change a rule, explain why in the PR (or an ADR).
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const TEST_FILES = ['**/*.test.ts', '**/test/**/*.ts'];

/** Product code: deployable apps, the core, and language adapters. */
const PRODUCT_CODE = ['apps/**/*.ts', 'packages/**/*.ts', 'adapters/**/*.ts'];

/** Analysis code must be deterministic: no ambient clock, randomness, env, or locale. */
const ANALYSIS_CODE = ['packages/**/*.ts', 'adapters/**/*.ts'];

/** The only packages allowed to talk to the network (ARCHITECTURE §14.1). */
const NETWORK_PACKAGES = ['packages/github/**', 'packages/fetch/**'];

const DEEP_IMPORT_PATTERN = {
  group: ['@kawal/*/*'],
  message: 'Import other packages through their entry point (`@kawal/<name>`), never their files.',
};

// Banning the default import forces named imports (`import { createHash } from 'node:crypto'`),
// so randomness can't slip in through `crypto.randomBytes` on a default or namespace import.
const RANDOMNESS_IMPORTS = ['node:crypto', 'crypto'].map((name) => ({
  name,
  importNames: [
    'default',
    'randomUUID',
    'randomBytes',
    'randomInt',
    'randomFill',
    'randomFillSync',
    'getRandomValues',
  ],
  message:
    'Randomness breaks determinism: import crypto functions by name (e.g. createHash) and inject an ID or nonce generator.',
}));

// The OS line ending makes output differ between Windows and Linux. Named imports only, no EOL.
const OS_IMPORTS = ['node:os', 'os'].map((name) => ({
  name,
  importNames: ['default', 'EOL'],
  message:
    'Output must not depend on the operating system: use "\\n" for line endings and import os functions by name.',
}));

const NETWORK_IMPORTS = [
  'node:http',
  'node:https',
  'node:http2',
  'node:net',
  'node:tls',
  'node:dgram',
  'node:dns',
  'http',
  'https',
  'http2',
  'net',
  'tls',
  'dgram',
  'dns',
  'undici',
].map((name) => ({
  name,
  message:
    'No network access in analysis code. Network I/O lives in packages/github, packages/fetch, or apps/ (ARCHITECTURE §14.1).',
}));

const NO_DEFAULT_EXPORT = {
  selector: 'ExportDefaultDeclaration',
  message: 'Use named exports (docs/conventions/typescript.md).',
};

const DETERMINISM_SYNTAX = [
  {
    selector: "NewExpression[callee.name='Date'][arguments.length=0]",
    message: 'Ambient clock breaks determinism. Inject a Clock (docs/conventions/determinism.md).',
  },
  {
    selector: "CallExpression[callee.name='Date']",
    message: 'Date() returns the current time. Inject a Clock (docs/conventions/determinism.md).',
  },
  {
    selector: "CallExpression[callee.property.name='localeCompare']",
    message:
      'localeCompare depends on the machine locale. Use a code-unit comparator (docs/conventions/determinism.md).',
  },
  {
    selector: 'CallExpression[callee.property.name=/^toLocale/]',
    message:
      'toLocale* output depends on the machine locale and time zone. Format explicitly (docs/conventions/determinism.md).',
  },
  {
    selector: "MemberExpression[object.name='Intl']",
    message:
      'Intl depends on the machine locale. Format and compare explicitly (docs/conventions/determinism.md).',
  },
];

const NETWORK_GLOBALS = ['fetch', 'WebSocket', 'EventSource'].map((name) => ({
  name,
  message:
    'No network access in analysis code. Take a fetcher as a parameter; network I/O lives in packages/github, packages/fetch, or apps/ (ARCHITECTURE §14.1).',
}));

const NETWORK_PROPERTIES = [
  {
    object: 'globalThis',
    property: 'fetch',
    message: 'No network access in analysis code. Take a fetcher as a parameter.',
  },
];

const DETERMINISM_PROPERTIES = [
  { object: 'Date', property: 'now', message: 'Inject a Clock instead of reading the wall clock.' },
  { object: 'performance', property: 'now', message: 'Inject a Clock or timer instead.' },
  {
    object: 'Math',
    property: 'random',
    message: 'Randomness breaks determinism. Inject a generator.',
  },
  {
    object: 'crypto',
    property: 'randomUUID',
    message: 'Randomness breaks determinism. Inject an ID generator.',
  },
  {
    object: 'crypto',
    property: 'getRandomValues',
    message: 'Randomness breaks determinism. Inject a generator.',
  },
  ...['randomBytes', 'randomInt', 'randomFill', 'randomFillSync'].map((property) => ({
    object: 'crypto',
    property,
    message: 'Randomness breaks determinism. Inject a generator.',
  })),
  {
    object: 'process',
    property: 'env',
    message: 'Read configuration in apps/ and pass it in. Packages never read the environment.',
  },
  ...['hrtime', 'uptime'].map((property) => ({
    object: 'process',
    property,
    message: 'Ambient clock breaks determinism. Inject a Clock or timer instead.',
  })),
  ...['cwd', 'argv'].map((property) => ({
    object: 'process',
    property,
    message:
      'Output must not depend on how the process was started. Apps resolve paths and arguments and pass them in.',
  })),
];

export default defineConfig([
  globalIgnores([
    'packages/*/src/generated/',
    'fixtures/',
    // Rule examples: deliberately vulnerable sample code for Opengrep's test mode.
    'rules/*/semgrep/',
    'templates/',
    'tools/research/',
    '**/dist/',
    'coverage/',
    '.vitest/',
  ]),

  {
    name: 'kawal/all-files',
    files: ['**/*.{js,mjs,cjs,ts}'],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      curly: ['error', 'all'],
      eqeqeq: ['error', 'always'],
      'no-console': 'error',
      'object-shorthand': 'error',
      'prefer-const': 'error',
    },
  },

  {
    name: 'kawal/scripts-may-print',
    files: ['tools/**/*.mjs'],
    rules: { 'no-console': 'off' },
  },

  {
    name: 'kawal/typescript',
    files: ['**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'separate-type-imports' },
      ],
      '@typescript-eslint/consistent-type-exports': 'error',
      '@typescript-eslint/no-import-type-side-effects': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/require-array-sort-compare': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/naming-convention': [
        'error',
        { selector: 'default', format: ['camelCase'], leadingUnderscore: 'allow' },
        { selector: 'variable', modifiers: ['const'], format: ['camelCase', 'UPPER_CASE'] },
        { selector: 'variable', modifiers: ['destructured'], format: null },
        { selector: 'typeLike', format: ['PascalCase'] },
        {
          selector: 'interface',
          format: ['PascalCase'],
          custom: { regex: '^I[A-Z]', match: false },
        },
        // Property names often mirror external formats (YAML config, JSON Schema, HTTP headers).
        {
          selector: ['objectLiteralProperty', 'typeProperty', 'objectLiteralMethod'],
          format: null,
        },
        { selector: 'import', format: null },
      ],
      'no-restricted-imports': ['error', { patterns: [DEEP_IMPORT_PATTERN] }],
    },
  },

  {
    name: 'kawal/product-code',
    files: PRODUCT_CODE,
    rules: {
      'no-restricted-syntax': ['error', NO_DEFAULT_EXPORT],
    },
  },

  {
    name: 'kawal/analysis-determinism',
    files: ANALYSIS_CODE,
    ignores: TEST_FILES,
    rules: {
      'no-restricted-syntax': ['error', NO_DEFAULT_EXPORT, ...DETERMINISM_SYNTAX],
      'no-restricted-properties': ['error', ...DETERMINISM_PROPERTIES, ...NETWORK_PROPERTIES],
      'no-restricted-globals': ['error', ...NETWORK_GLOBALS],
      'no-restricted-imports': [
        'error',
        {
          patterns: [DEEP_IMPORT_PATTERN],
          paths: [...RANDOMNESS_IMPORTS, ...OS_IMPORTS, ...NETWORK_IMPORTS],
        },
      ],
    },
  },

  {
    // Same rules as analysis code, minus the network bans. The last matching block wins per rule,
    // so each rule here repeats the full list it keeps.
    name: 'kawal/network-packages',
    files: NETWORK_PACKAGES,
    ignores: TEST_FILES,
    rules: {
      'no-restricted-properties': ['error', ...DETERMINISM_PROPERTIES],
      'no-restricted-globals': 'off',
      'no-restricted-imports': [
        'error',
        { patterns: [DEEP_IMPORT_PATTERN], paths: [...RANDOMNESS_IMPORTS, ...OS_IMPORTS] },
      ],
    },
  },

  {
    name: 'kawal/tests',
    files: TEST_FILES,
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
]);
