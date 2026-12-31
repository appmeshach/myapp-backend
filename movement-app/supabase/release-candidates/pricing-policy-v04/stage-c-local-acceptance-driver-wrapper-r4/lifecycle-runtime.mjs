import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
const require = createRequire(import.meta.url);
const { operations, stateSql } = require('../b2-qualification.cjs');
const { seedSql } = require('../b2-qualification-cases.cjs');
import { validateFixture } from './lifecycle-sql.mjs';
import { serviceOrigins as origins } from './service-graph.mjs';

const memberMethods = new Set(['accept_my_financial_proposal_as_offerer',
  'accept_my_financial_proposal_as_requester', 'hold_my_movement_funds',
  'get_my_movement_funding_status','get_my_pending_offer_financial_proposal','get_my_financial_proposal']);

export function createLifecycleRuntime({ production, target, signal, members, anonKey }) {
  const ownedLabels=new Map();
  const observedProduction={...production,api:{...production.api,exec(id,args,deadline,options){
    const app=args.find(value=>value.startsWith('PGAPPNAME='))?.slice('PGAPPNAME='.length);
    const role=args.find(value=>value.startsWith('--username='))?.slice('--username='.length);
    if(app&&role)ownedLabels.set(app,role);
    return production.api.exec(id,args,deadline,options);
  }}};
  const ops = operations({ production:observedProduction, target, signal, producer: 'belt_b2_fixture_test', identityCheck: stateSql });
  const sessions = new Map();
  let requests = 0;
  async function request(url, body, token, deadline) {
    deadline.throwIfAborted();
    requests++;
    try {
      const response = await fetch(url, { method: 'POST', redirect: 'error',
        signal: AbortSignal.any([deadline, AbortSignal.timeout(18000)]),
        headers: { 'Content-Type': 'application/json', apikey: anonKey,
          ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body) });
      const declared = Number(response.headers.get('content-length'));
      assert.ok(!declared || declared <= 16384);
      const reader = response.body.getReader(); let size = 0; const chunks = [];
      try {
        while (true) {
          const { done, value } = await reader.read(); if (done) break;
          size += value.length; assert.ok(size <= 16384, 'Stage C HTTP response exceeds bound'); chunks.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      const bytes = Buffer.concat(chunks);
      return { status: response.status, body: JSON.parse(bytes.toString('utf8')) };
    } finally { requests--; }
  }
  async function session(actor, deadline) {
    if (!sessions.has(actor)) {
      const member = members.find(value => value.id === actor);
      assert.ok(member && typeof member.email === 'string' && typeof member.password === 'string'
        && member.password.length >= 32, 'Missing exact synthetic Auth member');
      const response = await request(origins.auth + '/token?grant_type=password',
        { email: member.email, password: member.password }, null, deadline);
      assert.equal(response.status, 200, 'Local Auth login rejected');
      assert.equal(response.body.user.id, actor, 'Local Auth member identity differs');
      assert.equal(typeof response.body.access_token, 'string');
      sessions.set(actor, response.body.access_token);
    }
    return sessions.get(actor);
  }
  return {
    seedFixture:async deadline=>{
      const bytes=await ops.send({sql:seedSql(target,false),role:'supabase_admin',deadline,batch:true});
      const fixture=JSON.parse(bytes.toString('utf8').trim());validateFixture(fixture);
      assert.equal(fixture.build,'e19b6173e6931252f5db16c117d5188ee72eeacf6039a3cdbe7072c5d0097dc4');
      assert.equal(fixture.dataset,'3f0be47afd5a359da8b317aefec48a080c59909f57d23422a11308ee7624b5b6');return fixture;
    },
    query: async (sql, deadline, { batch = false } = {}) => (await ops.send({ sql, role: 'supabase_admin', deadline, batch })).toString('utf8'),
    edgeRequest: async (body, actor, deadline) => request(origins.edge + '/', body,
      await session(actor, deadline), deadline),
    memberRpc: async (method, actor, body, deadline) => {
      assert.ok(memberMethods.has(method), 'Unapproved member RPC');
      return request(origins.postgrest + '/rpc/' + method, body, await session(actor, deadline), deadline);
    },
    race: async ({ holderSql, waiterSql }, deadline) => {
      deadline.throwIfAborted();
      await ops.race({ holder: { sql: holderSql, role: 'supabase_admin' },
        waiter: { sql: waiterSql, role: 'supabase_admin' }, pause: 'SELECT pg_catalog.pg_sleep(5);' });
      deadline.throwIfAborted();
    },
    observeSettled: async deadline => {
      assert.equal(requests, 0, 'Unsettled HTTP request');
      const bounded=AbortSignal.any([deadline,AbortSignal.timeout(3000)]);
      let count;
      do {
      count = await ops.send({ role: 'supabase_admin', deadline:bounded, sql: `SELECT count(*) FROM pg_stat_activity
        WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()
        AND (NOT ((application_name='belt_stage_c_producer' AND usename='belt_b2_fixture_test')
          OR (application_name='belt_stage_c_auth' AND usename='supabase_auth_admin')
          OR (application_name='belt_stage_c_postgrest' AND usename='authenticator'))
          OR state<>'idle' OR xact_start IS NOT NULL
          OR EXISTS(SELECT FROM pg_locks l WHERE l.pid=pg_stat_activity.pid
            AND l.locktype NOT IN ('virtualxid') ));` });
      if(count.toString('utf8').trim()==='0')break;
      await delay(50,undefined,{signal:bounded});
      }while(!bounded.aborted);
      bounded.throwIfAborted();
      assert.equal(count.toString('utf8').trim(), '0', 'Unexpected active database client');
      assert.equal(production.processes.settled(), true);
      assert.deepEqual(production.processes.uncertain(), []);
    },
    settle: async deadline => {
      // A separate control driver/signal survives cancellation of the scenario.
      const control=operations({production:{...production,runId:production.runId+'_settlement'},
        target,signal:deadline,producer:'belt_b2_fixture_test',identityCheck:stateSql});
      const send=sql=>control.send({sql,role:'supabase_admin',deadline});
      const list=async()=>JSON.parse((await send(`SELECT coalesce(json_agg(json_build_object('pid',pid,
        'start',backend_start::text,'app',application_name,'role',usename,'oid',datid::bigint,'local',client_addr IS NULL)),
        '[]'::json) FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend'
        AND pid<>pg_backend_pid();`)).toString('utf8'));
      const rows=await list();
      for(const row of rows.filter(row=>ownedLabels.has(row.app))) {
        assert.equal(row.role,ownedLabels.get(row.app));assert.equal(row.oid,target.databaseOid);assert.equal(row.local,true);
        assert.ok(Number.isSafeInteger(row.pid)&&row.pid>0);assert.match(row.start,/^[0-9 .:+-]+$/);
        assert.match(row.app,/^[a-z0-9_]+$/);assert.match(row.role,/^[a-z0-9_]+$/);
        const ack=(await send(`SELECT pg_terminate_backend(pid,1500) FROM pg_stat_activity WHERE pid=${row.pid}
          AND backend_start='${row.start}'::timestamptz AND datid=${row.oid} AND client_addr IS NULL
          AND application_name='${row.app}' AND usename='${row.role}';`)).toString('utf8').trim();
        assert.equal(ack,'t','Uncertain exact backend settlement acknowledgement');
      }
      assert.ok((await list()).every(row=>!ownedLabels.has(row.app)),'Scenario backend remains');
      assert.equal(production.processes.settled(),true);assert.deepEqual(production.processes.uncertain(),[]);
    },
  };
}

export const stageCLifecycleOrigins = origins;
