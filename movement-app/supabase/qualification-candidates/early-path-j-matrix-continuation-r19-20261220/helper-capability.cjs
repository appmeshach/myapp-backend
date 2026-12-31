'use strict';

const assert = require('node:assert/strict');

const node = '/slim-runtime/node/bin/node';
const mountOptions = 'rw,nosuid,nodev,noexec,size=16777216,mode=1777';
const mountPaths = kind => kind === 'storage' ? ['/tmp', '/mnt'] : ['/tmp'];

const storageProbe = String.raw`
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.equal(fs.statSync('/tmp/belt-gate').mode & 0o777, 0o700);
for (const path of ['/tmp', '/mnt']) {
  assert.equal(fs.statfsSync(path).type, 0x01021994);
  assert.equal(fs.statSync(path).mode & 0o7777, 0o1777);
  fs.accessSync(path, fs.constants.W_OK);
}
fs.accessSync('/slim-runtime/bin/prepare', fs.constants.X_OK);
console.log(fs.readlinkSync('/proc/self/ns/net'));
console.log(fs.readdirSync('/sys/class/net').join('\n'));
console.log('ROUTES\n' + fs.readFileSync('/proc/net/route', 'utf8').trimEnd());
console.log('IPV6\n' + fs.readFileSync('/proc/net/ipv6_route', 'utf8').trimEnd());
`;

const shellSample = 'for i in /sys/class/net/*; do printf "%s\\n" "${i##*/}"; done; '
  + 'printf "ROUTES\\n"; cat /proc/net/route; printf "IPV6\\n"; cat /proc/net/ipv6_route';
const donorProbe = 'readlink /proc/self/ns/net; ' + shellSample;
const authProbe = [
  'test -d /tmp/belt-gate && test -w /tmp/belt-gate && test -x "$1"',
  'test "$(/bin/busybox stat -c %a /tmp/belt-gate)" = 700',
  'test "$(/bin/busybox stat -f -c %t /tmp)" = 1021994',
  '/bin/busybox readlink /proc/self/ns/net',
  shellSample.replaceAll('cat /proc', '/bin/busybox cat /proc'),
].join('\n');

function parseNamespace(text) {
  const lines = text.trimEnd().split('\n');
  const inode = lines.shift();
  assert.match(inode, /^net:\[\d+\]$/);
  const start4 = lines.indexOf('ROUTES');
  const start6 = lines.indexOf('IPV6');
  assert.ok(start4 > 0 && start6 > start4 + 1 && /^Iface\b/.test(lines[start4 + 1]),
    'Incomplete namespace route observations');
  const nonlocalRoutes = [];
  for (const row of lines.slice(start4 + 2, start6)) {
    const parts = row.trim().split(/\s+/);
    assert.equal(parts.length, 11, 'Unknown IPv4 route format');
    const [iface, destination, gateway, mask] = [parts[0], parts[1], parts[2], parts[7]];
    assert.ok([destination, gateway, mask].every(value => /^[a-f0-9]{8}$/i.test(value)));
    // procfs stores IPv4 addresses in little-endian order on the pinned amd64 images.
    const fromProc = value => Buffer.from(value, 'hex').readUInt32LE();
    const dest = fromProc(destination);
    const prefixMask = fromProc(mask);
    const hostMask = (~prefixMask) >>> 0;
    if (iface !== 'lo' || fromProc(gateway) !== 0 || (dest >>> 24) !== 127
      || prefixMask < 0xff000000 || (hostMask & (hostMask + 1)) !== 0 || (dest & hostMask) !== 0) {
      nonlocalRoutes.push('ipv4');
    }
  }
  for (const row of lines.slice(start6 + 1)) {
    const parts = row.trim().split(/\s+/);
    assert.equal(parts.length, 10, 'Unknown IPv6 route format');
    const [destination, length, source, sourceLength, nextHop, , , , flags, iface] = parts;
    assert.ok([destination, source, nextHop].every(value => /^[a-f0-9]{32}$/i.test(value)));
    assert.ok([length, sourceLength].every(value => /^[a-f0-9]{2}$/i.test(value) && parseInt(value, 16) <= 128));
    assert.match(flags, /^[a-f0-9]{8}$/i);
    const zero = '0'.repeat(32);
    const loopback = destination === zero.slice(1) + '1' && length === '80';
    const rejectedDefault = destination === zero && length === '00' && (parseInt(flags, 16) & 0x200);
    if (iface !== 'lo' || nextHop !== zero || source !== zero || sourceLength !== '00'
      || (!loopback && !rejectedDefault)) nonlocalRoutes.push('ipv6');
  }
  return { inode, interfaces: lines.slice(0, start4), nonlocalRoutes };
}

module.exports = { node, mountOptions, mountPaths, storageProbe, donorProbe, authProbe, parseNamespace };
