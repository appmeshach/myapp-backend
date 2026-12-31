const socketDirectory = '/belt-stage-c-socket';
const producerLogin = 'belt_b2_fixture_test';

export function stageCProducerPoolOptions(env) {
  const user = env.get('BELT_B2_PRODUCER_LOGIN');
  const password = env.get('BELT_B2_PRODUCER_PASSWORD');
  const database = env.get('BELT_B2_DATABASE_NAME');
  if (user !== producerLogin || typeof password !== 'string' || password.length < 32
    || typeof database !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(database)
    || env.get('BELT_B2_DATABASE_TRANSPORT') !== `unix:${socketDirectory}`) {
    throw new Error('Stage C producer socket configuration refused');
  }
  return Object.freeze({
    user,
    password,
    database,
    hostname: socketDirectory,
    host_type: 'socket',
    port: 5432,
    tls: Object.freeze({ enabled: false }),
    applicationName: 'belt_stage_c_producer',
  });
}

export const stageCProducerSocketDirectory = socketDirectory;
