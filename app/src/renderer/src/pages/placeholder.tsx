import { useRouterState } from '@tanstack/react-router';
import { EmptyState } from '@renderer/components/ui/misc';
import { PageHeader } from '@renderer/components/ui/primitives';
import { navItemFor } from '@renderer/components/layout/nav';

/** A page that exists in the plan but is filled by a later build phase. */
export function PlaceholderPage() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const item = navItemFor(pathname);
  if (!item) return <div />;
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title={item.label} description={item.description} />
      <EmptyState icon={item.icon} title="Not built yet" description={`This page is filled in Phase ${item.phase} of the build plan.`} />
    </div>
  );
}
