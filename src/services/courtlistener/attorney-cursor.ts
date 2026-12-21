/**
 * @fileoverview Stateless progress for one parties page across attorney roster windows.
 * @module services/courtlistener/attorney-cursor
 */
import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';

const Progress = z.strictObject({
  cursor: z.string().min(1),
  remaining: z.array(z.int()).min(1),
  fromStart: z.boolean(),
});

function invalidCursor() {
  return validationError(
    'Invalid or stale attorney_cursor for this docket and parties page. Omit attorney_cursor to restart the roster on this page.',
    { reason: 'invalid_attorney_cursor', retryable: false },
  );
}

/** Authenticate both the upstream position and the evidence needed to assert absence. */
export function createAttorneyCursor(
  secret: string,
  docketId: number,
  partiesCursor: string | undefined,
  parties: { id: number; attorneys: { attorney_id: number }[] }[],
) {
  const ids = new Set(parties.flatMap((p) => p.attorneys.map((a) => a.attorney_id)));
  function signature(payload: string) {
    const page = parties.map((p) => [
      p.id,
      p.attorneys.map((a) => a.attorney_id).sort((a, b) => a - b),
    ]);
    return createHmac('sha256', secret)
      .update('courtlistener/attorney-cursor/v1\0')
      .update(JSON.stringify([docketId, partiesCursor, page]))
      .update(payload)
      .digest();
  }

  return {
    resume(token?: string) {
      // v0.10.1 passed through CourtListener's raw cursors without any history.
      if (!token?.includes('.')) {
        return { cursor: token ?? null, unresolved: ids, fromStart: token === undefined };
      }
      const [version, payload, tag, extra] = token.split('.');
      if (version !== 'ar1' || !payload || !tag || extra !== undefined) throw invalidCursor();
      const expected = signature(payload);
      const actual = Buffer.from(tag, 'base64url');
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected) ||
        actual.toString('base64url') !== tag
      )
        throw invalidCursor();
      const progress = Progress.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString()));
      if (!progress.success || !progress.data.remaining.every((id) => ids.has(id)))
        throw invalidCursor();
      const { cursor, remaining, fromStart } = progress.data;
      return { cursor, unresolved: new Set(remaining), fromStart };
    },
    encode(progress: z.infer<typeof Progress>) {
      const payload = Buffer.from(JSON.stringify(progress)).toString('base64url');
      return `ar1.${payload}.${signature(payload).toString('base64url')}`;
    },
  };
}
