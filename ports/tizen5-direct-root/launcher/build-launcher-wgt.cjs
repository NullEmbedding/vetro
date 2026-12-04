'use strict';
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const ROOT = path.join(__dirname, '..', '..', 'vetro-reference');
const PORT = path.join(__dirname, '..');
const LAUNCHER = __dirname;
const signingRequire = createRequire(path.join(ROOT, 'rooting', 'on-boot-probe', 'package.json'));
const forge = signingRequire('node-forge');
const { Signature } = signingRequire('tizen');
const app = require(path.join(ROOT, 'app', 'build.cjs'));

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error('missing ' + name);
  return value;
}
function p12(file, password) {
  return forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(fs.readFileSync(file).toString('binary')), false, password);
}
function entry(name, file) {
  return { uri: encodeURIComponent(name), data: fs.readFileSync(file) };
}

(async () => {
  const out = process.env.OUT || '/tmp/opencode/vetro-launcher-signed.wgt';
  const skip = new Set([
    'service/platform.js',
    'service/dock.js',
    'native/dock/tvlauncher-dotnet.dll',
    'native/dock/tvlauncher-dotnet.runtimeconfig.json'
  ]);
  const contents = app.collectFiles().filter(file => !skip.has(decodeURIComponent(file.uri)));
  contents.push(entry('service/platform.js', path.join(PORT, 'platform.js')));
  contents.push(entry('service/dock.js', path.join(__dirname, 'dock.js')));
  contents.push(entry('native/dock/tvlauncher-dotnet.dll', path.join(LAUNCHER, 'tvlauncher-dotnet.dll')));
  contents.push(entry('native/dock/tvlauncher-dotnet.runtimeconfig.json', path.join(LAUNCHER, 'tvlauncher-dotnet.runtimeconfig.json')));

  const authored = await new Signature('AuthorSignature', contents).sign(p12(required('AUTHOR_P12'), required('AUTHOR_PW')));
  const signed = await new Signature('DistributorSignature', authored).sign(p12(required('DIST_P12'), required('DIST_PW')));
  fs.writeFileSync(out, app.zip(signed));
  console.log('wrote ' + out + ' (' + fs.statSync(out).size + ' bytes)');
  const names = signed.map(f => decodeURIComponent(f.uri)).filter(n => /signature/i.test(n));
  console.log('signature entries: ' + names.join(', '));
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
