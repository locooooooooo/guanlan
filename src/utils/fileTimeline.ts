import type { FileHistory, FileHistoryEvent, FileHistoryRevision } from '../services/workspaceClient';
import { localDay, type EventTimeOrder } from './timeFormat';

type TimeRecord = Pick<FileHistoryRevision, 'occurred_at' | 'occurred_precision' | 'observed_at' | 'seq'>;

interface FileTimelineNode {
  key: string;
  revision: FileHistoryRevision | null;
  events: FileHistoryEvent[];
}

export function fileTimelineTimestamp(record: TimeRecord, order: EventTimeOrder): string {
  if (order === 'observed' || !record.occurred_at) return record.observed_at;
  return record.occurred_precision === 'day' ? localDay(record.occurred_at) : record.occurred_at;
}

function newestFirst(a: TimeRecord, b: TimeRecord, order: EventTimeOrder): number {
  const left = fileTimelineTimestamp(a, order);
  const right = fileTimelineTimestamp(b, order);
  const leftTimed = left.length > 10;
  const rightTimed = right.length > 10;
  const byTime = leftTimed && rightTimed
    ? Date.parse(right) - Date.parse(left)
    : localDay(right).localeCompare(localDay(left)) || Number(rightTimed) - Number(leftTimed);
  return byTime || Date.parse(b.observed_at) - Date.parse(a.observed_at) || b.seq - a.seq;
}

export function fileEventRevisionId(event: FileHistoryEvent): string | null {
  if (event.revision_id) return event.revision_id;
  const source = event.payload?.revision_id;
  return typeof source === 'string' && source ? source : null;
}

/** 只按明确的版本标识归入事件，其余事件保留自己的时间和身份。 */
export function buildFileTimelineNodes(
  history: Pick<FileHistory, 'revisions' | 'events'>,
  order: EventTimeOrder
): FileTimelineNode[] {
  const nodes: FileTimelineNode[] = history.revisions.map((revision) => ({
    key: revision.revision_id, revision, events: [],
  }));
  const byRevision = new Map(nodes.map((node) => [node.key, node]));
  for (const event of history.events) {
    const revisionId = fileEventRevisionId(event);
    const owner = revisionId && byRevision.get(revisionId);
    if (owner) owner.events.push(event);
    else nodes.push({ key: event.event_id, revision: null, events: [event] });
  }
  for (const node of byRevision.values()) node.events.sort((a, b) => newestFirst(a, b, order));
  return nodes.sort((a, b) => newestFirst(a.revision ?? a.events[0], b.revision ?? b.events[0], order)
    || a.key.localeCompare(b.key));
}
