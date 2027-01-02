#!/usr/bin/env bash
# Preparation artifact. Execute only after separate review and one-run authority.
# Pre-existing GitHub Ubuntu OS utilities are the bootstrap trust base.
set -euo pipefail
umask 077
unset NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR CURL_CA_BUNDLE
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
phase=host_context
trap 'printf "BELT_LINUX_BOOTSTRAP=HOLD check=%s pricing_certified=no no_retry=yes\n" "$phase"; exit 2' ERR
[[ "$#" -eq 1 || ( "$#" -eq 2 && "${2:-}" = confirm ) ]]
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "${RUNNER_OS:-}" = Linux
test "${RUNNER_ARCH:-}" = X64
test "${GITHUB_REPOSITORY:-}" = appmeshach/myapp-backend
test "${GITHUB_REF:-}" = refs/heads/development/stage-c-linux
[[ "$1" =~ ^[a-f0-9]{64}$ ]]
[[ "${GITHUB_RUN_ID:-}" =~ ^[1-9][0-9]{0,19}$ ]]
[[ "${GITHUB_RUN_ATTEMPT:-}" =~ ^[1-9][0-9]{0,19}$ ]]
test "$GITHUB_RUN_ATTEMPT" = 1
[[ "${APPROVED_CONNECTIVITY_COMMIT:-}" =~ ^[a-f0-9]{40}$ ]]
test "$GITHUB_SHA" = "$APPROVED_CONNECTIVITY_COMMIT"
test "$GITHUB_SHA" != c2b190a9e858d6c3c2dc4e98cb864d18a223e9e3
test "$(/usr/bin/id -u)" -ne 0
test -n "${RECIPIENT_PUBLIC_PEM:-}" && test -n "${GITHUB_OUTPUT:-}" && test -n "${GITHUB_PATH:-}"
pem_sha="$(printf '%s' "$RECIPIENT_PUBLIC_PEM" | /usr/bin/sha256sum)"
test "${pem_sha%% *}" = 96f2634454391cfe0ebcaf7f8410620fb1a502c5f04410ef4cefed3ec5990d59
test "$(/usr/bin/realpath "$RUNNER_TEMP")" = "$RUNNER_TEMP"
at="$RUNNER_TEMP"
while :; do test ! -L "$at"; test "$(/usr/bin/realpath "$at")" = "$at"; test "$at" != / || break; at="${at%/*}"; test -n "$at" || at=/; done
phase=external_package
integration_sha="$1"
# Verify the complete reviewed source chain before acquisition.
verify_package() {
  printf '%s  %s\n' "$1" "$2" | /usr/bin/sha256sum --check --status || return 2
  /usr/bin/jq -er '.files[] | "\(.sha256)  \(.path)"' "$2" | /usr/bin/sha256sum --check --status || return 2
}
r7_sha=bf5b9e62828b0312e12c7d19c37e000aa621fb1f507a814204aa163019169c6e
r4_integration_sha=0b1406dc9bcec1c13fefae435ee8db0981557b99d12ad928216fdc47756f90cb
r4_sha=42032b347484b54294d7cba160ded958856cc52879330c57d91fd4b7efbd1e08
r3_integration_sha=f4e278deabe40131607e409021828d6d0180b7d519ecbedbeb3ad51338a71aaa
r3_sha=6ad93d9265714a6966890c17298370e8b9168e275450c0549eda2df3b8f0ad18
r2_integration_sha=487adc8c3dfb8748b2852db68c8e636c1bf8401fd4b371c26f6be57448c47f6e
diagnostic_sha=96deb405cf1afa0246d899b0bd22d03a98b949c8be760f3cc65888db23838aec
original_sha=1f7d047a1b8013ca19f0de3d1ba30fc4a267087ac99b61a33da0b280ffce6201
runtime_sha=bb3ce14b670c48758f88507c63a0da4361db78e8399da8afaf43eb19dd699886
connectivity_sha=04f15a4fa536c9eee248907bb423cd961915c6d690b4a345204f42d30ef13e20
test "${APPROVED_BOOTSTRAP_SHA256:-}" = "$connectivity_sha"
probe=development/stage-c-linux-r7-registry-probe-dns.cjs
test -f "$probe" && test ! -L "$probe"
test "$(/usr/bin/realpath "$probe")" = "$(pwd -P)/$probe"
printf '%s  %s\n' c5306380d706164dc5bc8562db89c4c08049e6070fd28e699816c37761675061 "$probe" | /usr/bin/sha256sum --check --status
resolver=development/stage-c-linux-r7-retained-resolver.cjs
test -f "$resolver" && test ! -L "$resolver"
test "$(/usr/bin/realpath "$resolver")" = "$(pwd -P)/$resolver"
printf '%s  %s\n' bd540501530cda48ed20c1465fcac579b3d96713220b0c7d2b6190df00a4ce48 "$resolver" | /usr/bin/sha256sum --check --status
helper=development/stage-c-linux-postgres-registry-subtype.cjs
test -f "$helper" && test ! -L "$helper"
test "$(/usr/bin/realpath "$helper")" = "$(pwd -P)/$helper"
printf '%s  %s\n' 562ef821b0c605f83f137016a66a93f0214357ffe64dfebdd0253abec67ccb99 "$helper" | /usr/bin/sha256sum --check --status
verify_package "$integration_sha" development/stage-c-linux-r7-connectivity-retained-resolver-integration-package.json
verify_package "$connectivity_sha" development/stage-c-linux-r7-connectivity-retained-resolver-bootstrap-package.json
verify_package 528bc4be8ba3843a27302ae5310207ec0a05cd77f66afffbdc07222f891a0466 development/stage-c-linux-r7-connectivity-resolver-recheck-integration-package.json
verify_package b85866a2c56320d6f891903652ad4ec21875473d3a3304f56c43dba5e6502a63 development/stage-c-linux-r7-connectivity-resolver-recheck-bootstrap-package.json
verify_package c6a8757659d05a7e6d24aa9e9119aa9fd0172b088e952c04ac1bf4fb8e565748 development/stage-c-linux-r7-connectivity-resolver-diagnostic-integration-package.json
verify_package 9c9ceafa37e26e899260ed72160d5e888063abfcd7581cb7e491a095f276ea67 development/stage-c-linux-r7-connectivity-resolver-diagnostic-bootstrap-package.json
verify_package 29ab332920714d2cd5d618f255896b2689f5d0bee333113ecf9d933d4577695b development/stage-c-linux-r7-connectivity-dns-integration-package.json
verify_package 76b03b794028038dbf1ad072273fa152c2100aebb1da3f957f1db6c139320cdd development/stage-c-linux-r7-connectivity-dns-bootstrap-package.json
verify_package ecd410e75cfd4b3ef1b2eb42cfde6e7337ccdbd5b20f421da5bb67a0cd7b4263 development/stage-c-linux-r7-connectivity-integration-package.json
verify_package fec5574c3157780ab3b8b66e824f7fa7cd8ebafbe8ae163351c5cd1b3f330362 development/stage-c-linux-r7-connectivity-bootstrap-package.json
verify_package 6f3b5a3fbe67a36ab925a0e2b5f0a156c560c3735925cb621c90dad0ed3dc1ff development/stage-c-linux-r7-integration-package.json
verify_package "$r7_sha" development/stage-c-linux-r7-bootstrap-package.json
verify_package "8aae2eb0b4a5e843811e3e63680181d9209a31a5d46cf7865fe25c1d6771727e" development/stage-c-linux-r6-integration-package.json
verify_package "ec7a857cd121f00d29cf6c24a9f7080f647b75411ce31694fe5062bc1d469641" development/stage-c-linux-r6-bootstrap-package.json
verify_package "87fdf4d16455fd04e4488b79006081aaac4929a3421fc78d5a564a1967b3a16d" development/stage-c-linux-r5-integration-package.json
verify_package "0b9869cf49d507e71fd9cac6c7f696e6a45d8cb683e495d6aecc02612fec7809" development/stage-c-linux-daemon-fix-package.json
verify_package "$r4_integration_sha" development/stage-c-linux-r4-integration-package.json
verify_package "$r4_sha" development/stage-c-linux-npm-config-package.json
verify_package "$r3_integration_sha" development/stage-c-linux-r3-integration-package.json
verify_package "$r3_sha" development/stage-c-linux-ip-fix-package.json
verify_package "$r2_integration_sha" development/stage-c-linux-r2-integration-package.json
verify_package "$diagnostic_sha" development/stage-c-linux-hold-diagnostic-package.json
verify_package "$original_sha" development/stage-c-linux-bootstrap-package.json
verify_package "$runtime_sha" development/stage-c-linux-runtime-package.json
adapter=development/stage-c-linux/source-allowlist.json
printf '%s  %s\n' 1b12d4580ba3053a9b7813c84070423e17f3748c4c3c08873193ebd35280edbe "$adapter" | /usr/bin/sha256sum --check --status
/usr/bin/jq -er '(.files + .reviewFiles)[] | "\(.sha256)  \(.path)"' "$adapter" | /usr/bin/sha256sum --check --status
/usr/bin/cmp -s development/stage-c-linux-bootstrap-r7-connectivity-retained-resolver.workflow.yml.review ../.github/workflows/stage-c-linux-bootstrap-r7-connectivity-retained-resolver.yml
if [[ "${2:-}" = confirm ]]; then
  phase=encrypted_readback
  node="$RUNNER_TEMP/belt-stage-c-bootstrap-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT/node/node-v24.13.1-linux-x64/bin/node"
  test -f "$node" && test ! -L "$node"
  test "$(/usr/bin/realpath "$node")" = "$node"
  printf '%s  %s\n' d95de52ccb76fb2c5775bf176f29f3025e4b19352c092aad51ce5d930717359f "$node" | /usr/bin/sha256sum --check --status
  APPROVED_BOOTSTRAP_SHA256="$connectivity_sha" "$node" development/stage-c-linux-bootstrap-r7-connectivity-retained-resolver.cjs confirm "$connectivity_sha"
  exit 0
fi
phase=resource_ram
ram_mib="$(/usr/bin/awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)"
printf 'BELT_BOOTSTRAP_RESOURCE ram_mib=%s required_mib=2368\n' "$ram_mib"
test "$ram_mib" -ge 2368
phase=resource_disk
disk_kib="$(/usr/bin/df --output=avail -k "$RUNNER_TEMP" | /usr/bin/tail -n 1)"
printf 'BELT_BOOTSTRAP_RESOURCE disk_kib=%s required_kib=10485760\n' "$disk_kib"
test "$disk_kib" -ge 10485760
phase=fresh_workspace
work="$RUNNER_TEMP/belt-stage-c-bootstrap-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
/usr/bin/mkdir -m 700 "$work"
/usr/bin/mkdir -m 700 "$work/node" "$work/home" "$work/docker-client"
# No retry, authorization header, cookie jar, arbitrary origin or shell expansion
# of downloaded metadata. noclobber prevents following an existing file/link.
set -o noclobber
phase=node_archive_download
/usr/bin/timeout --kill-after=3s 125s /usr/bin/curl --disable --proto '=https' --tlsv1.2 --fail --silent --max-time 120 --max-filesize 56127068 \
  https://nodejs.org/dist/v24.13.1/node-v24.13.1-linux-x64.tar.gz > "$work/node.tar.gz"
/usr/bin/timeout --kill-after=3s 30s /usr/bin/curl --disable --proto '=https' --tlsv1.2 --fail --silent --max-time 25 --max-filesize 65536 \
  https://nodejs.org/dist/v24.13.1/SHASUMS256.txt > "$work/node-checksums.txt"
archive_sha=7ad28fb172a9ab0593f86c1a39e5c268d0d8fc3d6cb0167f455b5655a7a6e2fd
phase=node_archive_checksum
printf '%s  %s\n' "$archive_sha" "$work/node.tar.gz" | /usr/bin/sha256sum --check --status
test "$(/usr/bin/awk '$2 == "node-v24.13.1-linux-x64.tar.gz" && $1 == "7ad28fb172a9ab0593f86c1a39e5c268d0d8fc3d6cb0167f455b5655a7a6e2fd" {n++} END {print n+0}' "$work/node-checksums.txt")" -eq 1
member_sha="$(/usr/bin/timeout --kill-after=3s 30s /usr/bin/tar --extract --gzip --to-stdout --file "$work/node.tar.gz" node-v24.13.1-linux-x64/bin/node | /usr/bin/sha256sum)"
test "${member_sha%% *}" = d95de52ccb76fb2c5775bf176f29f3025e4b19352c092aad51ce5d930717359f
phase=node_extraction
/usr/bin/timeout --kill-after=3s 45s /usr/bin/tar --extract --gzip --file "$work/node.tar.gz" --directory "$work/node" --no-same-owner --no-same-permissions
node="$work/node/node-v24.13.1-linux-x64/bin/node"
test -f "$node" && test ! -L "$node"
test "$(/usr/bin/realpath "$node")" = "$node"
printf '%s  %s\n' d95de52ccb76fb2c5775bf176f29f3025e4b19352c092aad51ce5d930717359f "$node" | /usr/bin/sha256sum --check --status
printf '%s\n' "$(/usr/bin/dirname "$node")" >> "$GITHUB_PATH"
phase=namespace_session
parent_mnt="$(/usr/bin/readlink /proc/self/ns/mnt)"
parent_pid="$(/usr/bin/readlink /proc/self/ns/pid)"
# namespace init termination kills its descendants. No stock daemon is stopped,
# no global binary/config/data root is replaced and no host volume is copied.
/usr/bin/timeout --kill-after=30s 2400s /usr/bin/sudo -n /usr/bin/unshare --mount --pid --fork --mount-proc --kill-child=KILL \
  /usr/bin/env -i PATH="$(/usr/bin/dirname "$node"):/usr/bin:/bin" LANG=C.UTF-8 \
  HOME="$work/home" GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted RUNNER_OS=Linux RUNNER_ARCH=X64 \
  GITHUB_REPOSITORY="$GITHUB_REPOSITORY" GITHUB_REF="$GITHUB_REF" GITHUB_SHA="$GITHUB_SHA" \
  GITHUB_RUN_ID="$GITHUB_RUN_ID" GITHUB_RUN_ATTEMPT="$GITHUB_RUN_ATTEMPT" RUNNER_TEMP="$RUNNER_TEMP" \
  GITHUB_OUTPUT="$GITHUB_OUTPUT" RECIPIENT_PUBLIC_PEM="$RECIPIENT_PUBLIC_PEM" APPROVED_BOOTSTRAP_SHA256="$connectivity_sha" \
  APPROVED_CONNECTIVITY_COMMIT="$APPROVED_CONNECTIVITY_COMMIT" \
  BELT_RUNNER_UID="$(/usr/bin/id -u)" BELT_RUNNER_GID="$(/usr/bin/id -g)" \
  BELT_PARENT_MNT_NS="$parent_mnt" BELT_PARENT_PID_NS="$parent_pid" \
  "$node" development/stage-c-linux-bootstrap-r7-connectivity-retained-resolver.cjs session "$connectivity_sha"
