import { notFound } from 'next/navigation';
import { OrderApp } from '../../../../components/order';

const routes: Record<string, number> = { '': 1, catalog: 1, new: 1, track: 2, status: 2 };

export default async function Page({ params }: { params: Promise<{ slug: string; section?: string[] }> }) {
  const { slug, section = [] } = await params;
  const [view = '', id] = section;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !(view in routes) || section.length > routes[view] ||
    (id && !/^[0-9a-f-]{36}$/.test(id)) || (view === 'status' && !id)) notFound();
  return <OrderApp slug={slug} view={view} id={id} />;
}
