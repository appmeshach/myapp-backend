import type { PoolConnection } from '../../../../functions/_shared/belt-v04-types.ts';
import { isAfterNow, normalizePostgresTimestamp } from '../../../../functions/_shared/belt-v04-timestamp.ts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const producerLogin = 'belt_b2_fixture_test';
const approvedDatasetVersion = 'belt-b2-isolated-corridor-v1';
const approvedDatasetSha256 = '3f0be47afd5a359da8b317aefec48a080c59909f57d23422a11308ee7624b5b6';
const approvedBuildSha256 = 'e19b6173e6931252f5db16c117d5188ee72eeacf6039a3cdbe7072c5d0097dc4';
const approvedSeatPriceMinor = '50000';
const policyVersion = 'belt_pricing_v0_4';

type Environment = { get(name: string): string | undefined };
type Context = {
  invitation_id: string; movement_need_id: string; availability_id: string; requester_id: string;
  offerer_id: string; approval_id: string; match_id: string; match_version: number;
  route_id: string; route_version: number;
};
export type ConfirmedQuote = {
  invitationId: string; quoteId: string; quoteVersion: number; policyVersion: 'belt_pricing_v0_4';
  currency: 'NGN'; amountMinor: string; createdAt: string; expiresAt: string;
  approvalId: string; classifierName: 'belt_exact_fixture_corridor'; classifierVersion: '1';
  classifierBuildSha256: string; datasetVersion: string; datasetSha256: string; scope: 'isolated_fixture';
  matchId: string; matchVersion: number; routeId: string; routeVersion: number;
  geographyId: string; geographyVersion: number;
};
export type FixtureClassifier = {
  publishFixtureQuote(input: { approvalId: string; executeSql(sql: string): Promise<Uint8Array> }): Promise<{
    quote_id: string; quote_version: number; quote_created_at: string; quote_expires_at: string;
  }>;
};
export type ProducerConnection = {
  connect(): Promise<PoolConnection>;
};

function connectionRole(url: string) {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) return null;
  let username: string;
  try { username = decodeURIComponent(parsed.username); } catch { return null; }
  // This URL binds only the server-only credential and database name. The
  // actual Pool is separately constructed with host_type=socket at the fixed
  // private socket mount; no URL host is used for the database connection.
  return username === producerLogin && parsed.password.length > 0
    && parsed.pathname.length > 1 ? parsed : null;
}

function positiveInt(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
}
function parseContext(row: Record<string, unknown> | undefined, invitationId: string, actorId: string, approvalId: string): Context {
  if (!row || row.invitation_id !== invitationId || row.approval_id !== approvalId
    || ![row.invitation_id, row.movement_need_id, row.availability_id, row.requester_id, row.offerer_id,
      row.approval_id, row.match_id, row.route_id].every(value => typeof value === 'string' && uuid.test(value))
    || (actorId !== row.requester_id && actorId !== row.offerer_id)
    || !positiveInt(row.match_version) || !positiveInt(row.route_version)) throw new Error('producer scope mismatch');
  return row as unknown as Context;
}

function parseQuote(row: Record<string, unknown> | undefined, context: Context, approvalId: string): ConfirmedQuote {
  const createdAt = normalizePostgresTimestamp(row?.quote_created_at);
  const expiresAt = normalizePostgresTimestamp(row?.quote_expires_at);
  if (!row || row.invitation_id !== context.invitation_id || row.approval_id !== approvalId
    || row.quote_policy_version !== policyVersion || row.currency !== 'NGN'
    || row.classifier_name !== 'belt_exact_fixture_corridor' || row.classifier_version !== '1'
    || row.classifier_build_sha256 !== approvedBuildSha256
    || row.dataset_version !== approvedDatasetVersion || row.dataset_sha256 !== approvedDatasetSha256
    || row.scope !== 'isolated_fixture' || row.match_id !== context.match_id || row.route_id !== context.route_id
    || ![row.quote_id, row.geography_id].every(value => typeof value === 'string' && uuid.test(value))
    || !positiveInt(row.quote_version) || !positiveInt(row.geography_version)
    || row.match_version !== context.match_version || row.route_version !== context.route_version
    || typeof row.amount_minor !== 'string' || !/^[1-9][0-9]{0,18}$/.test(row.amount_minor)
    || row.amount_minor !== approvedSeatPriceMinor
    || BigInt(row.amount_minor) > 9_223_372_036_854_775_807n
    || !createdAt || !expiresAt || expiresAt.epochMicros <= createdAt.epochMicros
    || !isAfterNow(expiresAt)) throw new Error('quote readback mismatch');
  return {
    invitationId: context.invitation_id, quoteId: row.quote_id as string, quoteVersion: row.quote_version as number,
    policyVersion, currency: 'NGN', amountMinor: row.amount_minor as string, createdAt: createdAt.canonical,
    expiresAt: expiresAt.canonical, approvalId, classifierName: 'belt_exact_fixture_corridor',
    classifierVersion: '1', classifierBuildSha256: approvedBuildSha256,
    datasetVersion: approvedDatasetVersion, datasetSha256: approvedDatasetSha256, scope: 'isolated_fixture',
    matchId: context.match_id, matchVersion: context.match_version, routeId: context.route_id,
    routeVersion: context.route_version, geographyId: row.geography_id as string,
    geographyVersion: row.geography_version as number,
  };
}

function resultRow(rows: Record<string, unknown>[], key: string) {
  if (rows.length !== 1 || !rows[0] || typeof rows[0][key] !== 'object' || rows[0][key] === null) {
    throw new Error('producer result unavailable');
  }
  return rows[0][key] as Record<string, unknown>;
}

function sqlOutput(row: unknown, makeBuffer: (value: string) => Uint8Array) {
  return makeBuffer(`${JSON.stringify(row)}\n`);
}

function approvedPublisherSql(sql: string, approvalId: string) {
  const context = new RegExp(`^SELECT public\\.get_belt_b2_classification_context\\('${approvalId}'::uuid\\);$`);
  if (context.test(sql)) return { sql: 'SELECT public.get_belt_b2_classification_context($1::uuid) AS result', args: [approvalId] };
  const match = sql.match(/^SELECT pg_catalog\.row_to_json\(q\) FROM public\.publish_belt_b2_quote_for_server\('([0-9a-f-]+)'::uuid,'([0-9a-f]{64})','([0-9a-f]{64})','([0-9a-f-]+)'::uuid,([1-9][0-9]*),'([0-9a-f-]+)'::uuid,([1-9][0-9]*),([1-9][0-9]*)::bigint,'(\[\])'::jsonb\) q;$/i);
  if (!match || match[1] !== approvalId || match[2] !== approvedBuildSha256 || match[3] !== approvedDatasetSha256) {
    throw new Error('unapproved publisher statement');
  }
  return {
    sql: `SELECT pg_catalog.row_to_json(q) AS result FROM public.publish_belt_b2_quote_for_server(
      $1::uuid,$2::text,$3::text,$4::uuid,$5::integer,$6::uuid,$7::integer,$8::bigint,$9::jsonb) q`,
    args: [match[1], match[2], match[3], match[4], Number(match[5]), match[6], Number(match[7]), Number(match[8]), match[9]],
  };
}

export function createBeltB2Producer(
  env: Environment, pool: ProducerConnection, classifier: FixtureClassifier,
  makeBuffer: (value: string) => Uint8Array,
) {
  const databaseUrl = env.get('BELT_B2_PRODUCER_DATABASE_URL') ?? '';
  const approvalId = env.get('BELT_B2_APPROVAL_ID') ?? '';
  const expectedDatabaseName = env.get('BELT_B2_DATABASE_NAME') ?? '';
  const expectedDatabaseOid = env.get('BELT_B2_DATABASE_OID') ?? '';
  const expectedTransport = env.get('BELT_B2_DATABASE_TRANSPORT') ?? '';
  const parsed = connectionRole(databaseUrl);
  if (!parsed || !uuid.test(approvalId) || !classifier || typeof classifier.publishFixtureQuote !== 'function'
    || !/^[a-z][a-z0-9_]{0,62}$/.test(expectedDatabaseName)
    || !/^[1-9][0-9]{0,9}$/.test(expectedDatabaseOid)
    || expectedTransport !== 'unix:/belt-stage-c-socket'
    || decodeURIComponent(parsed.pathname.slice(1)) !== expectedDatabaseName) return null;

  async function withConnection<T>(work: (connection: PoolConnection) => Promise<T>) {
    const connection = await pool.connect();
    try {
      await connection.queryObject("SET statement_timeout = '15000ms'");
      await connection.queryObject("SET lock_timeout = '5000ms'");
      await connection.queryObject("SET idle_in_transaction_session_timeout = '18000ms'");
      const identity = await connection.queryObject(`SELECT session_user::text AS session_user,
        current_user::text AS current_user, current_database() AS database_name,
        inet_client_addr() IS NULL AS local_socket,
        (SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()) AS database_oid,
        current_setting('transaction_isolation') AS isolation,
        pg_catalog.pg_has_role(session_user,'belt_b2_producer','USAGE') AS group_usage,
        pg_catalog.pg_has_role(session_user,'belt_b2_producer','SET') AS group_set,
        (SELECT NOT rolcanlogin AND NOT rolinherit AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
          FROM pg_catalog.pg_roles WHERE rolname='belt_b2_producer') AS group_attributes,
        (SELECT count(*)::integer FROM pg_catalog.pg_auth_members m
          WHERE m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user)
            AND m.roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='belt_b2_producer')) AS group_memberships,
        (SELECT m.inherit_option FROM pg_catalog.pg_auth_members m
          WHERE m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user)
            AND m.roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='belt_b2_producer')) AS membership_inherit,
        (SELECT m.set_option FROM pg_catalog.pg_auth_members m
          WHERE m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user)
            AND m.roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='belt_b2_producer')) AS membership_set,
        (SELECT m.admin_option FROM pg_catalog.pg_auth_members m
          WHERE m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=session_user)
            AND m.roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='belt_b2_producer')) AS membership_admin,
        (SELECT rolinherit AND rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
          FROM pg_catalog.pg_roles WHERE rolname=session_user) AS role_attributes`);
      const row = identity.rows[0];
      if (identity.rows.length !== 1 || row?.session_user !== producerLogin || row?.current_user !== producerLogin
        || row?.database_name !== expectedDatabaseName || row?.database_oid !== expectedDatabaseOid
        || row?.local_socket !== true
        || row?.isolation !== 'read committed'
        || row?.group_usage !== true || row?.group_set !== false || row?.group_attributes !== true
        || row?.group_memberships !== 1 || row?.membership_inherit !== true
        || row?.membership_set !== false || row?.membership_admin !== false
        || row?.role_attributes !== true) throw new Error('producer identity rejected');
      return await work(connection);
    } finally {
      connection.release();
    }
  }

  return {
    producerLogin: 'belt_b2_fixture_test' as const,
    async publishForInvitation(invitationId: string, actorId: string, signal: AbortSignal): Promise<ConfirmedQuote> {
      if (!uuid.test(invitationId) || !uuid.test(actorId)) throw new Error('invalid producer request');
      signal.throwIfAborted();
      const context = await withConnection(async connection => {
        const result = await connection.queryObject('SELECT row_to_json(x) AS result FROM public.get_belt_b2_invitation_scope_for_server($1::uuid,$2::uuid,$3::uuid) x',
          [invitationId, actorId, approvalId]);
        return parseContext(resultRow(result.rows, 'result'), invitationId, actorId, approvalId);
      });
      signal.throwIfAborted();

      let publishResult: { quote_id: string; quote_version: number; quote_created_at: string; quote_expires_at: string } | null = null;
      let publicationUncertain = false;
      try {
        publishResult = await withConnection(async connection => {
          const executeSql = async (sql: string) => {
            signal.throwIfAborted();
            const command = approvedPublisherSql(sql, approvalId);
            const result = await connection.queryObject(command.sql, command.args);
            signal.throwIfAborted();
            return sqlOutput(resultRow(result.rows, 'result'), makeBuffer);
          };
          return await classifier.publishFixtureQuote({ approvalId, executeSql });
        });
      } catch {
        // A lost response can follow a committed publisher statement. Never
        // repeat it here; exact server-side readback is the only resolution.
        publicationUncertain = true;
      }
      signal.throwIfAborted();
      const quote = await withConnection(async connection => {
        const result = await connection.queryObject(`SELECT pg_catalog.jsonb_set(
          pg_catalog.to_jsonb(x), '{amount_minor}', pg_catalog.to_jsonb(x.amount_minor::text), true) AS result
          FROM public.read_belt_b2_quote_for_server($1::uuid,$2::uuid,$3::uuid) x`,
          [invitationId, actorId, approvalId]);
        return parseQuote(result.rows.length === 1 ? resultRow(result.rows, 'result') : undefined, context, approvalId);
      });
      if (!publicationUncertain && publishResult
        && (publishResult.quote_id !== quote.quoteId || publishResult.quote_version !== quote.quoteVersion
          || normalizePostgresTimestamp(publishResult.quote_created_at)?.canonical !== quote.createdAt
          || normalizePostgresTimestamp(publishResult.quote_expires_at)?.canonical !== quote.expiresAt)) {
        throw new Error('publisher and committed quote differ');
      }
      signal.throwIfAborted();
      return quote;
    },
  };
}

export const approvedBeltV04ProducerPins = Object.freeze({
  producerLogin, policyVersion, approvedDatasetVersion, approvedDatasetSha256, approvedBuildSha256,
  approvedSeatPriceMinor,
});
