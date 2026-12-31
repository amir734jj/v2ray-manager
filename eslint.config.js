import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import prettier from 'eslint-config-prettier/flat';
import importPlugin from 'eslint-plugin-import';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

const sharedRules = {
  'linebreak-style': 'off',
  'import/extensions': 'off',
  'import/no-cycle': 'off',
  'import/no-named-as-default': 'off',
  'import/no-named-as-default-member': 'off',
  'import/prefer-default-export': 'off',
  'no-await-in-loop': 'off',
  'no-param-reassign': ['error', { props: false }],
  'no-restricted-syntax': ['error', 'ForInStatement', 'LabeledStatement', 'WithStatement'],
  'no-void': ['error', { allowAsStatement: true }],
  '@typescript-eslint/await-thenable': 'error',
  '@typescript-eslint/default-param-last': 'off',
  '@typescript-eslint/no-use-before-define': [
    'error',
    { functions: false, classes: true, variables: true, typedefs: true },
  ],
  '@typescript-eslint/return-await': 'off',
};

const frontendRules = {
  ...sharedRules,
  'jsx-a11y/label-has-associated-control': ['error', { assert: 'either' }],
  'jsx-a11y/no-noninteractive-tabindex': ['error', { tags: [], roles: ['tabpanel', 'region'] }],
  'new-cap': ['error', { newIsCap: true, capIsNew: false, newIsCapExceptions: ['uPlot'] }],
  'react/jsx-no-bind': [
    'error',
    {
      allowArrowFunctions: true,
      allowFunctions: true,
      allowBind: false,
      ignoreDOMComponents: true,
      ignoreRefs: true,
    },
  ],
  'react/react-in-jsx-scope': 'off',
  'react/jsx-uses-react': 'off',
  'react/prop-types': 'off',
  'react/no-unknown-property': ['error', { ignore: ['class'] }],
};

export default tseslint.config(
  { ignores: ['node_modules/**', 'dist/**', 'gateway/public/**', 'v2ray/**'] },
  { linterOptions: { reportUnusedDisableDirectives: 'off' } },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  importPlugin.flatConfigs.recommended,
  importPlugin.flatConfigs.typescript,
  {
    files: ['gateway/**/*.ts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: rootDir, sourceType: 'module' },
      globals: globals.node,
    },
    settings: {
      'import/resolver': { typescript: { project: './gateway/tsconfig.json' } },
    },
    rules: sharedRules,
  },
  {
    files: ['frontend/**/*.ts', 'frontend/**/*.tsx'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: rootDir,
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
      globals: globals.browser,
    },
    settings: {
      react: { version: '18.3' },
      'import/resolver': { typescript: { project: './frontend/tsconfig.json' } },
    },
    plugins: { react, 'react-hooks': reactHooks, 'jsx-a11y': jsxA11y },
    rules: {
      ...react.configs.flat.recommended.rules,
      ...react.configs.flat['jsx-runtime'].rules,
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      ...jsxA11y.flatConfigs.recommended.rules,
      ...frontendRules,
    },
  },
  {
    files: ['frontend/vite.config.ts'],
    languageOptions: { globals: globals.node },
    rules: { 'import/no-extraneous-dependencies': 'off' },
  },
  prettier,
);
