'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { explain, label } from '../lib/api';

export function Icon({ name, size = 20 }: { name: string; size?: number }) {
  return <img src={`/enot/icons/${name}.svg`} width={size} height={size} alt="" aria-hidden="true" />;
}

export function ActionLink({ href, children, icon, primary }: { href: string; children: ReactNode; icon?: string; primary?: boolean }) {
  return <Link className={'button' + (primary ? ' primary' : '')} href={href}>{icon && <Icon name={icon} />}{children}</Link>;
}

type NavItem = [string, string, string];
const roleNavigation: NavItem[] = [
  ['', 'Дашборд', 'home'], ['/inbox', 'Входящие', 'inbox'], ['/orders', 'Заказы', 'orders'],
  ['/calculator', 'Калькулятор', 'calculator'], ['/production', 'Производство', 'production'],
  ['/queue', 'Очередь печати', 'plan'], ['/nesting', 'Совместная печать', 'layers'], ['/calendar', 'Календарь', 'calendar'],
  ['/printers', 'Принтеры', 'printer'], ['/warehouse', 'Склад', 'warehouse'], ['/catalog', 'Каталог', 'catalog'],
  ['/clients', 'Клиенты', 'users'], ['/finance', 'Финансы', 'finance'], ['/analytics', 'Аналитика', 'analytics'],
  ['/employees', 'Сотрудники', 'users'], ['/settings', 'Настройки', 'settings'],
];

function Nav({ links, base }: { links: NavItem[]; base: string }) {
  const current = usePathname();
  return <nav aria-label="Разделы">{links.map(([path, title, icon]) =>
    <Link key={path} href={base + path} aria-current={current === base + path ? 'page' : undefined}><Icon name={icon} />{title}</Link>
  )}</nav>;
}

export function Shell({ product, slug, role, children }: { product: 'order' | 'space' | 'cloud'; slug?: string; role?: string; children: ReactNode }) {
  const base = slug ? `/${product}/${slug}` : '/cloud';
  const space = product === 'space';
  const publicLinks: NavItem[] = [['', 'Главная', 'home'], ['/catalog', 'Каталог', 'catalog'], ['/new', 'Оформить заявку', 'upload'], ['/track', 'Мои заявки', 'orders']];
  const spaceHome = slug ? `/space/${slug}` : '/cloud';
  const links = roleNavigation.filter(([path]) => {
    if (role === 'operator') return ['', '/orders', '/production', '/queue', '/calendar', '/printers', '/warehouse'].includes(path);
    if (role === 'manager') return !['/calculator', '/nesting', '/finance', '/analytics', '/employees'].includes(path);
    return !!role;
  });
  return <div className={space ? "app-wrap owner" : "app-wrap"}>
    <a className="skip" href="#content">К содержанию</a>
    <div className="ecosystem">
      {slug && <Link href={`/order/${slug}`} aria-current={product === 'order' ? 'page' : undefined}>ENOT Order</Link>}
      <Link href={spaceHome} aria-current={space ? 'page' : undefined}>ENOT Space</Link>
      <Link href="/cloud" aria-current={product === 'cloud' ? 'page' : undefined}>ENOT Cloud</Link>
    </div>
    <div className="shell">
      <header className="header">
        <Link href={base} className="brand"><img className="platform-brand-image" src={`/enot/logos/enot-${product}-color.svg`} alt={`ENOT ${{ order: 'Order', space: 'Space', cloud: 'Cloud' }[product]}`} /></Link>
        {product === 'order' && <div className="top-nav"><Nav links={publicLinks} base={base} /></div>}
        {space && role && <span className="studio-label">{slug} · {label(role)}</span>}
      </header>
      {product === "order" && <div className="platform-nav platform-public-nav"><Nav links={publicLinks} base={base} /></div>}
      {space && links.length > 0 && <details className="platform-nav"><summary>Разделы кабинета</summary><Nav links={links} base={base} /></details>}
      <div className={space ? 'layout' : undefined}>
        {space && links.length > 0 && <aside className="sidebar"><Nav links={links} base={base} /><img src="/enot/illustrations/waves.svg" alt="" /></aside>}
        <main id="content" tabIndex={-1} className={product === 'order' ? 'customer-main' : undefined}>
          {children}
        </main>
      </div>
      <footer className="platform-footer"><span>ENOT Space 2.0</span>{slug && <Link href={`/order/${slug}/track`}>Статус заявки</Link>}</footer>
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
