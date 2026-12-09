// @ts-check
/**
 * ESLint flat config: mechanical enforcement of the structural rules from the nodejs-development skill.
 * Existing violations are recorded in scripts/eslint-suppressions.json, so only new violations fail.
 * Run `make lint-prune` after fixing violations to prune the suppressions file.
 */
'use strict';

/** @type {Record<string, unknown>} */
// @ts-expect-error -- eslint-plugin-sort-class-members ships without type declarations.
const sortClassMembers = require('eslint-plugin-sort-class-members');

const MAX_PARAMS = 3;
const MAX_FILE_LINES = 1500;
// Merged camera.js aggregate root (2,009 code lines) + 10%, rounded up to the next 100.
const CAMERA_MAX_FILE_LINES = 2300;
const MAX_COMPLEXITY = 25;
const MAX_LINE_LEN = 120;
const ALLOWED_LITERALS = [-1, 0, 1, 2];

const CLASS_MEMBER_ORDER = [
  '[static-properties]',
  '[properties]',
  '[constructor]',
  '[static-methods]',
  '[getters]',
  '[predicates]',
  '[methods]',
  '[private-methods]',
];

const CLASS_MEMBER_GROUPS = {
  'static-properties': [{type: 'property', static: true, sort: 'none'}],
  properties: [{type: 'property', static: false, sort: 'none'}],
  constructor: [{name: 'constructor', type: 'method', static: false, sort: 'none'}],
  'static-methods': [{type: 'method', static: true, sort: 'none'}],
  getters: [{kind: 'get', type: 'method', static: false, sort: 'none'}],
  predicates: [
    {
      name: '/^(is|has|can|should|matches)(?:[A-Z0-9_].*)?$/',
      type: 'method',
      kind: 'nonAccessor',
      static: false,
      sort: 'none',
    },
  ],
  methods: [{type: 'method', static: false, sort: 'none'}],
  'private-methods': [{name: '/^[#_].+/', type: 'method', static: false, sort: 'none'}],
};

module.exports = [
  {
    files: ['src/**/*.js'],
    ignores: ['src/services/mask-ui/app.js'],
    languageOptions: {ecmaVersion: 2022, sourceType: 'commonjs'},
    plugins: {'sort-class-members': sortClassMembers},
    rules: {
      'max-params': ['error', MAX_PARAMS],
      'max-lines': ['error', {max: MAX_FILE_LINES, skipBlankLines: true, skipComments: true}],
      complexity: ['error', MAX_COMPLEXITY],
      'no-magic-numbers': ['error', {ignore: ALLOWED_LITERALS, ignoreArrayIndexes: true}],
      'max-len': ['error', {code: MAX_LINE_LEN, ignoreUrls: true}],
      'no-use-before-define': ['error', {functions: true, classes: true, variables: true}],
      'sort-class-members/sort-class-members': [
        'error',
        {
          order: CLASS_MEMBER_ORDER,
          groups: CLASS_MEMBER_GROUPS,
          accessorPairPositioning: 'getThenSet',
        },
      ],
    },
  },
  {
    files: ['src/services/mask-ui/app.js'],
    languageOptions: {ecmaVersion: 2022, sourceType: 'script'},
    rules: {
      'max-len': ['error', {code: MAX_LINE_LEN, ignoreUrls: true}],
      'no-use-before-define': ['error', {functions: true, classes: true, variables: true}],
    },
  },
  {
    files: ['src/domain/camera.js'],
    rules: {
      'max-lines': ['error', {max: CAMERA_MAX_FILE_LINES, skipBlankLines: true, skipComments: true}],
    },
  },
  {
    files: ['scripts/**/*.js', 'test/**/*.js'],
    languageOptions: {ecmaVersion: 2022, sourceType: 'commonjs'},
    rules: {
      'max-len': ['error', {code: MAX_LINE_LEN, ignoreUrls: true}],
    },
  },
];
