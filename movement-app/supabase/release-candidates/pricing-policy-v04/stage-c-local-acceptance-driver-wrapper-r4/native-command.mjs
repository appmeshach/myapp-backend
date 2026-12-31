/** Bounded native-process boundary used by Stage C suite and one-shot driver. */
import { spawn } from 'node:child_process';

const MAX_CAPTURE = 1_048_576;

export function runNative(command, args, {
  cwd,
  input = '',
  signal,
  timeoutMs,
  maxBytes = 65_536,
  env = process.env,
} = {}) {
  if (typeof command !== 'string' || !command || !Array.isArray(args)
    || args.some(value => typeof value !== 'string' || value.includes('\0'))
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 900_000
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_CAPTURE
    || typeof input !== 'string') throw new TypeError('invalid bounded native command');
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('cancelled before spawn'), { code: 'ABORT_ERR' }));

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let overflow = false;
    let settled = false;
    let cancellation = null;
    let settleTimer = null;
    const startedAt = performance.now();
    const collect = (target, chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        overflow = true;
        cancel(Object.assign(new Error('native output exceeded capture limit'), { code: 'EOUTPUT' }));
        return;
      }
      target.push(Buffer.from(chunk));
    };
    child.stdout.on('data', chunk => collect(stdout, chunk));
    child.stderr.on('data', chunk => collect(stderr, chunk));
    const timer = setTimeout(() => {
      cancel(Object.assign(new Error('native command deadline exceeded'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    const onAbort = () => {
      cancel(Object.assign(new Error('native command cancelled'), { code: 'ABORT_ERR' }));
    };
    const cancel = error => {
      if (settled || cancellation) return;
      cancellation = error;
      cancellation.pid = child.pid ?? null;
      child.kill();
      settleTimer = setTimeout(() => {
        cancellation.settled = false;
        finish(cancellation);
      }, 3_000);
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(settleTimer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(result);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if(signal?.aborted)onAbort();
    child.once('error', error => finish(Object.assign(error,{pid:child.pid??null,settled:!child.pid})));
    child.once('close', (code, nativeSignal) => {
      if (cancellation) {
        cancellation.settled = true;
        return finish(cancellation);
      }
      if (overflow) return finish(Object.assign(new Error('native output exceeded capture limit'), { code: 'EOUTPUT' }));
      const result = {
        exitCode: Number.isInteger(code) ? code : null,
        signal: nativeSignal,
        elapsedMs: Math.ceil(performance.now() - startedAt),
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      };
      finish(null, result);
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') cancel(error);
    });
    child.stdin.end(input, 'utf8');
  });
}

export function assertNativeSuccess(result, operation) {
  if (!result || result.exitCode !== 0 || result.signal !== null) {
    const error = new Error(`${operation} failed`);
    error.operation = operation;
    error.exitCode = result?.exitCode ?? null;
    error.signal = result?.signal ?? null;
    error.elapsedMs = result?.elapsedMs ?? null;
    throw error;
  }
  return result.stdout;
}
