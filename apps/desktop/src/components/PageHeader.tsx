import type { ReactNode } from 'react';

import { PageHeader as KitPageHeader } from '../shared/ui/page-header';

/**
 * StudentHub's page header band (sidebar surface, bottom rule) for a section,
 * `--h-toolbar` tall (40 px; 48 in the comfortable density) — a bar like a Toolbar: its
 * actions and tabs take `--h-control` without a `size` prop and sit centred with 4 px
 * above and below. The title (`text-title`) and the subtitle (`text-caption`) share one
 * baseline; the subtitle gives way first and a title cut by an ellipsis shows its full
 * text in a tooltip.
 */
export function PageHeader({
  title,
  subtitle,
  actions,
  tabs,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  tabs?: ReactNode;
}) {
  return (
    <KitPageHeader
      title={title}
      subtitle={subtitle}
      tabs={tabs}
      actions={actions}
      bleed={false}
      className="min-h-(--h-toolbar) shrink-0 py-1"
    />
  );
}
