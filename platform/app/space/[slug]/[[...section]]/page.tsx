import { notFound } from 'next/navigation';
import { Invitation } from '../../../../components/invitation';
import { SpaceApp } from '../../../../components/space';
import { inventoryIdPattern, inventorySections } from '../../../../lib/inventory-routes';

const sections = new Set(['', 'inbox', 'orders', 'calculator', 'production', 'queue', 'nesting', 'calendar',
  'printers', 'warehouse', 'catalog', 'clients', 'finance', 'analytics', 'employees', 'settings', 'setup', 'invite']);

export default async function Page({ params }: { params: Promise<{ slug: string; section?: string[] }> }) {
  const { slug, section = [] } = await params;
  const [view = '', id] = section;
  const stock = view === 'warehouse' && id && (
    inventoryIdPattern.test(id) || inventorySections.some(([route]) => route === id)
  );
  const create = id === 'new' && ['orders', 'warehouse'].includes(view);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !sections.has(view) || section.length > 2 ||
    (id && !create && !stock && (!['inbox', 'orders', 'nesting'].includes(view) || !/^[0-9a-f-]{36}$/.test(id)))) notFound();
  if (view === 'invite') return <Invitation slug={slug} />;
  return <SpaceApp slug={slug} view={view} id={id} />;
}
