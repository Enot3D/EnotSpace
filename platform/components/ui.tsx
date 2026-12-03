'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { explain, label, type Contract } from '../lib/api';

export function Icon({ name, size = 20 }: { name: string; size?: number }) {
  return <img src={`/enot/icons/${name}.svg`} width={size} height={size} alt="" aria-hidden="true" />;
}

export function ActionLink({ href, children, icon, primary }: { href: string; children: ReactNode; icon?: string; primary?: boolean }) {
  return <Link className={'button' + (primary ? ' primary' : '')} href={href}>{icon && <Icon name={icon} />}{children}</Link>;
}

type NavItem = [string, string, string];
const roleNavigation: NavItem[] = [
  ['', 'Главная', 'home'], ['/inbox', 'Заявки', 'inbox'], ['/orders', 'Заказы', 'orders'],
  ['/production', 'Производство', 'production'], ['/nesting', 'Smart Nesting', 'layers'], ['/calendar', 'Календарь', 'calendar'],
  ['/printers', 'Принтеры', 'printer'], ['/warehouse', 'Склад', 'warehouse'], ['/finance', 'Финансы', 'finance'],
  ['/clients', 'Клиенты', 'users'], ['/catalog', 'Каталог продукции', 'catalog'], ['/analytics', 'Аналитика', 'analytics'],
  ['/employees', 'Сотрудники', 'users'], ['/settings', 'Настройки', 'settings'],
];
const mobileMain = new Set(['', '/orders', '/production', '/warehouse']);

function Nav({ links, base, title = 'Разделы' }: { links: NavItem[]; base: string; title?: string }) {
  const current = usePathname();
  return <nav aria-label={title}>{links.map(([path, name, icon]) => {
    const href = base + path;
    const active = current === href || (path && current.startsWith(href + '/'));
    return <Link key={path} href={href} prefetch={false} aria-current={active ? 'page' : undefined}><Icon name={icon} /><span>{name}</span></Link>;
  })}</nav>;
}

function StudioSwitcher({ active, studios }: { active: Contract['StudioView']; studios: Contract['StudioView'][] }) {
  const router = useRouter();
  if (studios.length < 2) return <span className="studio-label">{active.name}</span>;
  return <select value={active.slug} aria-label="Переключить студию" onChange={event => router.push(`/space/${event.target.value}`)}>
    {studios.map(studio => <option key={studio.id} value={studio.slug}>{studio.name} · {label(studio.role)}</option>)}
  </select>;
}

export function Shell({ product, slug, studio, studios = [], children }: {
  product: 'order' | 'space' | 'cloud';
  slug?: string;
  studio?: Contract['StudioView'];
  studios?: Contract['StudioView'][];
  children: ReactNode;
}) {
  const current = usePathname();
  const base = slug ? `/${product}/${slug}` : product === 'order' ? '/order' : '/cloud';
  const space = product === 'space';
  const publicLinks: NavItem[] = [['', 'Витрина', 'store'], ['/catalog', 'Каталог', 'catalog'], ['/new', 'Заказать', 'upload'], ['/track', 'Мои заявки', 'orders']];
  const links = roleNavigation.filter(([path]) => {
    if (studio?.role === 'operator') return ['', '/orders', '/production', '/calendar', '/printers', '/warehouse'].includes(path);
    if (studio?.role === 'manager') return !['/nesting', '/finance', '/analytics', '/employees'].includes(path);
    return !!studio;
  });
  const publicNav = product === 'order' && !!slug;
  return <div className={space ? 'app-wrap owner platform-shell' : 'app-wrap platform-shell'}>
    <a className="skip" href="#content">К содержанию</a>
    <div className="shell">
      <header className="header">
        <Link href="/" className="brand"><img className="platform-brand-image" src={`/enot/logos/enot-${product}-color.svg`} alt={`ENOT ${{ order: 'Order', space: 'Space', cloud: 'Cloud' }[product]}`} /></Link>
        {publicNav && <div className="top-nav"><Nav links={publicLinks} base={base} /></div>}
        {studio && <div className="studio-header">
          <StudioSwitcher active={studio} studios={studios} />
          <Link className="icon-button" href="/cloud?mode=profile" aria-label="Профиль"><Icon name="user" /></Link>
        </div>}
      </header>
      <div className={space ? 'layout' : undefined}>
        {studio && <aside className="sidebar"><Nav links={links} base={base} /></aside>}
        <main id="content" tabIndex={-1} className={product === 'order' ? 'customer-main' : undefined}>
          {children}
        </main>
      </div>
      {(studio || publicNav) && <div className="mobile-navigation">
        <Nav title="Основные разделы" links={studio ? links.filter(([path]) => mobileMain.has(path)) : publicLinks} base={base} />
        {studio && <details key={current} onClick={event => {
          if (event.target instanceof Element && event.target.closest('a')) event.currentTarget.open = false;
        }} onKeyDown={event => {
          if (event.key === 'Escape' && event.currentTarget.open) {
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          }
        }}>
          <summary><Icon name="more" /><span>Ещё</span></summary>
          <div className="mobile-menu">
            <Nav title="Все разделы" links={links.filter(([path]) => !mobileMain.has(path))} base={base} />
            <ActionLink href="/cloud?mode=profile" icon="user">Профиль</ActionLink>
          </div>
        </details>}
      </div>}
      <footer className={studio || publicNav ? 'platform-footer has-mobile-navigation' : 'platform-footer'}>
        <Link href="/">ENOT Space</Link>
        {publicNav && <Link href="/order">Все студии</Link>}
      </footer>
    </div>
  </div>;
}

export function Heading({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="page-heading"><div><h1>{title}</h1>{children && <p>{children}</p>}</div></div>;
}

export function ErrorNotice({ error }: { error: unknown }) {
  return error == null ? null : <p role="alert" className="notice error platform-error">{explain(error)}</p>;
}

export function State({ value }: { value: string }) {
  const style = ['accepted', 'done', 'completed', 'ready'].includes(value) ? 'positive' : ['failed', 'rejected', 'review', 'pending'].includes(value) ? 'warning' : 'accent';
  return <span className={`badge ${style}`}>{label(value)}</span>;
}

export function Field({ title, children }: { title: string; children: ReactNode }) {
  return <label className="field">{title}{children}</label>;
}

export function Input({ title, ...props }: { title: string } & Omit<ComponentProps<'input'>, 'title'>) {
  return <Field title={title}><input {...props} /></Field>;
}

export function Select({ title, options, ...props }: { title: string; options: [string, string][] } & Omit<ComponentProps<'select'>, 'title'>) {
  return <Field title={title}><select aria-label={title} {...props}>{options.map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select></Field>;
}

export function Submit({ children, busy, disabled }: { children: ReactNode; busy?: boolean; disabled?: boolean }) {
  return <button type="submit" className="button primary" disabled={busy || disabled}>{busy ? 'Выполняется…' : children}</button>;
}

export function Empty({ children = 'Пока нет записей.' }: { children?: ReactNode }) {
  return <div className="empty"><Icon name="inbox" size={34} /><p>{children}</p></div>;
}

export function Facts({ values }: { values: [string, ReactNode][] }) {
  return <dl className="facts">{values.map(([title, content]) => <div className="platform-row" key={title}><dt>{title}</dt><dd>{content}</dd></div>)}</dl>;
}

export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, keys: readonly unknown[]) {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean }>({ loading: true });
  useEffect(() => {
    const controller = new AbortController();
    setState({ loading: true });
    load(controller.signal).then(
      data => { if (!controller.signal.aborted) setState({ data, loading: false }); },
      error => { if (!controller.signal.aborted) setState({ error, loading: false }); },
    );
    return () => controller.abort();
    // Callers specify the resource identity explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...keys, version]);
  return { ...state, reload: () => setVersion(value => value + 1) };
}

export function Loading({ children = 'Загрузка…' }: { children?: ReactNode }) {
  return <p role="status" className="notice"><span className="spinner" aria-hidden="true" />{children}</p>;
}
