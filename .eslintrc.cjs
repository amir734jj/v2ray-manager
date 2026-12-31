const sharedRules = {
  'linebreak-style': 'off',
  'import/extensions': 'off',
  'import/no-cycle': 'off',
  'import/prefer-default-export': 'off',
  'no-await-in-loop': 'off',
  'no-param-reassign': ['error', { props: false }],
  'no-restricted-syntax': ['error', 'ForInStatement', 'LabeledStatement', 'WithStatement'],
  'no-void': ['error', { allowAsStatement: true }],
  '@typescript-eslint/await-thenable': 'error',
  '@typescript-eslint/default-param-last': 'off',
  '@typescript-eslint/no-use-before-define': ['error', { functions: false, classes: true, variables: true, typedefs: true }],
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

module.exports = {
  root: true,
  env: { es2022: true, node: true },
  ignorePatterns: ['node_modules/', 'dist/', 'gateway/public/', 'v2ray/'],
  overrides: [
    {
      files: ['gateway/**/*.ts'],
      extends: ['airbnb-base', 'airbnb-typescript/base', 'prettier'],
      parser: '@typescript-eslint/parser',
      parserOptions: {
        project: './gateway/tsconfig.json',
        tsconfigRootDir: __dirname,
        sourceType: 'module',
      },
      settings: {
        'import/resolver': { typescript: { project: './gateway/tsconfig.json' } },
      },
      rules: sharedRules,
    },
    {
      files: ['frontend/**/*.ts', 'frontend/**/*.tsx'],
      extends: ['airbnb', 'airbnb-typescript', 'airbnb/hooks', 'prettier'],
      parser: '@typescript-eslint/parser',
      parserOptions: {
        project: './frontend/tsconfig.json',
        tsconfigRootDir: __dirname,
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
      settings: {
        react: { version: '18.3' },
        'import/resolver': { typescript: { project: './frontend/tsconfig.json' } },
      },
      rules: frontendRules,
    },
    {
      files: ['frontend/vite.config.ts'],
      rules: {
        'import/no-extraneous-dependencies': 'off',
      },
    },
  ],
};
