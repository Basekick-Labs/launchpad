import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

// Deliberately does NOT use the sveltekit() plugin. Most tests cover pure
// logic — parsers, classifiers, SQL builders — and pulling in SvelteKit would
// require a full `svelte-kit sync` before every run for no benefit.
//
// The trade-off is that `$env/*` and `$app/*` do not resolve here. A test that
// imports a module using them (for example src/lib/server/arcConnection.ts,
// which imports $env/dynamic/private) has to vi.mock() them first;
// src/lib/server/inviteSignupRoutes.test.ts calls route handlers that way.
// Changed pages and routes still need a run through the app.
export default defineConfig({
  resolve: {
    // Mirrors the aliases in tsconfig/svelte.config.js so tests import modules
    // exactly the way the application does.
    alias: {
      $lib: resolve(__dirname, 'src/lib'),
      $components: resolve(__dirname, 'src/lib/components'),
      $server: resolve(__dirname, 'src/lib/server'),
    },
  },
  test: {
    // Node, not jsdom: nothing here touches the DOM. Component tests would
    // need their own environment and the svelte plugin.
    environment: 'node',
    include: ['src/**/*.{test,spec}.ts'],
    env: {
      // MUST be set here, not in a test file. src/lib/server/db.ts reads this
      // at module evaluation and caches a singleton, and ESM hoists imports —
      // so `process.env.LAUNCHPAD_DB_PATH = ':memory:'` written above an import
      // runs *after* it, and the suite would silently open and write to the
      // developer's real data/launchpad.db.
      LAUNCHPAD_DB_PATH: ':memory:',
    },
  },
});
