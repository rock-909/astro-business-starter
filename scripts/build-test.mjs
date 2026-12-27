import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  astroBuildFlags,
  clearTestBuildRoots,
  writeDerivedSite,
  writeTemplateSite,
} from '../tests/derived-site.mjs';
import { testBuildEnv } from '../tests/site-config.mjs';
const astro = (command, cwd) => {
  const args = [resolve('node_modules/astro/bin/astro.mjs'), command];
  if (command === 'build') args.push(...astroBuildFlags(cwd));
  const result = spawnSync(process.execPath, args, {
    cwd,
    stdio: 'inherit',
    env: {
      ...process.env,
      ...testBuildEnv,
      ASTRO_TELEMETRY_DISABLED: '1',
      WRANGLER_SEND_METRICS: 'false',
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
};
// Clear only the two owned test build roots before staging so a failed or interrupted
// run cannot leave stale template or derived output behind, while preserving any
// unrelated files under `.test-build/`.
clearTestBuildRoots();
const template = writeTemplateSite();
astro('build', template);
const derived = writeDerivedSite();
// `npm run check` covers only the template; the derived copy registers one language and
// an extra page, where types narrow differently.
astro('check', derived);
astro('build', derived);
