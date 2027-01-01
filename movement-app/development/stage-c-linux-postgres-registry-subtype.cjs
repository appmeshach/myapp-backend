'use strict';

// Review-only delta. This module never starts a process or makes a request.
const { STATUS_CODES } = require('node:http');
const httpCodes = new Set([400, 401, 403, 404, 407, 408, 429, 500, 502, 503, 504]);
const socketCodes = new Map([
  ['i/o timeout', 'io_timeout'],
  ['connection refused', 'connection_refused'],
  ['connection reset by peer', 'connection_reset'],
  ['network is unreachable', 'network_unreachable'],
  ['no route to host', 'no_route'],
  ['broken pipe', 'broken_pipe'],
]);
const transportCodes = new Set([
  ...socketCodes.values(), 'dns_not_found', 'dns_server_failure',
  'tls_handshake_timeout', 'tls_certificate', 'request_deadline',
]);
const protocolCodes = new Set(['manifest_unknown', 'blob_unknown', 'too_many_requests']);
const unknown = () => ({ kind: 'unknown', code: null });
const endpoint = 'https://public\\.ecr\\.aws(?:/[^"\'\\s#]*)?';
const request = new RegExp('^(?:get|head|post) "' + endpoint + '": (.+)$', 'i');
const statusRequest = new RegExp('^unexpected status from (?:get|head|post) request to ' + endpoint + ': (.+)$', 'i');
const wrappers = /^(?:error response from daemon: )?(?:failed to pull and unpack image "([^"\s]+)": )?(?:failed to resolve reference "([^"\s]+)": )?(?:failed to do request: )?(.*)$/i;

function statusFailure(reason) {
  const status = /^(?:unexpected (?:http )?status(?: code)?:? )?([45]\d{2})(?: (.+))?$/i.exec(reason);
  if (!status) return null;
  const code = Number(status[1]);
  const phrase = STATUS_CODES[code];
  if (status[2] !== undefined && status[2].toLowerCase() !== phrase?.toLowerCase()) return null;
  return { kind: 'http', code: httpCodes.has(code) ? code : null };
}

function transportFailure(reason) {
  const lookup = /^dial (?:tcp|udp): lookup public\.ecr\.aws(?: on [^\s:]+:\d+| on \[[^\s\]]+\]:\d+)?: (no such host|server misbehaving)$/i.exec(reason);
  if (lookup) return lookup[1].toLowerCase() === 'no such host' ? 'dns_not_found' : 'dns_server_failure';

  const socket = /^(?:dial (?:tcp|udp)|(?:read|write) tcp) \S+: ([a-z][a-z /]+)$/i.exec(reason);
  if (socket) return socketCodes.get(socket[1].toLowerCase());

  if (/^(?:net\/http: )?tls handshake timeout$/i.test(reason)) return 'tls_handshake_timeout';
  if (/^(?:tls: failed to verify certificate: )?x509: (?:certificate signed by unknown authority|certificate has expired or is not yet valid)$/i.test(reason)) {
    return 'tls_certificate';
  }
  if (/^context deadline exceeded$/i.test(reason)) return 'request_deadline';
}

function classifyRegistryFailure(stderr, reference) {
  // Refine a complete, standalone failure already classified as registry by R6.
  if (!Buffer.isBuffer(stderr) || stderr.length > 8192) return unknown();
  const text = stderr.toString('utf8').replace(/(?:\r?\n)+$/, '');
  if (!text || /[\x00-\x1f\x7f-\x9f\u2028\u2029\ufffd]/.test(text)) return unknown();
  const [, unpacked, resolved, error] = wrappers.exec(text);
  if ([unpacked, resolved].some(value => value !== undefined && value !== reference)) return unknown();

  if (/^manifest unknown(?:: (?:manifest unknown|requested image not found))?$/i.test(error)) {
    return { kind: 'registry_protocol', code: 'manifest_unknown' };
  }
  if (/^blob unknown(?:: blob unknown)?$/i.test(error)) return { kind: 'registry_protocol', code: 'blob_unknown' };
  if (/^toomanyrequests(?:: (?:toomanyrequests|too many requests|rate (?:limit )?exceeded))?$/i.test(error)) {
    return { kind: 'registry_protocol', code: 'too_many_requests' };
  }

  const response = statusRequest.exec(error);
  if (response) return statusFailure(response[1]) ?? unknown();
  const failedRequest = request.exec(error);
  if (!failedRequest) return unknown();
  const status = statusFailure(failedRequest[1]);
  if (status) return status;
  const code = transportFailure(failedRequest[1]);
  return code ? { kind: 'transport', code } : unknown();
}

function requiresRegistryFailure(image, diagnostic) {
  return image.image === 'database' && image.completedPulls === 0 &&
    ['registry', 'unknown'].includes(image.category) && diagnostic.category === 'operation' &&
    Number.isSafeInteger(diagnostic.nativeExit) && diagnostic.nativeExit >= 1 && diagnostic.nativeExit <= 255 &&
    Number.isSafeInteger(diagnostic.elapsedMs) && diagnostic.elapsedMs >= 0;
}

function validRegistryFailure(image, diagnostic) {
  if (!requiresRegistryFailure(image, diagnostic)) return !Object.hasOwn(image, 'registryFailure');
  if (!Object.hasOwn(image, 'registryFailure')) return false;
  const value = image.registryFailure;
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'code,kind') return false;
  const { kind, code } = value;
  if (kind === 'unknown') return code === null;
  if (image.category !== 'registry') return false;
  if (kind === 'http') return code === null || httpCodes.has(code);
  if (kind === 'transport') return transportCodes.has(code);
  if (kind === 'registry_protocol') return protocolCodes.has(code);
  return false;
}

module.exports = { classifyRegistryFailure, requiresRegistryFailure, validRegistryFailure, unknown };
