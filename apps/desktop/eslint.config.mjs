import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import angular from 'angular-eslint';
import { fileURLToPath } from 'node:url';

const basePath = fileURLToPath(new URL('../../', import.meta.url));

export default tseslint.config(
  { basePath, ignores: ['**/node_modules/**', '**/dist/**', 'apps/desktop/renderer/**', '**/release/**', '**/.angular/**'] },
  {
    basePath,
    files: ['scripts/desktop-shell.mjs', 'scripts/desktop-engine.mjs', 'scripts/desktop-icons*.mjs', 'scripts/desktop-webauthn*.mjs', 'scripts/desktop-icons-render.cjs', 'scripts/desktop-release.mjs', 'scripts/server-engine.mjs', 'scripts/musl.mjs', 'scripts/browser-host.mjs', 'scripts/desktop-capture/**/*.mjs', 'apps/desktop/test/**/*.cjs', 'apps/desktop/eslint.config.mjs'],
    extends: [eslint.configs.recommended],
    languageOptions: {
      globals: { console: 'readonly', process: 'readonly', URL: 'readonly', fetch: 'readonly', AbortController: 'readonly', AbortSignal: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', performance: 'readonly', Buffer: 'readonly' },
    },
  },
  {
    basePath,
    files: ['scripts/desktop-icons-render.cjs'],
    languageOptions: { globals: { Image: 'readonly', document: 'readonly' } },
  },
  {
    basePath,
    files: ['scripts/desktop-capture/driver.mjs', 'scripts/desktop-capture/input.mjs', 'scripts/desktop-capture/inspection.mjs', 'scripts/desktop-capture/motion.mjs', 'scripts/desktop-capture/scenarios/**/*.mjs'],
    languageOptions: {
      globals: { window: 'readonly', document: 'readonly', requestAnimationFrame: 'readonly', getComputedStyle: 'readonly', matchMedia: 'readonly', innerWidth: 'readonly', innerHeight: 'readonly', location: 'readonly', HTMLInputElement: 'readonly', HTMLTextAreaElement: 'readonly' },
    },
  },
  {
    basePath,
    files: ['apps/desktop/src/**/*.ts', 'packages/shared/src/**/*.ts', 'packages/artefact-preview/src/**/*.ts', 'packages/browser-network/src/**/*.ts', 'packages/browser-inspection/src/**/*.ts', 'packages/browser-agent/src/**/*.ts', 'apps/browser-host/src/**/*.ts', 'apps/renderer/src/**/*.ts', 'apps/renderer/capture/**/*.ts', 'apps/renderer/preview/**/*.ts'],
    extends: [eslint.configs.recommended, ...tseslint.configs.recommended],
  },
  {
    basePath,
    files: ['apps/renderer/src/**/*.ts', 'apps/renderer/capture/**/*.ts', 'apps/renderer/preview/**/*.ts'],
    extends: [...angular.configs.tsRecommended],
    processor: angular.processInlineTemplates,
    rules: {
      '@angular-eslint/component-selector': ['error', { type: 'element', prefix: 'ex', style: 'kebab-case' }],
    },
  },
  {
    basePath,
    files: ['apps/renderer/src/app/ui/button/button.component.ts', 'apps/renderer/src/app/ui/dropdown/dropdown-item.component.ts'],
    // Button primitives enhance native controls so forms and disabled semantics remain native.
    rules: { '@angular-eslint/component-selector': ['error', { type: 'attribute', prefix: 'ex', style: 'camelCase' }] },
  },
  {
    basePath,
    files: ['apps/renderer/src/**/*.html', 'apps/renderer/capture/**/*.html', 'apps/renderer/preview/**/*.html'],
    extends: [...angular.configs.templateRecommended, ...angular.configs.templateAccessibility],
  },
);
