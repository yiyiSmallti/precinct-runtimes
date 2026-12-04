const fs = require('node:fs');
const path = require('node:path');

const [seed, cache, tree] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(path.join(tree, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(seed, 'utf8'));
const packages = lock.packages;
const dshVersion = manifest.dependencies['@deepseek-ai/dsh'];
if (packages?.['node_modules/@deepseek-ai/dsh']?.version !== dshVersion) {
  throw new Error(`Offline lock must contain @deepseek-ai/dsh@${dshVersion}`);
}
const zod = Object.entries(packages).find(([name, pkg]) =>
  name.endsWith('/zod') && pkg.version === manifest.overrides.zod
)?.[1];
if (!zod) throw new Error(`Offline lock must contain zod@${manifest.overrides.zod}`);

lock.name = manifest.name;
delete lock.version;
packages[''] = { name: manifest.name, dependencies: manifest.dependencies };
packages['node_modules/zod'] = zod;
delete packages['node_modules/pnpm'];
for (const name of Object.keys(packages)) {
  if (name.endsWith('/node_modules/zod')) delete packages[name];
}

// Cache indexes may use a different registry URL than the seed lock.
// npm still verifies the pinned integrity when reading each local tarball.
const tarballs = path.join(path.dirname(tree), 'tarballs');
fs.mkdirSync(tarballs);
for (const [name, pkg] of Object.entries(packages)) {
  if (!name) continue;
  const sri = /^(sha(?:1|256|384|512))-([A-Za-z0-9+/]+=*)$/.exec(pkg.integrity);
  if (!sri) throw new Error(`Offline lock entry has no supported integrity: ${name}`);
  const [, algorithm, digest] = sri;
  const hex = Buffer.from(digest, 'base64').toString('hex');
  const cached = path.join(cache, 'content-v2', algorithm, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
  if (!fs.existsSync(cached)) continue;
  const dest = path.join(tarballs, `${algorithm}-${hex}.tgz`);
  if (!fs.existsSync(dest)) fs.copyFileSync(cached, dest, fs.constants.COPYFILE_FICLONE);
  pkg.resolved = `file:${dest}`;
}
fs.writeFileSync(path.join(tree, 'package-lock.json'), JSON.stringify(lock));
