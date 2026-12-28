import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      // Astro templates and generated Starlight types live under `site/`;
      // they are typechecked by `npm --prefix site run check` (`astro check`)
      // in .github/workflows/pages.yml. Plain TS/JS modules under `site/`
      // (site/src/**/*.ts, site/astro.config.mjs, site/scripts/**/*.mjs)
      // stay included in the root ESLint pass.
      'site/.astro/**',
      'site/**/*.astro',
      'vitest.config.js',
    ],
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      }],
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
);
