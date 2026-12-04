'use client';

import dynamic from 'next/dynamic';
import type { User } from '@firebase/auth';
import { ApiError, memberStudios, readMembership, recentStudio, route } from '../lib/api';
import { useSession } from '../lib/auth';
import type { Workspace } from '../lib/workspace';
import { Account } from './account';
import { Inbox, RequestDetail } from './inbox';
import { Dashboard, Finance, OrderDetail, Orders, Production } from './operations';
import { Clients, Employees, Printers, StudioCatalog } from './resources';
import { ActionLink, ErrorNotice, Heading, Loading, Shell, useLoad } from './ui';

const SmartInventory = dynamic(() => import('./smart-inventory').then(module => module.SmartInventory), { loading: () => <Loading /> });
const Setup = dynamic(() => import('./setup').then(module => module.Setup), { loading: () => <Loading /> });
const SmartProduction = dynamic(() => import('./smart-production').then(module => module.SmartProduction), { loading: () => <Loading /> });
const Settings = dynamic(() => import('./settings').then(module => module.Settings), { loading: () => <Loading /> });
const Nesting = dynamic(() => import('./nesting').then(module => module.Nesting), { loading: () => <Loading /> });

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
  const membership = useLoad(signal => readMembership(slug, user, signal), [user.uid, slug]);
  const studios = useLoad(() => memberStudios(user), [user.uid]);
  const known = membership.error instanceof ApiError && membership.error.status < 500 ? undefined : recentStudio(user, slug);
  const studio = membership.data ?? known;
  const role = studio?.role;

  if (!studio || !role || role === 'customer') return <Shell product="space" slug={slug}>
    <Heading title="Кабинет студии" />
    {membership.loading ? <Loading>Открываем кабинет…</Loading> : <>
      <ErrorNotice error={membership.error ?? new Error('Для кабинета требуется роль сотрудника студии.')} />
      <div className="actions"><button type="button" className="button" onClick={membership.reload}>Повторить загрузку</button><ActionLink href="/cloud">Мои студии</ActionLink><ActionLink href={`/order/${slug}`}>Клиентская витрина</ActionLink></div>
    </>}
  </Shell>;

  const scope: Workspace = { slug, base, user, role, finance: ['owner', 'admin'].includes(role), manage: role !== 'operator' };
  const restricted = ['calculator', 'nesting', 'finance', 'analytics', 'employees', 'setup'].includes(view) && !scope.finance ||
    ['inbox', 'clients', 'catalog', 'settings'].includes(view) && !scope.manage;
  return <Shell product="space" slug={slug} studio={studio} studios={studios.data?.some(item => item.slug === slug) ? studios.data : [studio, ...(studios.data ?? [])]}>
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
    case 'production': return <SmartProduction scope={scope} />;
    case 'calendar': return <SmartProduction scope={scope} calendar />;
    case 'queue': return <Production scope={scope} view={view} />;
    case 'nesting': return <Nesting scope={scope} id={id} />;
    case 'printers': return <Printers scope={scope} />;
    case 'warehouse': return <SmartInventory scope={scope} view={id} />;
    case 'catalog': return <StudioCatalog scope={scope} />;
    case 'clients': return <Clients scope={scope} />;
    case 'finance':
    case 'analytics': return <Finance scope={scope} analytics={view === 'analytics'} />;
    case 'employees': return <Employees scope={scope} />;
    case 'setup': return <Setup scope={scope} />;
    case 'settings': return <Settings scope={scope} />;
    default: return <Dashboard scope={scope} />;
  }
}
