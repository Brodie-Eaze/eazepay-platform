/**
 * LabelBackfillJob — the DS/ML outcome-label backfill (Wave 1).
 *
 * DB-free: a fake PrismaClient evaluates the JS-equivalent of each label
 * pass's $queryRaw predicate against an in-memory `decision_events` +
 * application/offer store, and a single $executeRaw applies the idempotent
 * `outcome_status IS NULL`-guarded UPDATE. This asserts the JS-equivalent
 * behaviour without spinning up Postgres (the real PG integration lives in
 * apps/api e2e). Mirrors services/webhook/test/dispatcher-ordering.spec.ts.
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { LabelBackfillJob, type LabelBackfillOptions } from '../src/decision/label-backfill.job.js';

// ── In-memory fixture model ──────────────────────────────────────────────────

interface AppRow {
  id: string;
  status: string;
  decision_at: Date | null;
}
interface OfferRow {
  application_id: string;
  status: string;
  amount_cents: bigint;
  rank: number;
  expires_at: Date;
}
interface EventRow {
  id: string;
  decision_id: string;
  // ── Immutable feature columns (must NEVER be touched by the job) ──
  feature_vector_json: Record<string, unknown>;
  propensity_score: number;
  config_version: string;
  // ── The 3 mutable label columns ──
  outcome_status: string | null;
  outcome_at: Date | null;
  funded_amount_cents: bigint | null;
}

interface Store {
  apps: AppRow[];
  offers: OfferRow[];
  /** decision_id → application_id (the decision_records join). */
  decisions: Map<string, string>;
  events: EventRow[];
}

/**
 * A fake PrismaClient whose $queryRaw runs the JS-equivalent of each pass's
 * SELECT (joining events→decisions→apps→offers) and whose $executeRaw applies
 * the guarded UPDATE. The job calls `Prisma.sql\`...\`` template tags which
 * arrive here as the tagged-template `strings`+`values`; we don't parse the
 * SQL — we dispatch on which pass is running by sniffing a marker token in the
 * query text, then run the matching in-memory predicate.
 */
function makePrisma(store: Store) {
  const now = Date.now();

  const queryRaw = async (sql: {
    strings?: TemplateStringsArray;
    sql?: string;
    values?: unknown[];
  }) => {
    // Prisma.sql produces an object carrying the assembled text in `.sql` (or,
    // when passed a raw tagged template, `.strings`). Reconstruct the text.
    const text = (sql.sql ?? (sql.strings ? sql.strings.join(' ') : '')).toString();
    const appById = (id: string) => store.apps.find((a) => a.id === id) ?? null;
    const appForEvent = (e: EventRow): AppRow | null => {
      const appId = store.decisions.get(e.decision_id);
      return appId ? appById(appId) : null;
    };

    if (text.includes("a.status = 'funded'")) {
      return store.events
        .filter((e) => e.outcome_status === null)
        .map((e) => ({ e, a: appForEvent(e) }))
        .filter(({ a }) => a !== null && a.status === 'funded' && a.decision_at !== null)
        .map(({ e, a }) => {
          const booked = store.offers
            .filter((o) => o.application_id === a!.id && o.status === 'accepted')
            .sort((x, y) => x.rank - y.rank)[0];
          return {
            event_id: e.id,
            outcome_at: a!.decision_at as Date,
            funded_amount_cents: booked ? booked.amount_cents : null,
          };
        });
    }

    if (text.includes("a.status = 'declined'")) {
      return store.events
        .filter((e) => e.outcome_status === null)
        .map((e) => ({ e, a: appForEvent(e) }))
        .filter(({ a }) => a !== null && a.status === 'declined' && a.decision_at !== null)
        .map(({ e, a }) => ({ event_id: e.id, outcome_at: a!.decision_at as Date }));
    }

    if (text.includes("a.status = 'offers_presented'")) {
      // Abandoned: all offers expired + decision older than the cutoff (the
      // cutoff arrives as a bound Date value; recompute the HAVING in JS).
      const cutoff =
        (sql.values?.find((v) => v instanceof Date) as Date | undefined) ?? new Date(0);
      return store.events
        .filter((e) => e.outcome_status === null)
        .map((e) => ({ e, a: appForEvent(e) }))
        .filter(
          ({ a }) =>
            a !== null &&
            a.status === 'offers_presented' &&
            a.decision_at !== null &&
            a.decision_at.getTime() < cutoff.getTime(),
        )
        .map(({ e, a }) => {
          const appOffers = store.offers.filter((o) => o.application_id === a!.id);
          if (appOffers.length === 0) return null; // JOIN offers → no rows
          const maxExpiry = Math.max(...appOffers.map((o) => o.expires_at.getTime()));
          if (maxExpiry >= now) return null; // HAVING MAX(expires_at) < now()
          return { event_id: e.id, outcome_at: new Date(maxExpiry) };
        })
        .filter((r): r is { event_id: string; outcome_at: Date } => r !== null);
    }

    throw new Error(`unexpected queryRaw: ${text}`);
  };

  // $executeRaw receives a Prisma.Sql object (bulk VALUES UPDATE pattern).
  // Sniff the sql text to determine which status is being written, then
  // parse the values array in strides matching the VALUES column count.
  const executeRaw = async (sqlObj: unknown) => {
    const { sql, values } = sqlObj as { sql: string; values: readonly unknown[] };
    let status: string;
    let stride: number;
    if (sql.includes("= 'funded'")) {
      status = 'funded';
      stride = 3; // (id::uuid, outcome_at::timestamptz, funded_amount_cents::bigint)
    } else if (sql.includes("= 'declined'")) {
      status = 'declined';
      stride = 2; // (id::uuid, outcome_at::timestamptz)
    } else if (sql.includes("= 'abandoned'")) {
      status = 'abandoned';
      stride = 2;
    } else {
      throw new Error(`unexpected executeRaw SQL: ${sql}`);
    }
    let count = 0;
    for (let i = 0; i < values.length; i += stride) {
      const eventId = values[i] as string;
      const outcomeAt = values[i + 1] as Date;
      const fundedAmountCents = stride === 3 ? (values[i + 2] as bigint | null) : null;
      const row = store.events.find((e) => e.id === eventId);
      if (!row || row.outcome_status !== null) continue;
      row.outcome_status = status;
      row.outcome_at = outcomeAt;
      row.funded_amount_cents = fundedAmountCents;
      count++;
    }
    return count;
  };

  return { $queryRaw: queryRaw, $executeRaw: executeRaw } as never;
}

// ── Fixture builders ─────────────────────────────────────────────────────────

const FEATURES = { tier: 'B', ficoBand: 720, dti: 0.3 };

function freshEvent(id: string, decisionId: string): EventRow {
  return {
    id,
    decision_id: decisionId,
    feature_vector_json: { ...FEATURES },
    propensity_score: 55,
    config_version: 'cfg_v1',
    outcome_status: null,
    outcome_at: null,
    funded_amount_cents: null,
  };
}

function baseStore(): Store {
  return { apps: [], offers: [], decisions: new Map(), events: [] };
}

function makeJob(store: Store, options: LabelBackfillOptions | null = null): LabelBackfillJob {
  return new LabelBackfillJob(makePrisma(store), options);
}

describe('LabelBackfillJob', () => {
  let store: Store;
  beforeEach(() => {
    store = baseStore();
  });

  it("labels a funded application's decision_event with status + booked amount", async () => {
    const fundedAt = new Date('2026-06-10T12:00:00.000Z');
    store.apps.push({ id: 'app_f', status: 'funded', decision_at: fundedAt });
    store.offers.push({
      application_id: 'app_f',
      status: 'accepted',
      amount_cents: 1_234_500n,
      rank: 1,
      expires_at: new Date('2026-06-20T00:00:00.000Z'),
    });
    store.decisions.set('dec_f', 'app_f');
    store.events.push(freshEvent('evt_f', 'dec_f'));

    const result = await makeJob(store).run();

    const evt = store.events[0];
    expect(evt.outcome_status).toBe('funded');
    expect(evt.outcome_at).toEqual(fundedAt);
    expect(evt.funded_amount_cents).toBe(1_234_500n);
    expect(result.byStatus.funded).toBe(1);
  });

  it("labels a declined application's decision_event with status='declined' and null amount", async () => {
    const declinedAt = new Date('2026-06-11T09:00:00.000Z');
    store.apps.push({ id: 'app_d', status: 'declined', decision_at: declinedAt });
    store.decisions.set('dec_d', 'app_d');
    store.events.push(freshEvent('evt_d', 'dec_d'));

    const result = await makeJob(store).run();

    const evt = store.events[0];
    expect(evt.outcome_status).toBe('declined');
    expect(evt.outcome_at).toEqual(declinedAt);
    expect(evt.funded_amount_cents).toBeNull();
    expect(result.byStatus.declined).toBe(1);
  });

  it('is idempotent — a re-run does NOT relabel an already-labelled row', async () => {
    const fundedAt = new Date('2026-06-10T12:00:00.000Z');
    store.apps.push({ id: 'app_f', status: 'funded', decision_at: fundedAt });
    store.offers.push({
      application_id: 'app_f',
      status: 'accepted',
      amount_cents: 999_900n,
      rank: 1,
      expires_at: new Date('2026-06-20T00:00:00.000Z'),
    });
    store.decisions.set('dec_f', 'app_f');
    store.events.push(freshEvent('evt_f', 'dec_f'));

    const job = makeJob(store);
    const first = await job.run();
    expect(first.labelled).toBe(1);

    // Mutate the label out-of-band to a sentinel; the WHERE outcome_status IS
    // NULL guard must leave it untouched on the second run.
    store.events[0].funded_amount_cents = 1n; // pretend a later value; must not be overwritten
    const second = await job.run();

    expect(second.labelled).toBe(0);
    expect(second.byStatus.funded).toBe(0);
    expect(store.events[0].outcome_status).toBe('funded'); // unchanged
    expect(store.events[0].funded_amount_cents).toBe(1n); // NOT overwritten — guard held
  });

  it('never mutates the immutable feature columns', async () => {
    const fundedAt = new Date('2026-06-10T12:00:00.000Z');
    store.apps.push({ id: 'app_f', status: 'funded', decision_at: fundedAt });
    store.offers.push({
      application_id: 'app_f',
      status: 'accepted',
      amount_cents: 500_000n,
      rank: 1,
      expires_at: new Date('2026-06-20T00:00:00.000Z'),
    });
    store.decisions.set('dec_f', 'app_f');
    const evt = freshEvent('evt_f', 'dec_f');
    const featuresBefore = JSON.stringify(evt.feature_vector_json);
    const scoreBefore = evt.propensity_score;
    const cfgBefore = evt.config_version;
    store.events.push(evt);

    await makeJob(store).run();

    expect(JSON.stringify(store.events[0].feature_vector_json)).toBe(featuresBefore);
    expect(store.events[0].propensity_score).toBe(scoreBefore);
    expect(store.events[0].config_version).toBe(cfgBefore);
  });

  it('writes NO PII — the update payload is status + timestamp + amount only', async () => {
    // Spy on $executeRaw to capture the exact bound values the job writes.
    const captured: unknown[][] = [];
    const fundedAt = new Date('2026-06-10T12:00:00.000Z');
    store.apps.push({ id: 'app_f', status: 'funded', decision_at: fundedAt });
    store.offers.push({
      application_id: 'app_f',
      status: 'accepted',
      amount_cents: 700_000n,
      rank: 1,
      expires_at: new Date('2026-06-20T00:00:00.000Z'),
    });
    store.decisions.set('dec_f', 'app_f');
    store.events.push(freshEvent('evt_f', 'dec_f'));

    const prisma = makePrisma(store) as {
      $queryRaw: (...a: unknown[]) => Promise<unknown>;
      $executeRaw: (sqlObj: unknown) => Promise<number>;
    };
    const realExec = prisma.$executeRaw;
    // Bulk UPDATE: $executeRaw receives a Prisma.Sql object; bound values are
    // in .values — no status string (it's hardcoded in the SQL text).
    prisma.$executeRaw = async (sqlObj: unknown) => {
      const { values } = sqlObj as { values: readonly unknown[] };
      captured.push([...values]);
      return realExec(sqlObj);
    };
    const job = new LabelBackfillJob(prisma as never, null);

    await job.run();

    // Exactly one batch write; bound values are [eventId, outcomeAt, fundedAmountCents].
    expect(captured).toHaveLength(1);
    const [eventId, outcomeAt, amount] = captured[0];
    expect(eventId).toBe('evt_f');
    expect(outcomeAt).toEqual(fundedAt);
    expect(amount).toBe(700_000n);
    // No consumer identifier / prohibited-basis field anywhere in the payload.
    const serialized = JSON.stringify(captured[0], (_k, v) =>
      typeof v === 'bigint' ? v.toString() : v,
    );
    expect(serialized).not.toMatch(/ssn|dob|name|email|phone|address|userId|fico|dti|income/i);
  });

  it('returns the correct { labelled, byStatus } counts across mixed outcomes', async () => {
    // 2 funded, 1 declined, 1 still in offers_presented (not labelled — default
    // abandonment OFF).
    const t = new Date('2026-06-10T00:00:00.000Z');
    store.apps.push(
      { id: 'app_f1', status: 'funded', decision_at: t },
      { id: 'app_f2', status: 'funded', decision_at: t },
      { id: 'app_d1', status: 'declined', decision_at: t },
      { id: 'app_o1', status: 'offers_presented', decision_at: t },
    );
    store.offers.push(
      { application_id: 'app_f1', status: 'accepted', amount_cents: 100n, rank: 1, expires_at: t },
      { application_id: 'app_f2', status: 'accepted', amount_cents: 200n, rank: 1, expires_at: t },
    );
    store.decisions.set('dec_f1', 'app_f1');
    store.decisions.set('dec_f2', 'app_f2');
    store.decisions.set('dec_d1', 'app_d1');
    store.decisions.set('dec_o1', 'app_o1');
    store.events.push(
      freshEvent('evt_f1', 'dec_f1'),
      freshEvent('evt_f2', 'dec_f2'),
      freshEvent('evt_d1', 'dec_d1'),
      freshEvent('evt_o1', 'dec_o1'),
    );

    const result = await makeJob(store).run();

    expect(result.labelled).toBe(3);
    expect(result.byStatus.funded).toBe(2);
    expect(result.byStatus.declined).toBe(1);
    // abandonment OFF by default → key not present, the o1 event stays NULL.
    expect(result.byStatus.abandoned).toBeUndefined();
    expect(store.events.find((e) => e.id === 'evt_o1')!.outcome_status).toBeNull();
  });

  it('labels abandoned only when opted in: all offers expired + past the quiet window', async () => {
    // decision_at 40 days ago, both offers expired in the past → abandoned.
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const expired = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const laterExpired = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    store.apps.push({ id: 'app_ab', status: 'offers_presented', decision_at: longAgo });
    store.offers.push(
      {
        application_id: 'app_ab',
        status: 'presented',
        amount_cents: 1n,
        rank: 1,
        expires_at: expired,
      },
      {
        application_id: 'app_ab',
        status: 'presented',
        amount_cents: 2n,
        rank: 2,
        expires_at: laterExpired,
      },
    );
    store.decisions.set('dec_ab', 'app_ab');
    store.events.push(freshEvent('evt_ab', 'dec_ab'));

    const result = await makeJob(store, { abandonedEnabled: true, abandonedAfterDays: 30 }).run();

    expect(result.byStatus.abandoned).toBe(1);
    const evt = store.events[0];
    expect(evt.outcome_status).toBe('abandoned');
    expect(evt.outcome_at).toEqual(laterExpired); // latest expiry
    expect(evt.funded_amount_cents).toBeNull();
  });

  it('does NOT label abandoned when an offer is still live (within window)', async () => {
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const stillLive = new Date(Date.now() + 24 * 60 * 60 * 1000); // expires tomorrow
    store.apps.push({ id: 'app_live', status: 'offers_presented', decision_at: longAgo });
    store.offers.push({
      application_id: 'app_live',
      status: 'presented',
      amount_cents: 1n,
      rank: 1,
      expires_at: stillLive,
    });
    store.decisions.set('dec_live', 'app_live');
    store.events.push(freshEvent('evt_live', 'dec_live'));

    const result = await makeJob(store, { abandonedEnabled: true }).run();

    expect(result.byStatus.abandoned).toBe(0);
    expect(store.events[0].outcome_status).toBeNull();
  });

  it('does NOT label abandoned within the quiet window even when offers expired', async () => {
    // decision_at only 5 days ago (< 30d default) → still quiet, not abandoned.
    const recent = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const expired = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
    store.apps.push({ id: 'app_recent', status: 'offers_presented', decision_at: recent });
    store.offers.push({
      application_id: 'app_recent',
      status: 'presented',
      amount_cents: 1n,
      rank: 1,
      expires_at: expired,
    });
    store.decisions.set('dec_recent', 'app_recent');
    store.events.push(freshEvent('evt_recent', 'dec_recent'));

    const result = await makeJob(store, { abandonedEnabled: true }).run();

    expect(result.byStatus.abandoned).toBe(0);
    expect(store.events[0].outcome_status).toBeNull();
  });

  it('continues past a failing pass (best-effort) and returns 0 for it', async () => {
    // Make the funded SELECT throw; declined should still run and label.
    const declinedAt = new Date('2026-06-11T00:00:00.000Z');
    store.apps.push({ id: 'app_d', status: 'declined', decision_at: declinedAt });
    store.decisions.set('dec_d', 'app_d');
    store.events.push(freshEvent('evt_d', 'dec_d'));

    const prisma = makePrisma(store) as {
      $queryRaw: (sql: {
        sql?: string;
        strings?: TemplateStringsArray;
        values?: unknown[];
      }) => Promise<unknown>;
      $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<number>;
    };
    const realQuery = prisma.$queryRaw;
    prisma.$queryRaw = async (sql) => {
      const text = (sql.sql ?? (sql.strings ? sql.strings.join(' ') : '')).toString();
      if (text.includes("a.status = 'funded'")) throw new Error('boom');
      return realQuery(sql);
    };
    const job = new LabelBackfillJob(prisma as never, null);

    const result = await job.run();

    expect(result.byStatus.funded).toBe(0); // failed pass → 0, swallowed
    expect(result.byStatus.declined).toBe(1); // unaffected
    expect(store.events[0].outcome_status).toBe('declined');
  });
});
