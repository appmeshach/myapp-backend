import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { Pool } from 'jsr:@db/postgres@0.19.5';
import { createBeltB2Producer, type FixtureClassifier } from './belt-v04-producer-socket.ts';
import { createBeltV04FinancialEdge } from './belt-v04-financial-edge-deno214.ts';
import { createStageCLocalServiceFetch } from '../local-service-fetch.mjs';
import { stageCProducerPoolOptions } from '../socket-pool-options.mjs';
import { acceptanceConnection, rejectIncorrectPassword } from './acceptance-probe.ts';

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (request: Request) => Promise<Response>): unknown;
};

const databaseName = Deno.env.get('BELT_B2_DATABASE_NAME') ?? '';
const password = Deno.env.get('BELT_B2_PRODUCER_PASSWORD') ?? '';
const databaseOid = Deno.env.get('BELT_B2_DATABASE_OID') ?? '';
const logicalUrl = password && databaseName
  ? `postgresql://belt_b2_fixture_test:${encodeURIComponent(password)}@socket-only.invalid/${encodeURIComponent(databaseName)}`
  : '';
const pool = password && databaseName
  ? new Pool(stageCProducerPoolOptions(Deno.env), 1, true)
  : null;
const counts = { publishAttempts: 0, readbacks: 0, lostAcknowledgements: 0, incorrectPasswordRejected: false };
if (pool) {
  const wrong = new Pool({ ...stageCProducerPoolOptions(Deno.env), password: 'intentionally-incorrect-stage-c-password' }, 1, true);
  await rejectIncorrectPassword(wrong);counts.incorrectPasswordRejected=true;
}
const require = createRequire(import.meta.url);
const classifier = require('../../../../functions/_shared/belt-b2-approved-producer.cjs') as FixtureClassifier;
const producer = pool ? createBeltB2Producer({ get(name) {
  return ({
    BELT_B2_PRODUCER_DATABASE_URL: logicalUrl,
    BELT_B2_DATABASE_TRANSPORT: 'unix:/belt-stage-c-socket',
    BELT_B2_APPROVAL_ID: Deno.env.get('BELT_B2_APPROVAL_ID'),
    BELT_B2_DATABASE_NAME: databaseName,
    BELT_B2_DATABASE_OID: databaseOid,
  } as Record<string, string | undefined>)[name];
} }, {
  async connect() {
    const connection = await pool.connect();
    return acceptanceConnection(connection,counts);
  },
}, classifier, value => Buffer.from(value, 'utf8')) : null;

const handler = createBeltV04FinancialEdge(Deno.env, producer, createStageCLocalServiceFetch());
Deno.serve(async request => {
  if (request.method === 'GET' && new URL(request.url).pathname === '/__stage_c_attestation') {
    if (request.headers.get('Authorization') !== 'Bearer ' + Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')) {
      return Response.json({ error: 'unavailable' }, { status: 401 });
    }
    return Response.json(counts, { headers: { 'Cache-Control': 'no-store' } });
  }
  return handler(request);
});
