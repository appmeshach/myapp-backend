export type PoolConnection = {
  queryObject(sql: string, args?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(): void;
};

export type ExactQuoteBinding = {
  invitationId: string; quoteId: string; quoteVersion: number; policyVersion: 'belt_pricing_v0_4';
  currency: 'NGN'; amountMinor: string; createdAt: string; expiresAt: string;
  approvalId: string; classifierName: 'belt_exact_fixture_corridor'; classifierVersion: '1';
  classifierBuildSha256: string; datasetVersion: string; datasetSha256: string; scope: 'isolated_fixture';
  matchId: string; matchVersion: number; routeId: string; routeVersion: number;
  geographyId: string; geographyVersion: number;
};

export type BeltB2Producer = {
  readonly producerLogin: 'belt_b2_fixture_test';
  publishForInvitation(invitationId: string, actorId: string, signal: AbortSignal): Promise<ExactQuoteBinding>;
};
