'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { endpoint } = require('./bindings.cjs');
const { hba } = require('./helper-plan.cjs');

const bin = '/nix/var/nix/profiles/default/bin';
const work = '/belt-owned';
const keyWork = `${work}/keyexec`;
const volumeLabel = 'org.belt.b1.volume-token';
const markerFor = receipt => `BELT_VOLUME_V1|${receipt.runId}|${createHash('sha256').update(receipt.volumeToken).digest('hex')}|${receipt.imageId}|100:101`;

function validateVolumeReceipt(receipt) {
  assert.match(receipt.runId, /^[a-f0-9]{24}$/);
  assert.match(receipt.volumeName, /^belt_b1_data_[a-f0-9]{24}$/);
  assert.match(receipt.volumeToken, /^[a-f0-9]{48}$/);
  assert.match(receipt.imageId, /^sha256:[a-f0-9]{64}$/);
  assert.equal(receipt.volumeIdentity, `local:${receipt.volumeName}:${volumeLabel}=${receipt.volumeToken}`);
}

function volumeCreateArguments(receipt) {
  validateVolumeReceipt(receipt);
  return ['--host', endpoint, 'volume', 'create', '--driver', 'local', '--name', receipt.volumeName,
    '--label', `${volumeLabel}=${receipt.volumeToken}`, '--label', `org.belt.b1.run=${receipt.runId}`];
}

function volumeInitializerArguments(receipt, helperName, helperToken) {
  validateVolumeReceipt(receipt);
  assert.match(helperName, /^belt_b1_[a-f0-9]{24}_volume_init$/);
  assert.match(helperToken, /^[a-f0-9]{48}$/);
  const script = [
    'set -eu',
    'belt_capture() { belt_capture_output=$("$@") || return $?; printf "%s" "$belt_capture_output"; }',
    `test -d ${work}`,
    `initial_entries=$(/usr/bin/find ${work} -mindepth 1 -maxdepth 1 -print -quit) || exit 40`,
    'test -z "$initial_entries" || exit 41',
    `printf '%s\\n' '${markerFor(receipt)}' > ${work}/.belt-volume-owner.tmp`,
    `/bin/chmod 400 ${work}/.belt-volume-owner.tmp`,
    `/bin/mv ${work}/.belt-volume-owner.tmp ${work}/.belt-volume-owner`,
    `/bin/chmod 700 ${work}`,
    `root_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${work}) || exit 42`,
    `test "$root_mode" = '0:0:700'`,
    `marker_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${work}/.belt-volume-owner) || exit 43`,
    `test "$marker_mode" = '0:0:400'`,
    `marker_value=$(belt_capture /bin/cat ${work}/.belt-volume-owner) || exit 44`,
    `test "$marker_value" = '${markerFor(receipt)}'`,
    `/bin/chown 100:101 ${work}/.belt-volume-owner`,
    `/bin/chown 100:101 ${work}`,
    'echo BELT_VOLUME_INITIALIZED',
  ].join('\n');
  return ['--host', endpoint, 'create', '--pull=never', '--name', helperName,
    '--label', `org.belt.b1.volume-init=${helperToken}`,
    '--label', `org.belt.b1.run=${receipt.runId}`,
    '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--cap-add', 'CHOWN',
    '--security-opt', 'no-new-privileges', '--memory', '64m', '--memory-swap', '64m',
    '--cpus', '0.25', '--pids-limit', '8', '--user', '0:0',
    '--mount', `type=volume,source=${receipt.volumeName},target=${work},volume-nocopy`,
    '--entrypoint', '/bin/sh', receipt.imageId, '-ec', script];
}

function temporaryHbaScript(file = `${work}/data/pg_hba.conf`) {
  assert.match(file, /^\/[A-Za-z0-9_./-]+$/);
  return "printf '%s\\n' 'local all all trust' 'host all all 127.0.0.1/32 trust' "
    + "'host all all 0.0.0.0/0 reject' 'host all all ::/0 reject' > " + file + '\n'
    + '/bin/chmod 600 ' + file;
}

function databaseArguments(provision, receipt) {
  validateVolumeReceipt(receipt);
  const args = provision.createArguments({ ...receipt,
    storageIdentity: provision.expectedStorageIdentity(receipt.containerName) },
  { dockerEndpoint: endpoint, uid: 100, gid: 101, shell: '/bin/sh' });
  const original = args.at(-1);
  const marker = '\nexec ' + bin + '/postgres ';
  assert.equal(original.split(marker).length, 2, 'Qualified bootstrap layout changed');
  const [init, server] = original.split(marker);
  assert.equal(server.split(' -c listen_addresses= ').length, 2);
  const postgres = server.replace(' -c listen_addresses= ', ' -c "listen_addresses=$1" ');
  const finalHbaSha256 = createHash('sha256').update(hba(receipt.databaseName), 'utf8').digest('hex');
  const tmpfsData = args.findIndex((value, index) => index > 0 && args[index - 1] === '--tmpfs'
    && value.startsWith(work + ':'));
  assert.ok(tmpfsData > 0, 'Pinned private tmpfs data mount not found');
  args.splice(tmpfsData - 1, 2, '--mount', `type=volume,source=${receipt.volumeName},target=${work},volume-nocopy`);
  const keyTmpfs = args.findIndex((value,index)=>index>0&&args[index-1]==='--tmpfs'&&value.startsWith('/belt-keyexec:'));
  assert.ok(keyTmpfs>0,'Pinned private key-exec tmpfs mount not found');
  args.splice(keyTmpfs-1,2);
  const baseInit = init.replace(/umask 077[\s\S]*?echo BELT_BOOTSTRAP_POSTGRES_STARTING/, [
    'set -eu', 'umask 077',
    'belt_capture() { belt_capture_output=$("$@") || return $?; printf "%s" "$belt_capture_output"; }',
    'belt_file_sha256() { belt_sha_record=$(belt_capture /usr/bin/sha256sum "$1") || return $?; '
      + 'belt_sha_value=${belt_sha_record%% *}; [ "${#belt_sha_value}" -eq 64 ] || return 1; '
      + 'case "$belt_sha_value" in *[!0123456789abcdef]*) return 1;; esac; '
      + 'case "$belt_sha_record" in "$belt_sha_value  $1") ;; *) return 1;; esac; '
      + 'printf "%s" "$belt_sha_value"; }',
    'test -x /usr/bin/sha256sum && test -x /usr/bin/cut && test -x /usr/bin/find && test -x /usr/bin/wc && test -x /usr/bin/xxd && test -x /bin/sed && test -x /bin/grep && test -x /bin/stat && test -x /bin/cat && test -x /bin/mkdir && test -x /bin/chmod && test -x /bin/rm',
    `volume_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${work}) || exit 45`,
    `test "$volume_mode" = '100:101:700'`,
    `owner_marker='${markerFor(receipt)}'`,
    `marker_value=$(belt_capture /bin/cat ${work}/.belt-volume-owner) || exit 46`,
    `test "$marker_value" = "$owner_marker"`,
    `marker_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${work}/.belt-volume-owner) || exit 47`,
    `test "$marker_mode" = '100:101:400'`,
    `if test -L ${keyWork}; then exit 24; fi`,
    `if test ! -e ${keyWork}; then /bin/mkdir -m 700 ${keyWork}; fi`,
    `test -d ${keyWork} && test ! -L ${keyWork}`,
    `keyexec_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${keyWork}) || exit 48`,
    `test "$keyexec_mode" = '100:101:700'`,
    `probe=${keyWork}/.belt-exec-probe.$$$$`,
    `printf '%s\\n' '#!/bin/sh' 'printf BELT_KEYEXEC_CAPABILITY_OK' > "$probe"`,
    `/bin/chmod 500 "$probe"`,
    `probe_mode=$(belt_capture /bin/stat -c '%u:%g:%a' "$probe") || exit 49`,
    `test "$probe_mode" = '100:101:500'`,
    `probe_digest=$(belt_file_sha256 "$probe") || exit 76`,
    `test "$probe_digest" = '3333ad36f0fc4c5c6a07a288720e73a02fcaf307dc7849556dc654365aad2511' || exit 77`,
    `probe_output=$("$probe") || exit 50`,
    `test "$probe_output" = 'BELT_KEYEXEC_CAPABILITY_OK'`,
    `grep_path=$(command -v grep) || exit 51`,
    `test "$grep_path" = '/bin/grep'`,
    `grep_probe=${keyWork}/.belt-grep-probe.$$$$`,
    `printf '%s\\n' "vault.getkey_script = '${keyWork}/getkey.sh'" 'USE_DBMATE=synthetic' > "$grep_probe"`,
    `fixed_grep_count=$(/bin/grep -Fxc "vault.getkey_script = '${keyWork}/getkey.sh'" "$grep_probe") || exit 26`,
    `test "$fixed_grep_count" = '1'`,
    `path_grep_count=$(grep -Ec '^USE_DBMATE=' "$grep_probe") || exit 27`,
    `test "$path_grep_count" = '1'`,
    `/bin/rm -- "$grep_probe"`,
    `/bin/rm -- "$probe"`,
    `key_entries=$(/usr/bin/find ${keyWork} -mindepth 1 -maxdepth 1 -print) || exit 25`,
    `test ! -L ${work}/data`,
    `if test -s ${work}/data/PG_VERSION && test ! -L ${work}/data/PG_VERSION; then`,
    `  vault_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${work}/vault-root.key) || exit 52`,
    `  test "$vault_mode" = '100:101:600'`,
    `  digest_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${work}/.belt-vault-key.sha256) || exit 53`,
    `  test "$digest_mode" = '100:101:400'`,
    `  system_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${work}/.belt-system-id) || exit 54`,
    `  test "$system_mode" = '100:101:400'`,
    `  pg_version_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${work}/data/PG_VERSION) || exit 55`,
    `  case "$pg_version_mode" in '100:101:600'|'100:101:644') ;; *) exit 31 ;; esac`,
    `  vault_digest=$(belt_file_sha256 ${work}/vault-root.key) || exit 56`,
    `  saved_vault_digest=$(belt_capture /bin/cat ${work}/.belt-vault-key.sha256) || exit 57`,
    `  test "$vault_digest" = "$saved_vault_digest"`,
    `  control_data=$(belt_capture ${bin}/pg_controldata ${work}/data) || exit 58`,
    `  system_id=$(printf '%s\\n' "$control_data" | /bin/sed -n 's/^Database system identifier:[[:space:]]*//p') || exit 59`,
    `  saved_system_id=$(belt_capture /bin/cat ${work}/.belt-system-id) || exit 60`,
    `  test "$saved_system_id" = "$system_id"`,
    `  test -f ${keyWork}/getkey.sh && test ! -L ${keyWork}/getkey.sh`,
    `  test "$key_entries" = '${keyWork}/getkey.sh'`,
    `  key_helper_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${keyWork}/getkey.sh) || exit 61`,
    `  test "$key_helper_mode" = '100:101:500'`,
    `  key_helper_digest=$(belt_file_sha256 ${keyWork}/getkey.sh) || exit 62`,
    `  test "$key_helper_digest" = '${createHash('sha256').update("#!/bin/sh\nexec /bin/cat /belt-owned/vault-root.key\n",'utf8').digest('hex')}'`,
    `  getkey_count=$(belt_capture /bin/grep -Fxc "vault.getkey_script = '${keyWork}/getkey.sh'" ${work}/data/postgresql.conf) || exit 63`,
    `  test "$getkey_count" -eq 1`,
    `  hba_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${work}/data/pg_hba.conf) || exit 64`,
    `  test "$hba_mode" = '100:101:600'`,
    `  hba_digest=$(belt_file_sha256 ${work}/data/pg_hba.conf) || exit 65`,
    `  test "$hba_digest" = '${finalHbaSha256}'`,
    `  data_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${work}/data) || exit 66`,
    `  test "$data_mode" = '100:101:700'`,
    'else',
    `  test ! -e ${work}/vault-root.key && test ! -e ${work}/.belt-vault-key.sha256 && test ! -e ${work}/.belt-system-id`,
    `  volume_entry=$(/usr/bin/find ${work} -mindepth 1 -maxdepth 1 ! -name .belt-volume-owner ! -name keyexec -print -quit) || exit 32`,
    '  test -z "$volume_entry" || exit 33',
    '  test -z "$key_entries" || exit 36',
    `  data_entry=$(/usr/bin/find ${work}/data -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null) || { test ! -e ${work}/data || exit 34; }`,
    '  test -z "${data_entry:-}" || exit 35',
    `  ${bin}/initdb --pgdata=${work}/data --username=supabase_admin --auth-local=trust --auth-host=reject --encoding=UTF8`,
    `  /usr/bin/xxd -p -l 32 -c 32 /dev/urandom > ${work}/vault-root.key`,
    `  /bin/chmod 600 ${work}/vault-root.key`,
    `  key_bytes=$(belt_capture /usr/bin/wc -c < ${work}/vault-root.key) || exit 67`,
    `  test "$key_bytes" -eq 65`,
    `  IFS= read -r key < ${work}/vault-root.key`,
    '  case "$key" in *[!0123456789abcdef]*) exit 21 ;; esac',
    '  test "${#key}" -eq 64',
    '  unset key',
    `  vault_digest=$(belt_file_sha256 ${work}/vault-root.key) || exit 68`,
    `  printf '%s\\n' "$vault_digest" > ${work}/.belt-vault-key.sha256`,
    `  /bin/chmod 400 ${work}/.belt-vault-key.sha256`,
    `  control_data=$(belt_capture ${bin}/pg_controldata ${work}/data) || exit 69`,
    `  system_id=$(printf '%s\\n' "$control_data" | /bin/sed -n 's/^Database system identifier:[[:space:]]*//p') || exit 70`,
    '  test "${#system_id}" -eq 19',
    `  printf '%s\\n' "$system_id" > ${work}/.belt-system-id`,
    `  /bin/chmod 400 ${work}/.belt-system-id`,
    `  printf '%s\\n' '#!/bin/sh' 'exec /bin/cat ${work}/vault-root.key' > ${keyWork}/getkey.sh`,
    `  /bin/chmod 500 ${keyWork}/getkey.sh`,
    `  key_helper_mode=$(belt_capture /bin/stat -c '%u:%g:%a' ${keyWork}/getkey.sh) || exit 71`,
    `  test "$key_helper_mode" = '100:101:500'`,
    `  key_helper_digest=$(belt_file_sha256 ${keyWork}/getkey.sh) || exit 72`,
    `  test "$key_helper_digest" = '${createHash('sha256').update("#!/bin/sh\nexec /bin/cat /belt-owned/vault-root.key\n",'utf8').digest('hex')}'`,
    `  printf '%s\\n' "vault.getkey_script = '${keyWork}/getkey.sh'" >> ${work}/data/postgresql.conf`,
    `  ${temporaryHbaScript()}`,
    'fi',
    `socket=${work}/socket`,
    `if test -L "$socket"; then exit 38; elif test -e "$socket"; then test -d "$socket" || exit 39; else /bin/mkdir -m 700 "$socket"; fi`,
    `socket_mode=$(belt_capture /bin/stat -c '%u:%g:%a' "$socket") || exit 73`,
    `test "$socket_mode" = '100:101:700'`,
    `echo BELT_BOOTSTRAP_POSTGRES_STARTING`,
  ].join('\n'));
  assert.notEqual(baseInit, init, 'Restart-safe bootstrap rewrite failed');
  args[args.length - 1] = baseInit + '\n' + [
    'phase=helper_tcp','switch=0','stop=0',"trap 'switch=1' USR1","trap 'stop=1' TERM INT",'server() {',
    '  ' + bin + '/postgres ' + postgres + ' -c session_preload_libraries=supautils'
      + ' -c supautils.privileged_extensions_superuser=supabase_admin -c '
      + "'supautils.policy_grants={\"postgres\":[\"storage.buckets\",\"storage.objects\"]}'" + ' &',
    '  child=$!;','}',"server 127.0.0.1",'while :; do','  outcome=0','  wait "$child" || outcome=$?',
    '  if [ "$stop" -eq 1 ]; then',`    ${bin}/pg_ctl stop -D ${work}/data -m fast -w -t 4`,'    wait "$child" || :','    exit 0',
    '  fi','  [ "$switch" -eq 1 ] || exit "$outcome"','  switch=0','  case "$phase" in',
    '    helper_tcp) phase=matrix_socket; bind= ;;','    *) exit 52 ;;','  esac',
    `  ${bin}/pg_ctl stop -D ${work}/data -m fast -w -t 12`,'  wait "$child" || :','  server "$bind"','done',
  ].join('\n');
  const image = args.lastIndexOf(receipt.imageId);
  assert.ok(image > 0, 'Owned create image argument missing');
  args.splice(image, 0, '--no-healthcheck');
  return args;
}

module.exports = { databaseArguments, temporaryHbaScript, volumeCreateArguments, volumeInitializerArguments,
  validateVolumeReceipt, volumeLabel };
