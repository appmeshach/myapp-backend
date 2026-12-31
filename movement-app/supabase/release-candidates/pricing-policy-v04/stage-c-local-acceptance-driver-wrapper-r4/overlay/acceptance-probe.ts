export type AcceptanceCounts = { publishAttempts: number; readbacks: number;
  lostAcknowledgements: number; incorrectPasswordRejected: boolean };
type Connection = { queryObject(sql: string, args: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(): void };
export async function rejectIncorrectPassword(pool: { connect(): Promise<Connection>; end(): Promise<void> }) {
  let rejected = false;
  try { const connection = await pool.connect(); connection.release(); }
  catch (error) { rejected = (error as { fields?: { code?: string } }).fields?.code === '28P01'; }
  finally { await pool.end(); }
  if (!rejected) throw new Error('Stage C password authentication gate failed');
}
export function acceptanceConnection(connection: Connection, counts: AcceptanceCounts) {
  return {
    async queryObject(sql: string, args: readonly unknown[] = []) {
      const result = await connection.queryObject(sql, [...args]);
      if (sql.includes('public.read_belt_b2_quote_for_server')) counts.readbacks++;
      if (sql.includes('public.publish_belt_b2_quote_for_server')) {
        counts.publishAttempts++;
        if (counts.lostAcknowledgements === 0) {
          counts.lostAcknowledgements++;
          throw new Error('Stage C injected lost publication acknowledgement');
        }
      }
      return result;
    },
    release: () => connection.release(),
  };
}
