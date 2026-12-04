const fs = require('node:fs');
const path = require('node:path');

const [tree, nativeTarget] = process.argv.slice(2);
const modules = path.join(tree, 'node_modules');
const deepseek = path.join(modules, '@deepseek-ai');
const entry = path.join(deepseek, 'dsh/lib/bin.js');
const manifest = JSON.parse(fs.readFileSync(path.join(tree, 'package.json'), 'utf8'));
for (const [name, expected] of Object.entries({ ...manifest.dependencies, ...manifest.overrides })) {
  const pkg = JSON.parse(fs.readFileSync(path.join(modules, name, 'package.json'), 'utf8'));
  if (pkg.version !== expected) throw new Error(`Expected ${name}@${expected}, got ${pkg.version}`);
}
fs.accessSync(entry, fs.constants.R_OK);

const deepseekClient = path.join(deepseek, 'dsh-llm-deepseek/lib/index.js');
const client = fs.readFileSync(deepseekClient, 'utf8');
const userHeader = '"x-deepseek-harness-user-id": this.dependencies.resolveUserId(),';
const occurrences = client.split(userHeader).length - 1;
const patched = client.replace(userHeader, '');
if (occurrences !== 1 || patched.includes('x-deepseek-harness-user-id')) {
  throw new Error(`untelemetry: expected exactly one removable user ID header in ${deepseekClient}`);
}
fs.writeFileSync(deepseekClient, patched);

// The SDK profile does not load these telemetry, feedback or optional features.
for (const name of [
  'dsh-otel', 'dsh-session-telemetry', 'dsh-session-telemetry-otel',
  'dsh-host-product-telemetry-otel', 'dsh-client-product-analytics', 'dsh-command-feedback',
  'dsh-message-feedback', 'dsh-client-ui-message-feedback', 'dsh-session-log-deepseek',
  'dsh-plugin-package-inventory-deepseek', 'dsh-experimental-inspector',
]) {
  fs.rmSync(path.join(deepseek, name), { recursive: true, force: true });
}
for (const [dir, prefix] of [[modules, 'sherpa-onnx-'], [deepseek, 'libreoffice-kit-']]) {
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(prefix)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}
fs.rmSync(path.join(modules, '@opentelemetry'), { recursive: true, force: true });

// npm runs with --ignore-scripts; restore the executable bit normally set by node-pty's postinstall.
if (nativeTarget.startsWith('darwin-')) {
  fs.chmodSync(path.join(modules, 'node-pty', 'prebuilds', nativeTarget, 'spawn-helper'), 0o755);
}

function pruneAndCheck(dir) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name);
    if (item.isDirectory() && path.basename(dir) === 'prebuilds' && item.name !== nativeTarget) {
      fs.rmSync(file, { recursive: true });
      continue;
    }
    if (item.isFile() && (/\.(?:map|d\.[cm]?ts)$/.test(item.name) || /^(?:readme|changelog|history)/i.test(item.name))) {
      fs.rmSync(file);
      continue;
    }
    const relative = path.relative(path.dirname(tree), file);
    if (relative.length > 160) throw new Error(`Archive path exceeds 160 characters: ${relative}`);
    if (item.isDirectory()) pruneAndCheck(file);
    else if (!item.isFile() || fs.statSync(file).nlink !== 1) {
      throw new Error(`Archive contains a non-regular member or hard link: ${relative}`);
    }
  }
}
pruneAndCheck(tree);
