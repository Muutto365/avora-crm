import * as fs from 'fs';
import * as path from 'path';

import { config } from 'dotenv';
config({
  path: process.env.NODE_ENV === 'test' ? '.env.test' : '.env',
  override: true,
});

// Settings passed to the web client at runtime. Only these keys, and only
// when set: the interface analytics ingest is off unless configured.
const RUNTIME_ENV_KEYS = [
  'INTERFACE_ANALYTICS_URL',
  'INTERFACE_ANALYTICS_SITE_ENV',
] as const;

export const buildFrontRuntimeEnv = (
  env: NodeJS.ProcessEnv,
): Record<string, string> =>
  Object.fromEntries(
    RUNTIME_ENV_KEYS.flatMap((key) => {
      const value = env[key]?.trim();

      return value ? [[key, value]] : [];
    }),
  );

export function generateFrontConfig(): void {
  // A page served by this server can always reach the API on the origin it
  // was loaded from, so the front resolves it from window.location (see
  // packages/twenty-front/src/config). Rewriting clears any value baked into
  // index.html at build time.
  const runtimeEnv = JSON.stringify(buildFrontRuntimeEnv(process.env)).replace(
    /</g,
    '\\u003c',
  );
  const configString = `<!-- BEGIN: Twenty Config -->
    <script id="twenty-env-config">
      window._env_ = ${runtimeEnv};
    </script>
    <!-- END: Twenty Config -->`;

  const distPath = path.join(__dirname, '..', 'front');
  const indexPath = path.join(distPath, 'index.html');

  try {
    let indexContent = fs.readFileSync(indexPath, 'utf8');

    indexContent = indexContent.replace(
      /<!-- BEGIN: Twenty Config -->[\s\S]*?<!-- END: Twenty Config -->/,
      configString,
    );

    fs.writeFileSync(indexPath, indexContent, 'utf8');
  } catch {
    // oxlint-disable-next-line no-console
    console.log(
      'Frontend build not found or not writable, assuming it is served independently',
    );
  }
}
