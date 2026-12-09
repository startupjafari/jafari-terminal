import { CardListSkeleton } from '../shared/ui/skeletons';

/**
 * Loading placeholder for a stack of group cards (the Settings window's panes): a thin
 * wrapper over `CardListSkeleton` — `rows` cards, each a panel header and three setting
 * rows, the same shape the pane draws. New code imports the structural skeletons from
 * `shared/ui/skeletons` directly (row lists: `ListSkeleton` there).
 */
export function ListSkeleton({ rows = 3, className }: { rows?: number; className?: string }) {
  return <CardListSkeleton cards={rows} rows={3} className={className} />;
}
