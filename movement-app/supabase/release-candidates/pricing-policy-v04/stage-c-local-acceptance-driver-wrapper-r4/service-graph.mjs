import assert from 'node:assert/strict';
import path from 'node:path';

export const serviceImages = Object.freeze({
  database: 'sha256:0450166354dc9c1d25f0322ac8b580774d4fb0184d2b087f6e4fe9499c66cf53',
  auth: 'sha256:1736a63078f5922b198c4cbe50f80ab9a2d3b54fe8b7b6cfb2e9dc5dbbc12c6b',
  postgrest: 'sha256:d155c6718ed9a9f990d159a2ab7c0a3f16944dbb6d0a0344557421042acfe0df',
  edge: 'sha256:645d0e45446181f3e9d87efeef637b494615f32365befff00e2d2b0fe8535fef',
});
export const resourceFloorsMiB = Object.freeze({ provision: 1920, storage: 1920, auth: 1728,
  database: 1536, services: 2240, disk: 5120 });
const limits = { auth: 192, postgrest: 128, edge: 384 };
export const servicePorts = Object.freeze({ auth: 55431, postgrest: 55434, edge: 55433 });
export const serviceOrigins = Object.freeze(Object.fromEntries(Object.entries(servicePorts)
  .map(([kind, port]) => [kind, `http://127.0.0.1:${port}`])));
export function servicePortAdmissionScript() {
  return "$ErrorActionPreference='Stop'; $rows=@(Get-NetTCPConnection -State Listen | Where-Object {$_.LocalPort -in @("+
    Object.values(servicePorts).join(',')+")}); [Console]::Write($rows.Count)";
}
export function confirmServicePortAdmission(stdout) {
  assert.equal(stdout.toString(), '0', 'Stage C service port occupied');
}
const ports = servicePorts;
const targetPorts = { auth: 9999, postgrest: 3000, edge: 9000 };
export function admitStageC({ ramMiB, diskMiB }, stage) {
  assert.ok(Object.hasOwn(resourceFloorsMiB, stage) && stage !== 'disk');
  assert.ok(Number.isFinite(ramMiB) && ramMiB >= resourceFloorsMiB[stage], 'Stage C RAM admission HOLD');
  assert.ok(Number.isFinite(diskMiB) && diskMiB >= resourceFloorsMiB.disk, 'Stage C backing disk admission HOLD');
}
export function servicePlan({ suffix, target, sourceDirectory, environmentFiles }) {
  assert.match(suffix, /^[a-f0-9]{24}$/);
  assert.match(target.containerId, /^[a-f0-9]{64}$/);
  assert.match(target.volumeName, /^belt_b1_data_[a-f0-9]{24}$/);
  assert.match(target.databaseName, /^belt_b1_[a-f0-9]{24}$/);
  assert.equal(target.imageId, serviceImages.database);
  assert.ok(path.win32.isAbsolute(sourceDirectory) && !sourceDirectory.includes(','));
  const network = 'belt_stage_c_' + suffix;
  return { network, networkArgs: ['network', 'create', '--internal', '--label', 'org.belt.stage-c=' + suffix, network],
    services: ['auth', 'postgrest', 'edge'].map(kind => {
      const file = environmentFiles[kind];
      assert.ok(path.win32.isAbsolute(file) && !file.includes(','));
      const name = network + '_' + kind;
      const args = ['create', '--pull=never', '--name', name, '--label', 'org.belt.stage-c=' + suffix,
        '--network', network, '--network-alias', 'belt-stage-c-' + kind,
        '--user', '10001:10001', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
        '--read-only', '--memory', limits[kind] + 'm', '--memory-swap', limits[kind] + 'm',
        '--cpus', '0.5', '--pids-limit', '64', '--restart', 'no',
        '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,uid=10001,gid=10001,mode=700',
        '--publish', `127.0.0.1:${ports[kind]}:${targetPorts[kind]}`,
        '--mount', `type=volume,src=${target.volumeName},dst=/belt-stage-c-socket,volume-subpath=socket,readonly`,
        '--env-file', file];
      if (kind === 'edge') args.push('--mount', `type=bind,src=${sourceDirectory},dst=/stage-c,readonly`,
        '--entrypoint', '/usr/local/bin/edge-runtime');
      args.push(serviceImages[kind]);
      if (kind === 'edge') args.push('start', '--main-service',
        '/stage-c/supabase/release-candidates/pricing-policy-v04/stage-c-local-acceptance-driver-wrapper-r4/overlay',
        '--import-map', '/stage-c/import-map.json', '--port', '9000');
      return { kind, name, image: serviceImages[kind], port: ports[kind], memoryMiB: limits[kind], args };
    }) };
}

export function verifyService(row, plan, { volumeName, network, networkId, suffix }) {
  assert.equal(row.Id.length, 64); assert.match(row.Id, /^[a-f0-9]{64}$/);
  assert.equal(row.Image, plan.image);
  assert.equal(row.Name, '/' + plan.name);
  assert.equal(row.Config.User, '10001:10001');
  assert.equal(row.Config.Labels['org.belt.stage-c'], suffix);
  const h = row.HostConfig;
  assert.equal(h.ReadonlyRootfs, true);
  assert.deepEqual(h.CapAdd ?? [], []);
  assert.deepEqual(h.CapDrop, ['ALL']);
  assert.ok(h.SecurityOpt.includes('no-new-privileges:true'));
  assert.equal(h.Privileged, false);
  assert.equal(h.Memory, plan.memoryMiB * 1048576);
  assert.equal(h.MemorySwap, h.Memory);
  assert.equal(h.NanoCpus, 500000000);
  assert.equal(h.PidsLimit, 64);
  assert.equal(h.RestartPolicy.Name, 'no');
  assert.deepEqual(row.ExecIDs ?? [], []);
  assert.deepEqual(Object.keys(row.NetworkSettings.Networks), [network]);
  assert.equal(h.NetworkMode, network);
  const observedNetwork = row.NetworkSettings.Networks[network].NetworkID;
  if (row.State.Running || observedNetwork) assert.equal(observedNetwork, networkId);
  assert.deepEqual(h.PortBindings, { [targetPorts[plan.kind] + '/tcp']: [
    { HostIp: '127.0.0.1', HostPort: String(plan.port) },
  ] });
  const mount = h.Mounts.filter(m => m.Type === 'volume');
  assert.equal(mount.length, 1);
  assert.equal(mount[0].Source, volumeName);
  assert.equal(mount[0].Target, '/belt-stage-c-socket');
  assert.equal(mount[0].ReadOnly, true);
  assert.equal(mount[0].VolumeOptions.Subpath, 'socket');
  assert.equal(row.Mounts.filter(m => m.Type === 'volume').length, 1);
  return row.Id;
}
