import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';

// Own flat config with `root` scope: the repo's lint gate must not fall back to a parent config.
const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([
    '.next/**',
    'out/**',
    'build/**',
    'next-env.d.ts',
    'src/lib/schema.d.ts',
    'coverage/**',
    '.check-client/**',
  ]),
]);

export default eslintConfig;
