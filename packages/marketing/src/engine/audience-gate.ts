import { explainAudience } from '../audience/builder';
import type { AudienceSource } from '../audience/source';
import type { createAudienceStore } from '../audience/store';
import type { AudienceMembership, Queryable } from './engine';

const SYSTEM_USER = 'system';
const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 500;

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// The frozen list of a snapshot-mode audience doubles as the fallback; a live-mode audience has none.
const SNAPSHOT_ADD_SQL = `INSERT INTO marketing.audience_snapshot_ids (audience_id, snapshot_version, profile_id)
  SELECT id, snapshot_version, $2 FROM marketing.audiences
  WHERE id = $1::uuid AND mode = 'snapshot' AND snapshot_version IS NOT NULL
  ON CONFLICT DO NOTHING`;
const SNAPSHOT_REMOVE_SQL = `DELETE FROM marketing.audience_snapshot_ids s USING marketing.audiences a
  WHERE a.id = s.audience_id AND s.snapshot_version = a.snapshot_version
  AND s.audience_id = $1::uuid AND s.profile_id = $2`;
const SNAPSHOT_READ_SQL = `SELECT 1 FROM marketing.audience_snapshot_ids s
  JOIN marketing.audiences a ON a.id = s.audience_id AND s.snapshot_version = a.snapshot_version
  WHERE s.audience_id = $1::uuid AND s.profile_id = $2`;

// Live check at trigger time. Failures are retried with exponential backoff (500ms, 1s, 2s).
// Every successful answer updates the audience's snapshot; if the source stays down, the
// snapshot decides, and an audience without one answers "not a member": a missed enrollment is better than messaging
// someone outside the audience.
export function createAudienceGate(deps: {
  audiences: Pick<
    ReturnType<typeof createAudienceStore>,
    'definition' | 'listMembership'
  >;
  source: (projectId: string) => Promise<AudienceSource | null>;
  sql: Queryable;
  log: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
}): AudienceMembership {
  const sleep = deps.sleep ?? wait;
  async function check(
    projectId: string,
    audienceId: string,
    profileId: string
  ) {
    const source = await deps.source(projectId);
    if (!source) {
      return false;
    }
    const ctx = { projectId, userId: SYSTEM_USER };
    const [definition, lists] = await Promise.all([
      deps.audiences.definition(ctx, audienceId),
      deps.audiences.listMembership(ctx, audienceId, profileId),
    ]);
    const verdict = await explainAudience(
      source,
      { ...definition, ...lists },
      profileId
    );
    const member = verdict.verdict === 'in';
    await deps.sql
      .$executeRawUnsafe(
        member ? SNAPSHOT_ADD_SQL : SNAPSHOT_REMOVE_SQL,
        audienceId,
        profileId
      )
      .catch((error: unknown) =>
        deps.log(`audience snapshot update failed: ${String(error)}`)
      );
    return member;
  }

  async function inSnapshot(audienceId: string, profileId: string) {
    const rows = await deps.sql
      .$queryRawUnsafe<unknown[]>(SNAPSHOT_READ_SQL, audienceId, profileId)
      .catch(() => []);
    return rows.length > 0;
  }

  return async (projectId, audienceId, profileId) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await check(projectId, audienceId, profileId);
      } catch (error) {
        if (attempt >= MAX_RETRIES) {
          const member = await inSnapshot(audienceId, profileId);
          deps.log(
            `audience check failed for ${audienceId}, using snapshot (${member}): ${error instanceof Error ? error.message : 'unknown error'}`
          );
          return member;
        }
        await sleep(BASE_BACKOFF_MS * 2 ** attempt);
      }
    }
  };
}
