'use client';

import type { User } from '@firebase/auth';
import { read, route, type Contract } from '../lib/api';
import { useSession } from '../lib/auth';
import type { Workspace } from '../lib/workspace';
import { Account } from './account';
import { Inbox, RequestDetail } from './inbox';
import { Dashboard, Finance, OrderDetail, Orders, Production } from './operations';
import { Clients, Employees, Printers, StudioCatalog, Warehouse } from './resources';
import { Settings } from './settings';
import { Nesting } from './nesting';
import { ActionLink, ErrorNotice, Heading, Loading, Shell, useLoad } from './ui';

export function SpaceApp({ slug, view, id }: { slug: string; view: string; id?: string }) {
  const session = useSession('studio');
  if (session.user) return <WorkspaceApp key={session.user.uid + ':' + slug} slug={slug} user={session.user} view={view} id={id} />;
  return <Shell product="space" slug={slug}>
    <Heading title="Кабинет студии">{slug}</Heading>
    {session.loading ? <Loading /> : session.error ? <ErrorNotice error={new Error(session.error)} /> : <Account audience="studio" user={null} />}
    <div><ActionLink href="/cloud">Мои студии</ActionLink></div>
  </Shell>;
}

function WorkspaceApp({ slug, user, view, id }: { slug: string; user: User; view: string; id?: string }) {
  const base = route('studios', slug);
  const membership = useLoad(signal => read<Contract['StudioView']>(base + '/me', user, signal), [user.uid, base]);
  const studios = useLoad(signal => read<Contract['StudioView'][]>('/v1/studios', user, signal), [user.uid]);
  const studio = membership.data;
  const role = studio?.role;

  if (membership.loading || !studio || !role || role === 'customer') return <Shell product="space" slug={slug}>
    <Heading title="Кабинет студии" />
    {membership.loading ? <Loading /> : <>
      <ErrorNotice error={membership.error ?? new Error('Для кабинета требуется роль сотрудника студии.')} />
      <div className="actions"><ActionLink href="/cloud">Мои студии</ActionLink><ActionLink href={`/order/${slug}`}>Клиентская витрина</ActionLink></div>
    </>}
  </Shell>;

  const scope: Workspace = { slug, base, user, role, finance: ['owner', 'admin'].includes(role), manage: role !== 'operator' };
  const restricted = ['calculator', 'nesting', 'finance', 'analytics', 'employees'].includes(view) && !scope.finance ||
    ['inbox', 'clients', 'catalog', 'settings'].includes(view) && !scope.manage;
  return <Shell product="space" slug={slug} studio={studio} studios={studios.data ?? [studio]}>
    {restricted ? <><Heading title="Раздел недоступен">У вашей роли нет доступа к этому разделу.</Heading>
      <div><ActionLink href={`/space/${slug}`}>К дашборду</ActionLink></div></> :
      <Screen key={view + ':' + (id ?? '')} view={view} id={id} scope={scope} />}
  </Shell>;
}

function Screen({ view, id, scope }: { view: string; id?: string; scope: Workspace }) {
  switch (view) {
    case 'inbox': return id ? <RequestDetail scope={scope} id={id} /> : <Inbox scope={scope} />;
    case 'orders': return id && id !== 'new' ? <OrderDetail scope={scope} id={id} /> : <Orders scope={scope} creating={id === 'new'} />;
    case 'calculator': return <Inbox scope={scope} calculator />;
    case 'production':
    case 'queue':
    case 'calendar': return <Production scope={scope} view={view} />;
    case 'nesting': return <Nesting scope={scope} id={id} />;
    case 'printers': return <Printers scope={scope} />;
    case 'warehouse': return <Warehouse scope={scope} creating={id === 'new'} />;
    case 'catalog': return <StudioCatalog scope={scope} />;
    case 'clients': return <Clients scope={scope} />;
    case 'finance':
    case 'analytics': return <Finance scope={scope} analytics={view === 'analytics'} />;
    case 'employees': return <Employees scope={scope} />;
    case 'settings': return <Settings scope={scope} />;
    default: return <Dashboard scope={scope} />;
  }
}
