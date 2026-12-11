import { describe, it, expect } from 'vitest';
import { BrevoClient } from '../src/brevo.js';

/** A client on a virtual clock: sleeping advances time instantly. Records when each request left. */
function timed(opts: { signal?: AbortSignal } = {}) {
  let t = 1_000_000;
  const sent: { at: number; url: string }[] = [];
  const c = new BrevoClient({
    apiKey: 'k',
    now: () => t,
    sleep: async (ms) => { t += ms; },
    fetch: (async (u: RequestInfo | URL) => { sent.push({ at: t, url: String(u) }); return new Response('{"events":[],"requests":0}'); }) as typeof fetch,
    ...opts,
  });
  return { c, sent };
}

describe('events endpoint rate limit (Brevo free plan: 2/s and 5/min)', () => {
  it('keeps a full poll (send list + 7 failure types) within both limits', async () => {
    const { c, sent } = timed();
    await c.listSendEvents('2026-11-02');
    for (const t of ['hardBounces', 'softBounces', 'blocked', 'spam', 'deferred', 'invalid', 'error']) await c.listEvents('2026-11-02', t);
    const at = sent.map((s) => s.at);
    expect(at).toHaveLength(8);
    for (const start of at) {
      expect(at.filter((x) => x >= start && x < start + 60_000).length).toBeLessThanOrEqual(5);
      expect(at.filter((x) => x >= start && x < start + 1_000).length).toBeLessThanOrEqual(2);
    }
  });
  it('does not delay the first events request or other endpoints', async () => {
    const { c, sent } = timed();
    await c.listEvents('2026-11-02', 'error');
    await c.getSentCount('2026-11-02');
    await c.getSentCount('2026-11-02', 'x');
    expect(new Set(sent.map((s) => s.at)).size).toBe(1);
  });
  it('queries a date range when an end day is given', async () => {
    const { c, sent } = timed();
    await c.listEvents('2026-11-02', 'error', '2026-11-05');
    expect(sent[0]!.url).toContain('startDate=2026-11-02&endDate=2026-11-05');
  });
  it('stops waiting when aborted, so shutdown is not delayed', async () => {
    const ac = new AbortController();
    const c = new BrevoClient({ apiKey: 'k', signal: ac.signal, fetch: (async () => new Response('{"events":[]}')) as typeof fetch });
    await c.listEvents('2026-11-02', 'error');
    const second = c.listEvents('2026-11-02', 'blocked');
    ac.abort();
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
  });
});
