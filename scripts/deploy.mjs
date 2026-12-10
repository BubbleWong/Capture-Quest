import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const options = process.argv.slice(2);
if (options.some((option) => !['--versioned', '--dry-run'].includes(option))) {
  throw new Error('Usage: npm run deploy -- [--versioned] [--dry-run]');
}
const versioned = options.includes('--versioned');
const dryRun = options.includes('--dry-run');
const status = execFileSync('git', ['status', '--porcelain'], {
  cwd: root, encoding: 'utf8'
});
if (status.trim()) throw new Error('Commit the reviewed source before deployment.');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: root, encoding: 'utf8'
}).trim();
execFileSync(process.execPath, [path.join(root, 'scripts/build-assets.mjs')], {
  cwd: root, stdio: 'inherit'
});
const { version } = JSON.parse(fs.readFileSync(
  path.join(root, 'dist/asset-manifest.json'), 'utf8'
));
const wrangler = path.join(root, 'node_modules/wrangler/bin/wrangler.js');
const config = ['--config', path.join(root, 'cloudflare/wrangler.jsonc')];
const buildOptions = [
  '--var', `ASSET_VERSION:${version}`,
  '--var', `DEPLOYMENT_SHA:${revision}`,
  ...(dryRun ? ['--dry-run'] : [])
];

function runWrangler(args, env = process.env) {
  const result = spawnSync(process.execPath, [wrangler, ...args, ...config], {
    cwd: root, env, stdio: 'inherit'
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function deployVersion() {
  const upload = ['versions', 'upload', '--tag', revision, ...buildOptions];
  if (dryRun) return runWrangler(upload);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-deploy-'));
  try {
    const outputPath = path.join(directory, 'upload.ndjson');
    const status = runWrangler(upload, {
      ...process.env, WRANGLER_OUTPUT_FILE_PATH: outputPath
    });
    if (status !== 0) return status;

    const uploads = fs.readFileSync(outputPath, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line))
      .filter((record) => record.type === 'version-upload');
    const uploaded = uploads[0];
    if (uploads.length !== 1 || uploaded.worker_name !== 'capture-quest' ||
        !/^[0-9a-f-]{36}$/i.test(uploaded.version_id)) {
      throw new Error('Wrangler did not return a Capture Quest version ID.');
    }

    const details = JSON.parse(execFileSync(process.execPath, [
      wrangler, 'versions', 'view', uploaded.version_id, '--json', ...config
    ], { cwd: root, encoding: 'utf8' }));
    const bindings = details.resources?.bindings ?? [];
    if (details.id !== uploaded.version_id || !bindings.some((binding) =>
      binding.name === 'OPENROUTER_API_KEY' && binding.type === 'secret_text'
    )) {
      throw new Error('The uploaded Worker is missing its OpenRouter secret.');
    }

    return runWrangler([
      'versions', 'deploy', `${uploaded.version_id}@100`, '--yes'
    ]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

process.exitCode = versioned
  ? deployVersion()
  : runWrangler(['deploy', ...buildOptions]);
