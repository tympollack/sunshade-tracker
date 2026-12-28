import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';
import { react } from '@digitalcanopy/eslint-config/react';

// SunShade tracker lint composition:
//   eslint-config-next (framework rules) + @digitalcanopy/eslint-config
//   (ecosystem standard: TS strictness, staged react-hooks).
//
// Staged burndown — measured baseline 2026-12-27, first-ever lint pass.
// These rules run at warn while their backlogs burn down; each promotes
// to error at zero. Tracked in STORY-TRK-LINT-BURNDOWN. The lint script
// enforces --max-warnings as a ratchet: the debt can shrink but never
// grow. Counts at measurement time:
//   no-explicit-any 3713 | no-unused-vars 290 | no-empty 51
//   exhaustive-deps 31 | no-useless-assignment 27 | unescaped-entities 23
const stagedBurndown = {
  rules: {
    // 3,713 hits: the workflow taxonomy is dynamic by design, so most of
    // these need real row-type definitions, not hygiene edits.
    '@typescript-eslint/no-explicit-any': 'warn',
    // 290 hits: each site is a judgment call — dead code, latent bug
    // (assigned but never read), or intentional binding.
    '@typescript-eslint/no-unused-vars': [
      'warn',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      },
    ],
    // 51 hits: mostly empty catch blocks needing swallow-or-handle decisions.
    'no-empty': 'warn',
    // 31 hits: dep-array changes alter effect timing — per-site review.
    'react-hooks/exhaustive-deps': 'warn',
    'no-useless-assignment': 'warn',
    'react/no-unescaped-entities': 'warn',
  },
};

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  ...react,
  stagedBurndown,
  globalIgnores(['.next/**', 'out/**', 'build/**', 'next-env.d.ts', 'public/**', 'node_modules/**', 'coverage/**', 'playwright-report/**', 'test-results/**']),
]);
