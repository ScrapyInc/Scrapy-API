import js from '@eslint/js';
import comments from '@eslint-community/eslint-plugin-eslint-comments';
import { defineConfig, globalIgnores } from 'eslint/config';
import importX, { createNodeResolver } from 'eslint-plugin-import-x';
import security from 'eslint-plugin-security';
import sonarjs from 'eslint-plugin-sonarjs';
import tseslint from 'typescript-eslint';

const explicitTypePredicate = {
  selector: 'TSTypePredicate[asserts=false]',
  message: 'Use inferred type narrowing instead of an explicit type predicate.',
};

const sourceComments = {
  selector: 'Program[comments.length>0]',
  message: 'Comments are forbidden in src/ and scripts/.',
};

const poolQuery = {
  selector: [
    'CallExpression > MemberExpression.callee',
    ':matches([property.name="query"][computed=false], [property.value="query"])',
    ':matches([object.name=/^(pool|.*Pool)$/], ',
    '[object.property.name=/^(pool|db|.*Pool)$/], [object.property.value=/^(pool|db|.*Pool)$/])',
  ].join(''),
  message:
    'Use queryPool for pool queries and client.query for transaction queries.',
};

export default defineConfig(
  globalIgnores([
    '**/dist/',
    '**/.next/',
    '**/.venv/',
    '**/coverage/',
    '**/.agents/',
    'Temp/',
  ]),
  { linterOptions: { noInlineConfig: true } },
  js.configs.recommended,
  {
    files: ['**/*.{tsx,js,jsx,mjs,cjs}'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      'no-empty-function': 'error',
      'no-restricted-syntax': ['error', explicitTypePredicate],
    },
  },
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-assertions': [
        'error',
        { assertionStyle: 'never' },
      ],
      '@typescript-eslint/no-empty-function': 'error',
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          ignoreVoid: false,
          allowForKnownSafeCalls: [
            {
              from: 'package',
              name: ['describe', 'it', 'suite', 'test'],
              package: 'node:test',
            },
          ],
        },
      ],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        {
          allowAny: false,
          allowArray: false,
          allowBoolean: false,
          allowNever: false,
          allowNullish: false,
          allowNumber: true,
          allowRegExp: false,
        },
      ],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      'no-restricted-syntax': ['error', explicitTypePredicate],
    },
  },
  {
    files: [
      '**/src/**/*.{ts,tsx,js,jsx,mjs,cjs}',
      '**/scripts/**/*.{ts,tsx,js,jsx,mjs,cjs}',
    ],
    rules: {
      'no-restricted-syntax': ['error', explicitTypePredicate, sourceComments],
    },
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        explicitTypePredicate,
        sourceComments,
        poolQuery,
      ],
    },
  },
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: {
      '@eslint-community/eslint-comments': comments,
      'import-x': importX,
      security,
      sonarjs,
    },
    settings: {
      'import-x/parsers-next': [
        { parser: tseslint.parser, extensions: ['.ts'] },
      ],
      'import-x/resolver-next': [
        createNodeResolver({ extensionAlias: { '.js': ['.js', '.ts'] } }),
      ],
    },
    rules: {
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-check': true,
          'ts-expect-error': true,
          'ts-ignore': true,
          'ts-nocheck': true,
        },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@eslint-community/eslint-comments/require-description': 'error',
      '@eslint-community/eslint-comments/no-unlimited-disable': 'error',
      'import-x/no-cycle': 'error',
      'import-x/no-duplicates': 'error',
      'security/detect-eval-with-expression': 'error',
      'security/detect-unsafe-regex': 'error',
      'sonarjs/cognitive-complexity': ['warn', 15],
    },
  },
);
