'use strict';
const assert = require('node:assert/strict');
const { endpoint, helper, helperOrder, images, checkTarget } = require('./bindings.cjs');
const { createHmac } = require('node:crypto');

const jwt = (secret, role, epoch) => {
  const enc = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const message = enc({ alg: 'HS256', typ: 'JWT' })
    + '.' + enc({ role, iss: 'supabase', iat: epoch, exp: epoch + 1800 });
  return message + '.' + createHmac('sha256', secret).update(message).digest('base64url');
};

function helperPlan(kind, target, name, token, password, jwtSecret, epoch) {
  assert.ok(helperOrder.includes(kind));
  checkTarget(target);
  assert.match(name, new RegExp('^belt_b1_[a-f0-9]{24}_' + kind + '$'));
  assert.match(token, /^[a-f0-9]{48}$/);
  assert.match(password, /^[a-f0-9]{48}$/);
  assert.match(jwtSecret, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(epoch) && epoch > 0);
  const config = helper[kind];
  // Exact service-role login. Never send this environment to a report or argv.
  const databaseUrl = 'postgresql://' + config.role + ':' + password
    + '@127.0.0.1:5432/' + target.databaseName + '?sslmode=disable';
  const env = kind === 'storage' ? {
    DATABASE_URL: databaseUrl,
    DB_HOST: '127.0.0.1', DB_PORT: '5432', DB_USER: config.role,
    DB_PASSWORD: password, DB_NAME: target.databaseName,
    DB_INSTALL_ROLES: 'false', DB_MIGRATIONS_FREEZE_AT: '',
    ANON_KEY: jwt(jwtSecret, 'anon', epoch), SERVICE_KEY: jwt(jwtSecret, 'service_role', epoch),
    PGRST_JWT_SECRET: jwtSecret, AUTH_JWT_SECRET: jwtSecret,
    NODE_ENV: 'development', TENANT_ID: 'stub', REGION: 'local', GLOBAL_S3_BUCKET: 'stub',
    STORAGE_S3_REGION: 'local', STORAGE_BACKEND: 'file', FILE_SIZE_LIMIT: '52428800',
    FILE_STORAGE_BACKEND_PATH: '/mnt', STORAGE_FILE_BACKEND_PATH: '/mnt',
    VECTOR_ENABLED: 'false', VECTOR_STORE_MIGRATIONS_ENABLED: 'false',
  } : {
    API_EXTERNAL_URL: 'http://127.0.0.1:9999/auth/v1', GOTRUE_SITE_URL: 'http://127.0.0.1:3000',
    GOTRUE_LOG_LEVEL: 'error', GOTRUE_DB_DRIVER: 'postgres', GOTRUE_DB_NAMESPACE: 'auth',
    GOTRUE_DB_DATABASE_URL: databaseUrl, DATABASE_URL: databaseUrl, GOTRUE_JWT_SECRET: jwtSecret,
  };
  const workingMounts = ['--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=16777216,mode=1777'];
  if (kind === 'storage') workingMounts.push('--tmpfs', '/mnt:rw,nosuid,nodev,noexec,size=16777216,mode=1777');
  const args = ['--host', endpoint, 'create', '--pull=never', '--no-healthcheck', '--name', name,
    // Supply token via key-only Docker env as well, then verify ownership before
    // start. The future lifecycle adapter must keep all projected output private.
    '--network', 'container:' + target.containerId, '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '32',
    '--cpus', '0.5', '--memory', config.memory, '--memory-swap', config.memory,
    ...workingMounts,
    ...[...Object.keys(env), 'BELT_HELPER_OWNERSHIP'].flatMap(key => ['--env', key]),
    '--entrypoint', config.entrypoint, images[kind], ...config.argv];
  return { args, env: { ...env, BELT_HELPER_OWNERSHIP: token } };
}

function hba(database) {
  assert.match(database, /^belt_b1_[a-f0-9]{24}$/);
  return [
    'local all all trust',
    'host ' + database + ' supabase_storage_admin,supabase_auth_admin 127.0.0.1/32 scram-sha-256',
    'host all all 0.0.0.0/0 reject',
    'host all all ::/0 reject',
    '',
  ].join('\n');
}

module.exports = { helperPlan, hba };