import { describe, it, expect } from 'vitest';
import { pollEvents, newEventsState, type Deps } from '../src/main.js';
import { EventTracker } from '../src/events.js';
import { BrevoError, type BrevoClient, type BrevoDeliveryEvent } from '../src/brevo.js';
import type { Config } from '../src/config.js';
import type { LogSink } from '../src/logs.js';
import type { Telemetry } from '../src/telemetry.js';

const cfg = (over: Partial<Config['events']> = {}): Config => ({
  logs: true, intervalSeconds: 300, otlp: { endpoint: 'http://x' },
  events: { enabled: true, types: ['error', 'softBounces'], intervalSeconds: 900, includeSubject: true, includeRecipientDomain: true, ...over },
  accounts: [{ name: 'main', apiKey: 'k', dailyLimit: 300, timezone: 'Europe/Berlin', rules: [{ app: 'site', sender: 'noreply@example.com' }] }],
});
const ev = (id: string, event = 'error', o: Partial<BrevoDeliveryEvent> = {}): BrevoDeliveryEvent => ({
  date: '2026-11-02T10:43:00.000+01:00', event, from: 'noreply@example.com', subject: 'Website enquiry', messageId: id,
  email: 'jane.doe@private.example', reason: 'sender not valid', ...o,
});

function harness(events: Record<string, BrevoDeliveryEvent[]>, clock = { t: Date.parse('2026-11-02T12:00:00Z') }) {
  const emitted: { level: string; body: string; attrs: Record<string, unknown> }[] = [];
  const failures: Map<string, number>[] = [];
  const errors: string[] = [];
  const logsOut: Record<string, unknown>[] = [];
  const exp = { failures: 0, failNextFlush: false };
  const client = { getAccount: async () => ({ timezone: 'Europe/Berlin', remainingCredits: 1 }),
    listEvents: async (_d: string, t: string) => events[t] ?? [] } as unknown as BrevoClient;
  const tracker = new EventTracker();
  const deps: Deps = {
    clientFor: () => client, trackerFor: () => tracker,
    telemetry: { recordFailures: (_a: string, c: Map<string, number>) => failures.push(c), recordError: (a: string, r: string) => errors.push(`${a}:${r}`) } as unknown as Telemetry,
    logs: { emit: (level: string, body: string, attrs?: Record<string, unknown>) => emitted.push({ level, body, attrs: attrs ?? {} }),
      flush: async () => { if (exp.failNextFlush) { exp.failures++; exp.failNextFlush = false; } }, exportFailures: () => exp.failures, shutdown: async () => {} } as unknown as LogSink,
    now: () => new Date(clock.t), log: (e) => logsOut.push(e),
  };
  return { deps, emitted, failures, errors, logsOut, clock, exp, tracker };
}

describe('pollEvents', () => {
  it('baselines the first run, then emits only new failures, once', async () => {
    const h = harness({ error: [ev('a')] });
    const state = newEventsState();
    await pollEvents(cfg(), h.deps, state);
    expect(h.emitted).toHaveLength(0);                       // baseline
    h.clock.t += 901_000;
    await pollEvents(cfg(), h.deps, state);
    expect(h.emitted).toHaveLength(0);                       // nothing new
  });
  it('emits a new failure with severity, app and no recipient local part', async () => {
    const events: Record<string, BrevoDeliveryEvent[]> = { error: [ev('a')] };
    const h = harness(events);
    const state = newEventsState();
    await pollEvents(cfg(), h.deps, state);
    events.error = [ev('a'), ev('b')];
    h.clock.t += 901_000;
    await pollEvents(cfg(), h.deps, state);
    expect(h.emitted).toHaveLength(1);
    const r = h.emitted[0]!;
    expect(r.level).toBe('error');
    expect(r.attrs).toMatchObject({ 'brevo.event': 'error', 'brevo.message_id': 'b', app: 'site', 'recipient.domain': 'private.example', 'email.subject': 'Website enquiry' });
    expect(JSON.stringify(r)).not.toMatch(/jane/i);
  });
  it('honours includeSubject=false and includeRecipientDomain=false', async () => {
    const events: Record<string, BrevoDeliveryEvent[]> = {};
    const h = harness(events); const state = newEventsState();
    const c = cfg({ includeSubject: false, includeRecipientDomain: false });
    await pollEvents(c, h.deps, state);
    events.error = [ev('x')]; h.clock.t += 901_000;
    await pollEvents(c, h.deps, state);
    expect(Object.keys(h.emitted[0]!.attrs)).not.toContain('email.subject');
    expect(Object.keys(h.emitted[0]!.attrs)).not.toContain('recipient.domain');
  });
  it('attributes unmatched senders to "unattributed"', async () => {
    const events: Record<string, BrevoDeliveryEvent[]> = {};
    const h = harness(events); const state = newEventsState();
    await pollEvents(cfg(), h.deps, state);
    events.softBounces = [ev('s', 'softBounces', { from: 'other@example.com' })]; h.clock.t += 901_000;
    await pollEvents(cfg(), h.deps, state);
    expect(h.emitted[0]).toMatchObject({ level: 'warn', attrs: { app: 'unattributed' } });
  });
  it('reports today\'s counts per type, zeros included', async () => {
    const h = harness({ error: [ev('a'), ev('b')] });
    await pollEvents(cfg(), h.deps, newEventsState());
    expect(Object.fromEntries(h.failures[0]!)).toEqual({ error: 2, softBounces: 0 });
  });
  it('respects the events interval', async () => {
    const h = harness({}); const state = newEventsState();
    await pollEvents(cfg(), h.deps, state);
    await pollEvents(cfg(), h.deps, state);
    expect(h.failures).toHaveLength(1);
  });
  it('does nothing when disabled', async () => {
    const h = harness({ error: [ev('a')] });
    await pollEvents(cfg({ enabled: false }), h.deps, newEventsState());
    expect(h.failures).toHaveLength(0);
  });
  it('counts a Brevo failure as events_<reason> and keeps going', async () => {
    const h = harness({});
    (h.deps.clientFor('' as never) as unknown as { listEvents: unknown }).listEvents = async () => { throw new BrevoError('http_429', 'x'); };
    await pollEvents(cfg(), h.deps, newEventsState());
    expect(h.errors).toEqual(['main:events_http_429']);
  });
  it('reads from the previous day once when the local day rolls over', async () => {
    const asked: string[] = [];
    const h = harness({}, { t: Date.parse('2026-11-02T22:30:00Z') });
    (h.deps.clientFor('' as never) as unknown as { listEvents: unknown }).listEvents = async (from: string, _t: string, to: string) => { asked.push(`${from}..${to}`); return []; };
    const state = newEventsState();
    await pollEvents(cfg(), h.deps, state);
    h.clock.t = Date.parse('2026-11-03T00:30:00Z');            // 01:30 next day in Berlin, also the 3rd in UTC
    await pollEvents(cfg(), h.deps, state);
    // one request per type and poll, however many days the range covers
    expect(asked).toEqual(['2026-11-02..2026-11-02', '2026-11-02..2026-11-02', '2026-11-02..2026-11-03', '2026-11-02..2026-11-03']);
  });
  it('backfills every missed day after an outage, counting only today in the metric', async () => {
    const events: Record<string, BrevoDeliveryEvent[]> = {};
    const h = harness(events); const state = newEventsState();
    await pollEvents(cfg(), h.deps, state);                    // 2026-11-02, baseline
    events.error = [
      ev('missed', 'error', { date: '2026-11-03T10:00:00.000+01:00' }),
      ev('today', 'error', { date: '2026-11-05T10:00:00.000+01:00' }),
    ];
    h.clock.t = Date.parse('2026-11-05T12:00:00Z');
    await pollEvents(cfg(), h.deps, state);
    expect(h.emitted.map((e) => e.attrs['brevo.message_id'])).toEqual(['missed', 'today']);
    expect(h.failures[1]!.get('error')).toBe(1);
    h.clock.t += 901_000;
    events.error = [ev('today', 'error', { date: '2026-11-05T10:00:00.000+01:00' })];
    await pollEvents(cfg(), h.deps, state);
    expect(h.emitted).toHaveLength(2);                         // nothing re-emitted
  });
  it('limits the backfill to 30 days and says so', async () => {
    const asked: string[] = [];
    const h = harness({}); const state = newEventsState();
    await pollEvents(cfg(), h.deps, state);                    // 2026-11-02
    (h.deps.clientFor('' as never) as unknown as { listEvents: unknown }).listEvents = async (from: string) => { asked.push(from); return []; };
    h.clock.t = Date.parse('2027-01-15T12:00:00Z');
    await pollEvents(cfg(), h.deps, state);
    expect(new Set(asked)).toEqual(new Set(['2026-12-16']));
    expect(h.logsOut).toContainEqual(expect.objectContaining({ level: 'warn', msg: 'event backfill truncated', from: '2026-12-16', lastPolledDay: '2026-11-02' }));
  });
  it('never asks Brevo for a day that is still in the future in UTC (00:14 Berlin)', async () => {
    const asked: string[] = [];
    const h = harness({}, { t: Date.parse('2026-11-02T23:14:00Z') });
    (h.deps.clientFor('' as never) as unknown as { listEvents: unknown }).listEvents = async (d: string) => { asked.push(d); return []; };
    await pollEvents(cfg(), h.deps, newEventsState());
    expect(new Set(asked)).toEqual(new Set(['2026-11-02']));
  });
  it('does not lose events when the OTLP log export fails: rolls back and re-emits on the next poll', async () => {
    const events: Record<string, BrevoDeliveryEvent[]> = {};
    const h = harness(events); const state = newEventsState();
    await pollEvents(cfg(), h.deps, state);                    // baseline
    events.error = [ev('lost')]; h.clock.t += 901_000;
    h.exp.failNextFlush = true;
    await pollEvents(cfg(), h.deps, state);
    expect(h.errors).toEqual(['main:events_log_export']);
    expect(h.emitted).toHaveLength(1);
    h.clock.t += 901_000;
    await pollEvents(cfg(), h.deps, state);                    // exporter healthy again
    expect(h.emitted).toHaveLength(2);                          // same event emitted again (at-least-once)
    h.clock.t += 901_000;
    await pollEvents(cfg(), h.deps, state);
    expect(h.emitted).toHaveLength(2);                          // and now committed
  });
  it('reads the previous day after a restart (--once) using the persisted last day', async () => {
    const asked: string[] = [];
    const h = harness({}, { t: Date.parse('2026-11-02T20:00:00Z') });
    (h.deps.clientFor('' as never) as unknown as { listEvents: unknown }).listEvents = async (from: string, _t: string, to: string) => { asked.push(`${from}..${to}`); return []; };
    await pollEvents(cfg(), h.deps, newEventsState());           // process 1
    asked.length = 0;
    h.clock.t = Date.parse('2026-11-03T08:00:00Z');
    await pollEvents(cfg(), h.deps, newEventsState());           // process 2: fresh in-memory state, same tracker/state file
    expect(new Set(asked)).toEqual(new Set(['2026-11-02..2026-11-03']));
  });
  it('returns the number of accounts whose events poll failed (drives the --once exit code)', async () => {
    const h = harness({});
    expect(await pollEvents(cfg(), h.deps, newEventsState())).toBe(0);
    (h.deps.clientFor('' as never) as unknown as { listEvents: unknown }).listEvents = async () => { throw new BrevoError('http_5xx', 'x'); };
    expect(await pollEvents(cfg(), h.deps, newEventsState())).toBe(1);
  });
  it('counts the queried type in the failure counts', async () => {
    const h = harness({ error: [ev('a', 'Error')] });
    await pollEvents(cfg(), h.deps, newEventsState());
    expect(h.failures[0]!.get('error')).toBe(1);
  });
  it('sends an old failure with the current time, so backends that reject old records keep it', async () => {
    const times: (Date | undefined)[] = [];
    const events: Record<string, BrevoDeliveryEvent[]> = {};
    const h = harness(events); const state = newEventsState();
    h.deps.logs!.emit = ((_l: string, _b: string, attrs: Record<string, unknown>, at?: Date) => { times.push(at); h.emitted.push({ level: _l, body: _b, attrs }); }) as LogSink['emit'];
    await pollEvents(cfg(), h.deps, state);
    h.clock.t = Date.parse('2026-11-05T12:00:00Z');
    events.error = [
      ev('old', 'error', { date: '2026-11-03T10:00:00.000+01:00' }),
      ev('recent', 'error', { date: '2026-11-05T12:30:00.000+01:00' }),
    ];
    await pollEvents(cfg(), h.deps, state);
    expect(times.map((t) => t!.toISOString())).toEqual(['2026-11-05T12:00:00.000Z', '2026-11-05T11:30:00.000Z']);
    expect(h.emitted.map((e) => e.attrs['brevo.event_time'])).toEqual(['2026-11-03T09:00:00.000Z', '2026-11-05T11:30:00.000Z']);
  });
  it('flushes in chunks so a large backfill cannot overflow the log queue', async () => {
    const events: Record<string, BrevoDeliveryEvent[]> = {};
    const h = harness(events); const state = newEventsState();
    await pollEvents(cfg(), h.deps, state);
    events.error = Array.from({ length: 4500 }, (_, i) => ev(`m${i}`));
    let queued = 0; let largest = 0;
    h.deps.logs!.emit = (() => { largest = Math.max(largest, ++queued); }) as LogSink['emit'];
    h.deps.logs!.flush = async () => { queued = 0; };
    h.clock.t += 901_000;
    await pollEvents(cfg(), h.deps, state);
    expect(largest).toBe(2000);
    expect(queued).toBe(0);
  });
  it('does not re-emit when the configured timezone differs from the Brevo account timezone', async () => {
    const events: Record<string, BrevoDeliveryEvent[]> = {};
    const h = harness(events, { t: Date.parse('2026-11-02T12:00:00Z') }); const state = newEventsState();
    const c = cfg(); c.accounts[0]!.timezone = 'UTC';
    await pollEvents(c, h.deps, state);
    events.error = [ev('night', 'error', { date: '2026-11-03T00:30:00.000+01:00' })];   // still the 2nd in UTC
    for (const t of ['2026-11-03T00:10:00Z', '2026-11-03T00:30:00Z', '2026-11-03T00:50:00Z']) {
      h.clock.t = Date.parse(t);
      await pollEvents(c, h.deps, state);
    }
    expect(h.emitted).toHaveLength(1);
  });
  it('treats a shutdown during the rate-limit wait as no error', async () => {
    const h = harness({});
    (h.deps.clientFor('' as never) as unknown as { listEvents: unknown }).listEvents = async () => { throw new DOMException('aborted', 'AbortError'); };
    expect(await pollEvents(cfg(), h.deps, newEventsState())).toBe(0);
    expect(h.errors).toEqual([]);
    expect(h.logsOut).toEqual([]);
  });
});
