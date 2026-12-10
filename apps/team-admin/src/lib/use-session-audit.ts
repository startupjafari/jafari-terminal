import type { AuditRecord, GatewaySession } from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { recordingIntegrity, type RecordingIntegrity } from './gateway';
import { useQuery, type QueryState } from './use-query';

export interface SessionAudit {
  /** Every phase 3 record of this session, oldest first. */
  records: AuditRecord[];
  denied: AuditRecord[];
  terminateRequests: AuditRecord[];
  downloads: AuditRecord[];
  started?: AuditRecord;
  end?: AuditRecord;
  integrity: RecordingIntegrity;
}

/** The audit page size the lookup asks for (the server's maximum is 500). */
const LIMIT = 500;

/**
 * What the audit log says about one gateway session. The contract has no
 * audit filter by session, so this asks for the session's kinds, member,
 * server and time window and keeps the records whose `details.sessionId`
 * matches (CONTRACT GAP: a `sessionId` filter, or `gatewayAgrees` on
 * `GatewaySession`, would make this one exact call).
 */
export function useSessionAudit(session: GatewaySession | undefined): QueryState<SessionAudit> {
  const api = useApi();
  return useQuery(
    async () => {
      if (!session) throw new Error('no session');
      const from = session.startedAt - 1;
      // Records of a live session can still come; an ended one has them all within the hour.
      const to = session.endedAt === null ? undefined : session.endedAt + 3600;
      const [own, recording] = await Promise.all([
        api.audit({
          kind: 'gateway.session.*',
          memberId: session.memberId,
          serverId: session.serverId,
          from,
          to,
          limit: LIMIT,
        }),
        session.recorded
          ? api.audit({
              kind: 'recording.*',
              memberId: session.memberId,
              serverId: session.serverId,
              from,
              limit: LIMIT,
            })
          : Promise.resolve(null),
      ]);
      const records = [...own.items, ...(recording?.items ?? [])]
        .filter((r) => r.details?.sessionId === session.id)
        .sort((a, b) => a.seq - b.seq);
      const end = records.find(
        (r) => r.kind === 'gateway.session.ended' || r.kind === 'gateway.session.terminated',
      );
      return {
        records,
        denied: records.filter((r) => r.kind === 'gateway.session.denied_request'),
        terminateRequests: records.filter((r) => r.kind === 'gateway.session.terminate_requested'),
        downloads: records.filter((r) => r.kind === 'recording.download'),
        started: records.find((r) => r.kind === 'gateway.session.started'),
        end,
        integrity: recordingIntegrity(end),
      };
    },
    session
      ? `session-audit-${session.id}-${session.status}-${session.terminateRequested}`
      : 'none',
  );
}
