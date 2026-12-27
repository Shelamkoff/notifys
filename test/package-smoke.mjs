import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this check with npm run test:package');
const root = fileURLToPath(new URL('../', import.meta.url));
const tsc = createRequire(import.meta.url).resolve('typescript/lib/tsc.js');
const consumer = await mkdtemp(join(tmpdir(), 'notifys-package-'));

try {
    const [pack] = JSON.parse(execFileSync(process.execPath, [
        npm, 'pack', '--json', '--foreground-scripts=false', '--pack-destination', consumer,
    ], {cwd: root, encoding: 'utf8'}));
    const files = pack.files.map(({path}) => path);
    for (const path of ['dist/index.js', 'dist/index.d.ts', 'dist/notify.css', 'LICENSE']) {
        assert.ok(files.includes(path), `${path} is missing from the archive`);
    }
    assert.ok(files.every(path => path.startsWith('dist/') || ['package.json', 'README.md', 'LICENSE'].includes(path)));

    await writeFile(join(consumer, 'package.json'), JSON.stringify({private: true, type: 'module'}));
    execFileSync(process.execPath, [
        npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund', join(consumer, pack.filename),
    ], {cwd: consumer, stdio: 'inherit'});

    await writeFile(join(consumer, 'runtime.mjs'), `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Notification, Notifier, Position} from 'notifys';

assert.equal(typeof Notification, 'function');
assert.equal(typeof Notifier, 'function');
assert.equal(Position.topCenter, 'top-center');
for (const specifier of ['notifys/notify.js', 'notifys/notify.min.js']) {
    assert.equal((await import(specifier)).Notifier, Notifier);
}
const stylesheet = import.meta.resolve('notifys/style.css');
assert.equal(import.meta.resolve('notifys/notify.css'), stylesheet);
assert.match(readFileSync(new URL(stylesheet), 'utf8'), /\\.notify__container/);
const compatibilityStylesheet = import.meta.resolve('notifys/notify.min.css');
assert.match(readFileSync(new URL(compatibilityStylesheet), 'utf8'), /@import ['"]\\.\\/notify\\.css['"]/);
`);
    execFileSync(process.execPath, ['runtime.mjs'], {cwd: consumer, stdio: 'inherit'});
    await copyFile(join(root, 'test/package-consumer.mts'), join(consumer, 'consumer.mts'));
    for (const [module, resolution] of [['NodeNext', 'NodeNext'], ['ESNext', 'Bundler']]) {
        execFileSync(process.execPath, [
            tsc, '--noEmit', '--strict', '--noUncheckedSideEffectImports', '--target', 'ES2022', '--module', module,
            '--moduleResolution', resolution, 'consumer.mts',
        ], {cwd: consumer, stdio: 'inherit'});
    }
    console.log(`Installed ${pack.filename}: ESM, CSS and strict NodeNext/Bundler declarations passed`);
} finally {
    await rm(consumer, {recursive: true, force: true});
}
