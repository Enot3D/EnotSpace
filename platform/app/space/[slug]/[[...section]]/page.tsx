import { notFound } from 'next/navigation';
import { SpaceApp } from '../../../../components/space';

const sections = new Set(['', 'inbox', 'orders', 'calculator', 'production', 'queue', 'nesting', 'calendar',
  'printers', 'warehouse', 'catalog', 'clients', 'finance', 'analytics', 'employees', 'settings']);

export default async function Page({ params }: { params: Promise<{ slug: string; section?: string[] }> }) {
  const { slug, section = [] } = await params;
  const [view = '', id] = section;
  const create = id === 'new' && ['orders', 'warehouse'].includes(view);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !sections.has(view) || section.length > 2 ||
    (id && !create && (!['inbox', 'orders', 'nesting'].includes(view) || !/^[0-9a-f-]{36}$/.test(id)))) notFound();
  return <SpaceApp slug={slug} view={view} id={id} />;
}
