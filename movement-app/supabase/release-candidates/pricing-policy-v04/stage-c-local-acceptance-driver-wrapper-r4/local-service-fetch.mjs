const sourceOrigin = 'https://nofgpgexfqpcgauwnszc.supabase.co';
const productionDestinations = Object.freeze({
  auth: 'http://belt-stage-c-auth:9999',
  postgrest: 'http://belt-stage-c-postgrest:3000',
});

const routes = new Map([
  ['/auth/v1/user', 'auth'],
  ['/rest/v1/rpc/record_movement_context_snapshot_for_server', 'postgrest'],
  ['/rest/v1/rpc/issue_financial_proposal_for_server', 'postgrest'],
  ['/rest/v1/rpc/get_my_pending_offer_financial_proposal', 'postgrest'],
]);

function validateDestination(value, allowLoopbackTestPort) {
  const url = new URL(value);
  const productionHost = /^[a-z][a-z0-9-]{0,62}$/.test(url.hostname)
    && ['9999', '3000'].includes(url.port);
  const testHost = allowLoopbackTestPort && ['127.0.0.1', '::1', '[::1]'].includes(url.hostname)
    && /^[1-9][0-9]{0,4}$/.test(url.port);
  if (url.protocol !== 'http:' || !(productionHost || testHost) || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Local service destination refused');
  }
  return url.origin;
}

/**
 * Rewrites only the three production Edge dependency URLs to private service
 * names on the isolated acceptance network. No external URL is ever passed
 * to fetch. The optional destinations argument is an in-process test seam;
 * the Deno entry calls this with defaults and offers no environment/CLI
 * override.
 */
export function createStageCLocalServiceFetch(fetchImpl = fetch, destinations = productionDestinations) {
  if (typeof fetchImpl !== 'function' || !destinations || typeof destinations !== 'object') {
    throw new Error('Local service transport unavailable');
  }
  const allowLoopbackTestPort = destinations !== productionDestinations;
  const auth = validateDestination(destinations.auth, allowLoopbackTestPort);
  const postgrest = validateDestination(destinations.postgrest, allowLoopbackTestPort);

  return async (input, init = {}) => {
    const original = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(original.url);
    const service = routes.get(url.pathname);
    if (url.origin !== sourceOrigin || !service
      || (url.pathname === '/auth/v1/user' && url.search)
      || (url.pathname === '/rest/v1/rpc/get_my_pending_offer_financial_proposal'
        && url.search !== '?select=movement_offer_id,proposal_id,proposal_version')) {
      throw new Error('External or unapproved service request blocked');
    }
    const standalonePath = service === 'auth' ? '/user' : url.pathname.slice('/rest/v1'.length);
    const destination = new URL(standalonePath + url.search, service === 'auth' ? auth : postgrest);
    const outgoing = new Request(destination, original);
    return await fetchImpl(outgoing);
  };
}

export const stageCLocalServiceContract = Object.freeze({
  sourceOrigin,
  authPath: '/auth/v1/user',
  postgrestRpcPaths: Object.freeze([...routes.keys()].filter(path => path.startsWith('/rest/'))),
  destinations: productionDestinations,
});
