import { setTimeout as delay } from 'node:timers/promises';

export interface BrevoEvent { date: string; from: string; subject: string; messageId: string }

export interface BrevoDeliveryEvent extends BrevoEvent { event: string; email?: string; reason?: string }

export type BrevoErrorReason = 'http_4xx' | 'http_429' | 'http_5xx' | 'timeout' | 'network' | 'parse';

/** True when a rate-limit wait was cancelled because the process is shutting down. */
export const isShutdown = (e: unknown): boolean => (e as { name?: string }).name === 'AbortError';

export class BrevoError extends Error {
  constructor(readonly reason: BrevoErrorReason, message: string) {
    super(message);
    this.name = 'BrevoError';
  }
}

const PAGE = 500;
const MAX_PAGES = 200;   // 100k events per query; guards against an API that ignores offset
const EVENTS_ROUTE = '/smtp/statistics/events';
/** Brevo allows 5 requests per minute (and 2 per second) on the events endpoint on the free plan. */
const EVENTS_MIN_INTERVAL_MS = 13_000;

export class BrevoClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly eventsMinIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<unknown>;
  private lastEventsRequest = -Infinity;

  constructor(opts: {
    apiKey: string; baseUrl?: string; fetch?: typeof fetch; timeoutMs?: number;
    /** Minimum gap between two requests to the events endpoint. */
    eventsMinIntervalMs?: number;
    /** Cancels a pending rate-limit wait (shutdown). */
    signal?: AbortSignal;
    now?: () => number; sleep?: (ms: number) => Promise<unknown>;
  }) {
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl ?? 'https://api.brevo.com/v3';
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.eventsMinIntervalMs = opts.eventsMinIntervalMs ?? EVENTS_MIN_INTERVAL_MS;
    this.now = opts.now ?? (() => performance.now());
    this.sleep = opts.sleep ?? ((ms) => delay(ms, undefined, { signal: opts.signal }));
  }

  /** Waits until the events endpoint may be called again. Calls are sequential, so no queue is needed. */
  private async throttleEvents(): Promise<void> {
    const wait = this.lastEventsRequest + this.eventsMinIntervalMs - this.now();
    if (wait > 0) await this.sleep(wait);
    this.lastEventsRequest = this.now();
  }

  private async get(path: string): Promise<any> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        headers: { 'api-key': this.apiKey, accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const name = (e as { name?: string }).name;
      if (name === 'TimeoutError' || name === 'AbortError') throw new BrevoError('timeout', `Brevo request timed out: ${path.split('?')[0]}`);
      throw new BrevoError('network', `Brevo request failed: ${path.split('?')[0]}`);
    }
    const route = path.split('?')[0];
    if (res.status >= 400) await res.body?.cancel().catch(() => {});
    if (res.status === 429) throw new BrevoError('http_429', `Brevo rate limited (429): ${route}`);
    if (res.status >= 500) throw new BrevoError('http_5xx', `Brevo server error (${res.status}): ${route}`);
    if (res.status >= 400) throw new BrevoError('http_4xx', `Brevo client error (${res.status}): ${route}`);
    try {
      return JSON.parse(await res.text());
    } catch {
      throw new BrevoError('parse', `Brevo returned invalid JSON: ${route}`);
    }
  }

  async getAccount(): Promise<{ timezone: string; remainingCredits: number | null }> {
    const d = await this.get('/account');
    const plan = Array.isArray(d.plan) ? d.plan.find((p: any) => p?.creditsType === 'sendLimit') : undefined;
    return {
      timezone: d.dateTimePreferences?.timezone ?? 'UTC',
      remainingCredits: typeof plan?.credits === 'number' ? plan.credits : null,
    };
  }

  async getSentCount(day: string, tag?: string): Promise<number> {
    const q = `startDate=${day}&endDate=${day}${tag ? `&tag=${encodeURIComponent(tag)}` : ''}`;
    const d = await this.get(`/smtp/statistics/aggregatedReport?${q}`);
    if (typeof d.requests !== 'number') throw new BrevoError('parse', 'Brevo report has no "requests" field');
    return d.requests;
  }

  async listSendEvents(day: string): Promise<BrevoEvent[]> {
    return this.listEvents(day, 'requests');
  }

  /**
   * All events of one type from `day` to `endDay` inclusive (account timezone days), 500 per page,
   * deduplicated by message id + date. Rate limited, so a call can take a while.
   */
  async listEvents(day: string, event: string, endDay = day): Promise<BrevoDeliveryEvent[]> {
    const seen = new Set<string>();
    const all: BrevoDeliveryEvent[] = [];
    for (let pageNo = 0; pageNo < MAX_PAGES; pageNo++) {
      await this.throttleEvents();
      const d = await this.get(`${EVENTS_ROUTE}?startDate=${day}&endDate=${endDay}&event=${encodeURIComponent(event)}&limit=${PAGE}&offset=${pageNo * PAGE}`);
      const page: any[] = Array.isArray(d.events) ? d.events : [];
      for (const e of page) {
        const key = `${e.messageId}|${e.date}|${e.email ?? ''}`;
        if (seen.has(key)) continue;   // offsets can shift while new events arrive
        seen.add(key);
        all.push({ date: e.date, from: e.from, subject: e.subject, messageId: e.messageId, event: e.event ?? event, email: e.email, reason: e.reason });
      }
      if (page.length < PAGE) return all;
    }
    throw new BrevoError('parse', `Brevo event listing exceeded ${MAX_PAGES} pages`);
  }
}
