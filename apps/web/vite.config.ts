import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { parseCatalog } from '@paygether/checkout';

const root = new URL('../../', import.meta.url);
const publicFile = new URL('deployments/testnet.json', root);
const localFile = new URL('.local/testnet.json', root);
const readCatalog = (file: URL) => parseCatalog(JSON.parse(readFileSync(file, 'utf8')) as unknown);

export default defineConfig(({ command, isPreview }) => {
  const published = readCatalog(publicFile);
  const local = command === 'serve' && !isPreview && existsSync(localFile) ? readCatalog(localFile).checkouts : [];
  const checkouts = [...local, ...published.checkouts.filter(({ id }) => !local.some((entry) => entry.id === id))];
  return {
    define: { __PAYGETHER_CATALOG__: JSON.stringify({ ...published, checkouts }) },
    envDir: fileURLToPath(root),
    server: { fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.local/**'] } },
  };
});
