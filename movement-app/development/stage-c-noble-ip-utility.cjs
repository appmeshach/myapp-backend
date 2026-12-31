'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const strict = require('./stage-c-host-utility-diagnostics.cjs');

const ip = '/usr/sbin/ip';
const target = '/usr/bin/ip';
// Derived from the Ubuntu Noble amd64 package archives. These pins authorize
// the alias branch only. Other helpers still use the reviewed R2 verifier.
const packageDigests = Object.freeze([
  '5edd8d90a46b646a80f92c6a5337f69a05720b054cd371969da4aa8be699a854',
  'ea200fcc3a7bf723a8e0e2a21ceb3805324812fef36f6ba0552362a9a9e65f92',
]);

function type(stat) {
  if (!stat) return 'unavailable';
  if (stat.isSymbolicLink()) return 'symlink';
  if (stat.isDirectory()) return 'directory';
  return stat.isFile() ? 'regular' : 'other';
}

function same(before, after) {
  return ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs']
    .every(field => before[field] === after[field]);
}

function ipFailure(condition, stat) {
  const error = new Error('host_utility_security');
  error.assertion = ['root_owner', 'write_restriction'].includes(condition)
    ? 'host_utility_owner_mode' : 'host_utility_' + condition;
  error.utility = strict.sanitizeUtility({
    expectedPath: ip,
    actualFileType: type(stat),
    uid: stat?.uid ?? null,
    mode: stat ? (stat.mode & 0o7777).toString(8).padStart(4, '0') : null,
    failedCondition: condition,
  });
  return error;
}

function observeAlias(io, link, approvedDigests) {
  let observed = link;
  let condition = 'ancestor_trust';
  let fd;
  const requireCondition = ok => {
    if (!ok) throw ipFailure(condition, observed);
  };
  try {
    const parents = ['/', '/usr', '/usr/sbin', '/usr/bin'].map(directory => {
      const stat = io.lstatSync(directory);
      requireCondition(!stat.isSymbolicLink() && stat.isDirectory() &&
        stat.uid === 0 && !(stat.mode & 0o022) && io.realpathSync(directory) === directory);
      return [directory, stat];
    });

    // Follow only the two literal package entries, never arbitrary realpath
    // results. Symlink mode bits do not describe either destination.
    condition = 'root_owner';
    requireCondition(link.uid === 0);
    condition = 'no_symlink';
    requireCondition(io.readlinkSync(ip) === '/bin/ip');
    condition = 'ancestor_trust';
    const bin = io.lstatSync('/bin');
    requireCondition(bin.isSymbolicLink() && bin.uid === 0 && io.readlinkSync('/bin') === 'usr/bin');

    condition = 'readable';
    observed = null;
    const stat = io.lstatSync(target);
    observed = stat;
    condition = 'no_symlink';
    requireCondition(!stat.isSymbolicLink());
    condition = 'regular_file';
    requireCondition(stat.isFile() && stat.nlink === 1 && !!(stat.mode & 0o100));
    condition = 'root_owner';
    requireCondition(stat.uid === 0);
    condition = 'write_restriction';
    requireCondition(!(stat.mode & 0o022));

    condition = 'readable';
    if (io === fs) requireCondition(Number.isInteger(fs.constants.O_NOFOLLOW));
    fd = io.openSync(target, fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    condition = 'file_identity';
    requireCondition(same(stat, io.fstatSync(fd)));
    condition = 'readable';
    const digest = crypto.createHash('sha256').update(io.readFileSync(fd)).digest('hex');

    condition = 'file_identity';
    requireCondition(same(stat, io.fstatSync(fd)) && same(stat, io.lstatSync(target)));
    observed = link;
    requireCondition(same(link, io.lstatSync(ip)) && io.readlinkSync(ip) === '/bin/ip');
    condition = 'ancestor_trust';
    requireCondition(same(bin, io.lstatSync('/bin')) && io.readlinkSync('/bin') === 'usr/bin');
    for (const [directory, before] of parents) {
      requireCondition(same(before, io.lstatSync(directory)) && io.realpathSync(directory) === directory);
    }
    observed = stat;
    condition = 'digest';
    requireCondition(approvedDigests.includes(digest));
    return { executable: target, digest };
  } catch (error) {
    if (error.utility) throw error;
    throw ipFailure(condition, observed);
  } finally {
    if (fd !== undefined) io.closeSync(fd);
  }
}

function createHostUtilityChecks(io = fs, approvedDigests = packageDigests) {
  if (io === fs && approvedDigests !== packageDigests) throw new Error('host_utility_digest_policy');
  function inspect(file, expected) {
    if (file !== ip) {
      return { executable: file, digest: strict.checkHostUtility(file, expected?.digest, io) };
    }
    let link;
    try { link = io.lstatSync(file); } catch {
      return { executable: file, digest: strict.checkHostUtility(file, expected?.digest, io) };
    }
    // Keep the original regular-file path. A transition between the regular
    // file and alias layouts after admission is always a HOLD.
    const aliased = link.isSymbolicLink();
    const executable = aliased ? target : ip;
    if (expected && expected.executable !== executable) throw ipFailure('file_identity', link);
    const result = aliased
      ? observeAlias(io, link, approvedDigests)
      : { executable, digest: strict.checkHostUtility(file, expected?.digest, io) };
    if (expected && expected.digest !== result.digest) throw ipFailure('digest', link);
    return result;
  }

  return {
    admit: () => Object.fromEntries(strict.paths.map(file => [file, inspect(file)])),
    executableFor: (file, expected) => inspect(file, expected).executable,
  };
}

module.exports = { createHostUtilityChecks };
