/** Network failures and timeouts, as opposed to a rejected or invalid response. */
export function isTransportFailure(failure: unknown): boolean {
  while (failure instanceof Error) {
    if (failure.name === 'AbortError' || failure.name === 'TimeoutError' ||
        (failure instanceof TypeError && failure.message === 'fetch failed') ||
        ('code' in failure && typeof failure.code === 'string' &&
          (failure.code.startsWith('UND_ERR_') || failure.code === 'ECONNREFUSED'))) return true;
    failure = failure.cause;
  }
  return false;
}
