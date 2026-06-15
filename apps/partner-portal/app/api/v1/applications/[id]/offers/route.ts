import { NextResponse, type NextRequest } from 'next/server';
import {
  assertResourceOwnership,
  requirePartnerSession,
} from '../../../../../../lib/server-guards';

/**
 * List offers for an application — `GET /api/v1/applications/[id]/offers`.
 *
 * SEC-C6: previously no auth whatsoever — served mock lender data
 * (real product IDs, APR bands, SLA timings from SAMPLE_LENDERS) from
 * a production-path route to any unauthenticated caller.
 *
 * Fixed:
 *   1. `requirePartnerSession` — 401 on no session.
 *   2. `assertResourceOwnership` — 404 on mismatch / not-found.
 *   3. Mock data removed entirely. The real DB query is not yet
 *      implemented; return 501 rather than serving fixture lender data
 *      from a guarded production route.
 *
 * When the orchestration results table is wired, replace the 501 with
 * a SELECT on `offers WHERE application_id = $1 AND partner_id = $auth`
 * using the ownership-verified application record.
 */
export async function GET(req: NextRequest, ctx: { params: { id: string } }) {
  // SEC-C6-1: session gate — 401 if not authenticated.
  const guard = await requirePartnerSession(req);
  if (guard instanceof NextResponse) return guard;

  // SEC-C6-2: ownership — application must belong to this partner.
  // 404 on mismatch to avoid confirming existence of foreign resources.
  const ownership = await assertResourceOwnership(guard, ctx.params.id, 'application');
  if (ownership) return ownership;

  // Real offers query not yet implemented. Return 501 rather than
  // serving mock lender data from a production route.
  return NextResponse.json(
    {
      type: 'about:blank',
      title: 'Not Implemented',
      status: 501,
      code: 'not_implemented',
      detail: 'Offer retrieval from the orchestration results store is not yet implemented.',
      instance: `/api/v1/applications/${ctx.params.id}/offers`,
    },
    { status: 501 },
  );
}
