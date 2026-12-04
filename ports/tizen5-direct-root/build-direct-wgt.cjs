'use strict';
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const ROOT = '/home/thetime/projects/compatibility-research/tools/vetro-reference';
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

(async () => {
  const out = process.env.OUT || '/tmp/opencode/vetro-direct-signed.wgt';
  const adapter = fs.readFileSync(path.join(__dirname, 'platform.js'));
  const contents = app.collectFiles().filter(file => decodeURIComponent(file.uri) !== 'service/platform.js');
  contents.push({ uri: encodeURIComponent('service/platform.js'), data: adapter });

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
