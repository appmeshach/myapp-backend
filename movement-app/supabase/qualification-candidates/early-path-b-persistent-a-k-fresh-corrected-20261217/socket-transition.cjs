'use strict';
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { checkTarget, helperOrder } = require('./bindings.cjs');

const snapshot = [
  'IFS= read -r pid < /belt-owned/data/postmaster.pid',
  'case "$pid" in ""|*[!0-9]*) exit 62;; esac',
  'kill -0 "$pid"',
  'printf "%s\\n" "$pid"',
  'sha256sum /belt-owned/vault-root.key',
  'for f in /proc/net/tcp /proc/net/tcp6; do',
  '  [ ! -r "$f" ] || awk \'NR>1 && $4=="0A" {print $2}\' "$f"',
  'done',
].join('\n');

function parseState(output) {
  const [pid, keyLine, ...listeners] = output.toString('utf8').trim().split('\n');
  assert.match(pid, /^[1-9]\d*$/);
  assert.match(keyLine, /^[a-f0-9]{64}  \/belt-owned\/vault-root.key$/);
  for (const value of listeners) assert.match(value, /^[0-9A-F]+:[0-9A-F]{4}$/);
  return { pid, keyHash: keyLine.slice(0, 64), listeners };
}
async function toSocketOnly({ api, receipt, save, signal, sleep = delay }) {
  checkTarget(receipt);
  assert.deepEqual(receipt.helpersRemoved, helperOrder);
  assert.equal(receipt.helperCredentialsRetired, true);
  assert.ok(!receipt.socketTransitionPending && !receipt.socketOnlyVerified);
  const id = receipt.containerId;
  const exec = (script, deadline) => api.exec(id, ['/bin/sh', '-ec', script], deadline);
  const beforeIdentity = await api.ownedTarget(receipt, signal);
  const before = parseState(await exec(snapshot, signal));
  assert.deepEqual(before.listeners, ['0100007F:1538'], 'Listener not exclusively IPv4 loopback:5432');
  await save({ ...receipt, socketTransitionPending: true });
  await exec('kill -USR1 1', signal);
  const expires = performance.now() + 35000;
  while (performance.now() < expires) {
    signal.throwIfAborted();
    // A running supervisor does not imply a listening postmaster. Without the
    // database fields inspect performs only container and mount observations.
    const { systemIdentifier, databaseOid, databaseName, owner, ...physical } = receipt;
    const shape = await api.inspect(id, signal, physical);
    assert.equal(shape?.containerId, id);
    assert.equal(shape?.running, true, 'Supervisor exited during internal restart');
    for (const key of ['containerId', 'containerName', 'imageId', 'storageIdentity', 'token',
      'networkMode', 'mountOptions', 'sharedMounts', 'publishedPorts', 'readOnlyRoot', 'privileged']) {
      assert.ok(Object.hasOwn(beforeIdentity, key) && Object.hasOwn(shape, key), 'Incomplete container observation');
      assert.deepEqual(shape[key], beforeIdentity[key], 'Owned restart boundary changed: ' + key);
    }
    try {
      await api.exec(id, ['/nix/var/nix/profiles/default/bin/pg_isready',
        '--host=/belt-owned/socket', '--dbname=' + receipt.databaseName, '--username=postgres', '--timeout=1'], signal);
    } catch {
      signal.throwIfAborted();
      await sleep(200, undefined, { signal });
      continue;
    }
    const after = parseState(await exec(snapshot, signal));
    assert.ok(after.keyHash === before.keyHash, 'Private Vault key identity changed');
    if (after.pid === before.pid) {
      await sleep(200, undefined, { signal });
      continue;
    }
    const afterIdentity = await api.ownedTarget(receipt, signal);
    for (const key of ['systemIdentifier', 'databaseOid', 'databaseName', 'owner']) {
      assert.ok(Object.hasOwn(receipt, key) && receipt[key] !== undefined);
      assert.equal(afterIdentity[key], receipt[key], 'Owned database identity changed: ' + key);
    }
    const setting = await api.targetQuery(receipt, "SELECT to_json(current_setting('listen_addresses'))", signal);
    assert.equal(setting, '');
    assert.deepEqual(after.listeners, [], 'Unexpected TCP listener after restart');
    const settled = { ...receipt, socketOnlyVerified: true };
    delete settled.socketTransitionPending;
    await save(settled);
    return settled;
  }
  throw new Error('In-container PostgreSQL restart deadline; preserve pending receipt');
}

module.exports = { toSocketOnly, parseState };