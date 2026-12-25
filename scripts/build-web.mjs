// Builds the web version into dist/ for GitHub Pages:  npm run build:web
// Stops with a clear message if the Supabase settings are missing, instead of publishing a blank page.
import { execSync } from 'node:child_process';
import fs from 'node:fs';

const env = { ...process.env };
if (fs.existsSync('.env')) {
  for (const line of fs.readFileSync('.env', 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !env[m[1]]) env[m[1]] = m[2];
  }
}
const missing = ['EXPO_PUBLIC_SUPABASE_URL', 'EXPO_PUBLIC_SUPABASE_ANON_KEY'].filter((k) => !env[k]);
if (missing.length) {
  console.error(`Missing setting: ${missing.join(', ')}. See "Settings" in README.md.`);
  process.exit(1);
}
execSync('npx expo export --platform web --clear', { stdio: 'inherit', env });
fs.copyFileSync('dist/index.html', 'dist/404.html'); // direct links such as /guest?code=… work
fs.writeFileSync('dist/.nojekyll', ''); // GitHub Pages must serve the _expo folder
