import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyService, serviceImages } from './service-graph.mjs';

export function createServiceExecutor({ production, target, plan, suffix, inventory, persist, admission, serviceKey }) {
  const owned = { networkId: null, services: [] };
  const capture = (args, signal, milliseconds = 5000) => production.api.capture(args, signal, { milliseconds, maxBytes: 32768 });
  async function inspectNetwork(signal) {
    const rows = JSON.parse(await capture(['network', 'inspect', owned.networkId], signal));
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.Id, owned.networkId); assert.equal(row.Name, plan.network);
    assert.equal(row.Internal, true); assert.equal(row.Driver, 'bridge');
    assert.equal(row.Labels['org.belt.stage-c'], suffix);
    assert.deepEqual(Object.keys(row.Containers ?? {}).sort(), owned.services.filter(x => x.running).map(x => x.id).sort());
  }
  async function inspectService(bound, signal) {
    const rows = JSON.parse(await capture(['inspect', '--type', 'container', bound.id], signal));
    assert.equal(rows.length, 1);
    assert.equal(verifyService(rows[0], bound.plan, { volumeName: target.volumeName,
      network: plan.network, networkId: owned.networkId, suffix }), bound.id);
    assert.equal(rows[0].State.Running, bound.running);
    assert.equal(rows[0].State.OOMKilled, false);
    return rows[0];
  }
  async function mutate(operation, args, signal, expected) {
    signal.throwIfAborted();
    assert.equal(production.processes.settled(), true);
    assert.deepEqual(production.processes.uncertain(), []);
    await inventory(target, owned, signal);
    await production.adapter.api.ownedTarget(target, signal);
    await persist({ stage: 'services', operation, status: 'mutation_pending', owned });
    const ack = (await capture(args, signal, 15000)).trim();
    if (expected) assert.equal(ack, expected, 'Uncertain service mutation acknowledgement');
    else assert.match(ack, /^[a-f0-9]{64}$/);
    return ack;
  }
  async function start(signal) {
    admission('services');
    for (const image of [serviceImages.auth, serviceImages.postgrest, serviceImages.edge]) {
      const rows = JSON.parse(await capture(['image', 'inspect', image], signal));
      assert.equal(rows.length, 1); assert.equal(rows[0].Id, image);
      assert.equal(rows[0].Os, 'linux'); assert.equal(rows[0].Architecture, 'amd64');
      assert.deepEqual(rows[0].Config.Volumes ?? {}, {});
    }
    const existing = (await capture(['network', 'ls', '--format', '{{.Name}}'], signal)).split(/\r?\n/);
    assert.ok(!existing.includes(plan.network));
    owned.networkId = await mutate('create-network', plan.networkArgs, signal);
    await inspectNetwork(signal);
    await persist({ stage: 'services', status: 'network_created', owned });
    for (const service of plan.services) {
      admission('database');
      const bound = { id: await mutate('create-' + service.kind, service.args, signal), plan: service, running: false };
      owned.services.push(bound);
      await inspectService(bound, signal);
      await persist({ stage: 'services', status: 'created', kind: service.kind, owned });
      await mutate('start-' + service.kind, ['start', bound.id], signal, bound.id);
      bound.running = true;
      await inspectService(bound, signal);
      await inspectNetwork(signal);
      await persist({ stage: 'services', status: 'started', kind: service.kind, owned });
    }
    const end = performance.now() + 60000;
    while (true) {
      signal.throwIfAborted();
      let ready = true;
      for (const service of owned.services) {
        await inspectService(service, signal);
        const endpoint = service.plan.kind === 'auth' ? '/health' : service.plan.kind === 'edge' ? '/__stage_c_attestation' : '/';
        try {
          const response = await fetch(`http://127.0.0.1:${service.plan.port}${endpoint}`, {
            redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
            headers: service.plan.kind === 'edge' ? { Authorization: 'Bearer ' + serviceKey } : {},
          });
          ready &&= response.status === 200;
          await response.body?.cancel();
        } catch { signal.throwIfAborted(); ready = false; }
      }
      if (ready) break;
      assert.ok(performance.now() < end, 'Stage C service readiness deadline');
      await delay(200, undefined, { signal });
    }
    await inventory(target, owned, signal);
    return owned;
  }
  async function remove(signal, deadlineAt) {
    const guard = () => { signal.throwIfAborted(); assert.ok(performance.now() < deadlineAt); };
    for (const service of [...owned.services].reverse()) {
      guard(); await inspectService(service, signal);
      await inspectNetwork(signal);
      await mutate('stop-' + service.plan.kind, ['stop', '--time', '2', service.id], signal, service.id);
      service.running = false;
      await inspectService(service, signal);
      guard();
      await mutate('remove-' + service.plan.kind, ['rm', service.id], signal, service.id);
      assert.equal(await production.api.rawInspect(service.id, signal), null);
      owned.services.splice(owned.services.indexOf(service), 1);
      await persist({ stage: 'services', status: 'removed', kind: service.plan.kind, owned });
    }
    guard(); await inspectNetwork(signal);
    await mutate('remove-network', ['network', 'rm', owned.networkId], signal, owned.networkId);
    owned.networkId = null;
    await inventory(target, owned, signal);
    guard();
  }
  return { start, remove, owned, inspectService, inspectNetwork };
}
