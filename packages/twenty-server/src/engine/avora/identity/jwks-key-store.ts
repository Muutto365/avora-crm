import { createPublicKey, type JsonWebKey, type KeyObject } from 'crypto';

export type FetchJson = (url: string) => Promise<unknown>;

type StoredKey = { key: KeyObject; algorithm?: string };

// Refetch at most this often, however many unknown key ids arrive, so a
// stream of forged tokens cannot turn into a stream of requests to the
// identity provider.
export const JWKS_MIN_REFETCH_INTERVAL_MS = 60_000;
// Keys older than this are refreshed on the next lookup; if the refresh
// fails, the last good set keeps serving.
export const JWKS_MAX_AGE_MS = 60 * 60_000;

const FETCH_TIMEOUT_MS = 5_000;

export const fetchJsonWithTimeout: FetchJson = async (url) => {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    throw new Error(`key set request answered ${response.status}`);
  }

  return response.json();
};

const toStoredKeys = (document: unknown): Map<string, StoredKey> => {
  const keys = new Map<string, StoredKey>();

  if (
    typeof document !== 'object' ||
    document === null ||
    !Array.isArray((document as { keys?: unknown }).keys)
  ) {
    throw new Error('key set has no keys array');
  }

  for (const jwk of (document as { keys: unknown[] }).keys) {
    if (typeof jwk !== 'object' || jwk === null) {
      continue;
    }

    const { kid, kty, use, alg } = jwk as Record<string, unknown>;

    if (typeof kid !== 'string' || kid.length === 0) {
      continue;
    }

    if ((kty !== 'RSA' && kty !== 'EC') || (use !== undefined && use !== 'sig')) {
      continue;
    }

    try {
      keys.set(kid, {
        key: createPublicKey({ key: jwk as JsonWebKey, format: 'jwk' }),
        algorithm: typeof alg === 'string' ? alg : undefined,
      });
    } catch {
      // A key this runtime cannot import is skipped, not fatal for the set.
    }
  }

  return keys;
};

export class JwksKeyStore {
  private keys = new Map<string, StoredKey>();
  private loadedAt: number | undefined;
  private lastAttemptAt: number | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(
    private readonly url: string,
    private readonly fetchJson: FetchJson = fetchJsonWithTimeout,
    private readonly now: () => number = Date.now,
  ) {}

  async getKey(kid: string): Promise<StoredKey | undefined> {
    const known = this.keys.get(kid);
    const isFresh =
      this.loadedAt !== undefined &&
      this.now() - this.loadedAt < JWKS_MAX_AGE_MS;

    if (known !== undefined && isFresh) {
      return known;
    }

    const mayRefetch =
      this.lastAttemptAt === undefined ||
      this.now() - this.lastAttemptAt >= JWKS_MIN_REFETCH_INTERVAL_MS;

    if (mayRefetch) {
      await this.refresh();
    } else if (this.inFlight !== undefined) {
      await this.inFlight;
    }

    return this.keys.get(kid);
  }

  private refresh(): Promise<void> {
    if (this.inFlight !== undefined) {
      return this.inFlight;
    }

    this.lastAttemptAt = this.now();
    this.inFlight = this.fetchJson(this.url)
      .then((document) => {
        this.keys = toStoredKeys(document);
        this.loadedAt = this.now();
      })
      .catch(() => {
        // Keep serving the last good set through an outage.
      })
      .finally(() => {
        this.inFlight = undefined;
      });

    return this.inFlight;
  }
}
