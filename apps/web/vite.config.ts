import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import { parseDeployment } from '@paygether/checkout';

const root = fileURLToPath(new URL('../../', import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, root, 'PAYGETHER_');
  const file = resolve(root, env.PAYGETHER_DEPLOYMENT_FILE || 'deployments/testnet.json');
  const deployment = parseDeployment(JSON.parse(readFileSync(file, 'utf8')));
  return {
    define: { __PAYGETHER_DEPLOYMENT__: JSON.stringify(deployment) },
    envDir: root,
    server: { fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.local/**'] } },
  };
});
