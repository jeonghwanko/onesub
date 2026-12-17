// Loads the built @onesub/server through both of its entry points and runs a
// code path that needs jose. CI runs this on the oldest Node the package
// declares, because newer versions can require() ES modules and hide a CJS
// bundle that is broken there. Needs built packages/shared and packages/server.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const serverPackage = new URL('../packages/server/package.json', import.meta.url);
const require = createRequire(serverPackage);
const { exports } = require('./package.json');

const entryPoints = {
  require: () => require(exports['.'].require.default),
  import: () => import(new URL(exports['.'].import.default, serverPackage).href),
};

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const receipt = [
  encode({ alg: 'ES256' }),
  encode({
    bundleId: 'com.example.app',
    productId: 'pro_monthly',
    transactionId: '1',
    originalTransactionId: '1',
    purchaseDate: Date.now(),
    expiresDate: Date.now() + 86_400_000,
    type: 'Auto-Renewable Subscription',
    environment: 'Sandbox',
  }),
  'c2ln',
].join('.');

const exportedNames = {};
for (const [kind, load] of Object.entries(entryPoints)) {
  const server = await load();
  server.setLogger({ info() {}, warn() {}, error() {} });
  assert.equal(typeof server.createOneSubMiddleware, 'function');

  const config = { bundleId: 'com.example.app' };
  const decoded = await server.validateAppleReceipt(receipt, { ...config, skipJwsVerification: true });
  assert.equal(decoded?.productId, 'pro_monthly', `${kind}: receipt was not decoded`);
  // The same unsigned receipt must still be refused when verification is on.
  assert.equal(await server.validateAppleReceipt(receipt, config), null, `${kind}: unsigned receipt accepted`);

  exportedNames[kind] = Object.keys(server).filter((name) => name !== 'default').sort();
  console.log(`[server-entry] ${kind} OK on Node ${process.version}`);
}
assert.deepEqual(exportedNames.require, exportedNames.import);
