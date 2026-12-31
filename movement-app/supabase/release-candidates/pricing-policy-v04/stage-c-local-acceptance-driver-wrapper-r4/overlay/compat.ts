// Deno 2.1.4 / TypeScript 5.6 compatibility extraction for the two shared
// financial-edge primitives. Runtime logic is kept equivalent to the pinned
// source; only generic typed-array annotations are erased for TS 5.6.
export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp';
export interface Backend {
  authenticate(jwt: string, signal: AbortSignal): Promise<string | null>;
  rpc(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  upload(bucket: string, key: string, bytes: Uint8Array, type: ImageType, signal: AbortSignal): Promise<void>;
}

class Denied extends Error {
  readonly status: number;
  constructor(status: number) { super('Unavailable'); this.status = status; }
}

export async function readBounded(body: ReadableStream<Uint8Array> | null, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  if (!body) throw new Denied(400);
  const reader = body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel(); throw new Denied(413); }
      chunks.push(value);
    }
  } finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

export function createBackend(url: string, secret: string, fetcher: typeof fetch = fetch): Backend {
  function root() {
    const u = new URL(url);
    if (!secret || u.username || u.password || u.pathname !== '/' || u.search || u.hash
      || !(u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost','127.0.0.1','kong'].includes(u.hostname)))) throw new Error('Unavailable');
    return u.origin;
  }
  function credentials(): Record<string, string> {
    return { apikey: secret, ...(!secret.startsWith('sb_secret_') ? { Authorization: `Bearer ${secret}` } : {}) };
  }
  async function request(path: string, init: RequestInit, signal: AbortSignal) {
    const r = await fetcher(`${root()}${path}`, { ...init, signal, redirect: 'error', cache: 'no-store' });
    if (!r.ok || r.redirected) throw new Error('Unavailable');
    return r;
  }
  async function json(r: Response, signal: AbortSignal) {
    return JSON.parse(new TextDecoder().decode(await readBounded(r.body, 64 * 1024, signal)));
  }
  return {
    async authenticate(jwt, signal) {
      try {
        const r = await request('/auth/v1/user', { headers: { apikey: secret, Authorization: `Bearer ${jwt}` } }, signal);
        const user = await json(r, signal);
        return user?.role === 'authenticated' && typeof user.id === 'string' ? user.id : null;
      } catch { return null; }
    },
    async rpc(name, args, signal) {
      if (!/^[a-z_]+$/.test(name)) throw new Error('Unavailable');
      const r = await request(`/rest/v1/rpc/${name}`, { method: 'POST',
        headers: { ...credentials(), 'Content-Type': 'application/json' }, body: JSON.stringify(args) }, signal);
      return json(r, signal);
    },
    async upload(bucket: string, key: string, bytes: Uint8Array, type: ImageType, signal: AbortSignal) {
      if (!['profile-photo-submissions','verified-profile-photos'].includes(bucket)
        || !/^[a-f0-9-]+\/[a-f0-9-]+$/.test(key)) throw new Error('Unavailable');
      await request(`/storage/v1/object/${bucket}/${key}`, { method: 'POST', body: bytes.slice().buffer as ArrayBuffer,
        headers: { ...credentials(), 'Content-Type': type, 'x-upsert': 'false' } }, signal);
    },
  };
}
