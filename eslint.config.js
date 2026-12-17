/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// For more info, see https://github.com/storybookjs/eslint-plugin-storybook#configuration-flat-config-format
import storybook from 'eslint-plugin-storybook'

import js from '@eslint/js'
import typescript from '@typescript-eslint/eslint-plugin'
import typescriptParser from '@typescript-eslint/parser'
import prettier from 'eslint-config-prettier'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import globals from 'globals'
import { sharedParserOptions, sharedRules } from './shared/eslint/base.js'

const noDefaultReactImport = {
  name: 'react',
  importNames: ['default'],
  message: 'Do not import default React. Use named imports instead.',
}

const frontendRestrictedSyntax = [
  {
    selector: "ExpressionStatement > Literal[value='use client']",
    message: "'use client' is not needed in Vite — remove it.",
  },
  {
    selector: "MemberExpression[object.name='React']",
    message:
      "React namespace access is not allowed. Use direct imports instead (e.g. import { type ReactNode } from 'react').",
  },
  {
    selector: "TSQualifiedName[left.name='React']",
    message:
      "React namespace access in types is not allowed. Use direct imports instead (e.g. import { type ReactNode } from 'react').",
  },
]

/** A dynamic `import()` of the repo-root `admin/`; `no-restricted-imports` sees only static imports. */
const adminDynamicImport = {
  selector: 'ImportExpression[source.value=/(^|\\/)admin(\\/|$)/]',
  message: 'Load admin/ through src/lib/admin-module.ts.',
}

/** Chat deletion goes through `src/chats/delete-chats.ts`, which also clears the chat's cached link previews. */
const chatDeletionImports = ['@/dal', '@/dal/chat-threads'].map((name) => ({
  name,
  importNames: ['deleteChatThread', 'deleteNonProjectChatThreads'],
  message:
    'Delete chats with deleteChat / deleteNonProjectChats from @/chats/delete-chats, which also clear the device cache.',
}))

const adminImportPattern = {
  group: ['**/admin', '**/admin/*'],
  message: 'Load admin/ through src/lib/admin-module.ts.',
}

const bundledModelsPattern = {
  group: ['@shared/defaults/models'],
  message: 'The device lineup is the /config payload; read it from the config store.',
}

export default [
  // Global ignores (object with only `ignores` applies repo-wide). The generated
  // wasm-bindgen glue is a build artifact — never lint it.
  { ignores: ['src/acp/iroh/pkg/**', 'crates/**'] },
  js.configs.recommended,
  prettier,
  {
    files: ['src/**/*.{ts,tsx}', 'admin/**/*.{ts,tsx}'],
    ignores: ['node_modules', 'dist', 'dist-isolation', 'dist-e2e', 'src-tauri', 'thunderbird-*', 'backend'],
    languageOptions: {
      parser: typescriptParser,
      parserOptions: {
        ...sharedParserOptions,
        ecmaFeatures: { jsx: true },
      },
      globals: {
        ...globals.browser,
        ...globals.node,
        React: 'readonly',
        Bun: 'readonly',
        NodeJS: 'readonly',
        RequestInfo: 'readonly',
        RequestInit: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': typescript,
      react,
      'react-hooks': reactHooks,
    },
    settings: {
      react: { version: 'detect' },
    },
    rules: {
      ...sharedRules,

      // React
      'react/react-in-jsx-scope': 'off',
      'react/prop-types': 'off',
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',

      // Frontend-specific restrictions
      'no-restricted-imports': ['error', noDefaultReactImport],
      '@typescript-eslint/no-restricted-imports': ['error', ...chatDeletionImports],
      'no-restricted-syntax': ['error', ...frontendRestrictedSyntax],
    },
  },
  {
    // Licensing boundary: MPL code reaches the UNLICENSED admin/ only through its one lazy loader.
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/lib/admin-module.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [noDefaultReactImport],
          patterns: [adminImportPattern, bundledModelsPattern],
        },
      ],
      'no-restricted-syntax': ['error', ...frontendRestrictedSyntax, adminDynamicImport],
    },
  },
  {
    // The deletion module wraps these DAL calls; DAL and its tests exercise them directly.
    files: ['src/chats/delete-chats.ts', 'src/dal/**', 'src/**/*.test.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-restricted-imports': 'off',
    },
  },
  {
    // The device has no model bundle: its lineup is the `/config` payload. Tests and the eval harness seed from it.
    files: [
      'src/**/*.test.{ts,tsx}',
      'src/**/test-utils/**',
      'src/**/test-utils.ts',
      'src/**/testing-library.ts',
      'src/ai/eval/**',
    ],
    rules: {
      'no-restricted-imports': ['error', { paths: [noDefaultReactImport], patterns: [adminImportPattern] }],
    },
  },
  {
    // Environment-agnostic code shared by frontend and backend. No React or
    // browser assumptions here — just the shared TypeScript conventions.
    files: ['shared/**/*.{ts,tsx}'],
    languageOptions: {
      parser: typescriptParser,
      parserOptions: sharedParserOptions,
      globals: {
        ...globals.node,
        Bun: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': typescript,
    },
    rules: { ...sharedRules, 'no-restricted-syntax': ['error', adminDynamicImport] },
  },
  {
    // Playwright specs and their harness. Node-side test code that also runs
    // browser snippets inside `page.evaluate`, so both global sets apply.
    files: ['e2e/**/*.ts'],
    languageOptions: {
      parser: typescriptParser,
      parserOptions: sharedParserOptions,
      globals: {
        ...globals.node,
        ...globals.browser,
        Bun: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': typescript,
    },
    rules: sharedRules,
  },
  {
    // Repo tooling run under Bun, never bundled. Previously matched no block at
    // all, so `scripts/org-escrow-{decrypt,keygen}.ts` — which handle the org
    // escrow private key — were the only unlinted TypeScript in the repo.
    files: ['scripts/**/*.{ts,mjs,cjs,js}'],
    languageOptions: {
      parser: typescriptParser,
      parserOptions: { ...sharedParserOptions, sourceType: 'module' },
      globals: {
        ...globals.node,
        ...globals.commonjs,
        Bun: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': typescript,
    },
    rules: {
      ...sharedRules,
      // These are CLIs: stdout/stderr IS the interface. `org-escrow-decrypt`
      // writes recovered plaintext to stdout and diagnostics to stderr by
      // contract, and the release/licence scripts report progress the same way.
      'no-console': 'off',
    },
  },
  ...storybook.configs['flat/recommended'],
]
