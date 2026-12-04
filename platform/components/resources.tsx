'use client';

import { useState, type ReactNode } from 'react';
import { cents, dateTime, label, read, rub, short, write, type Contract } from '../lib/api';
import { measure, unitLabel } from '../lib/inventory';
import type { Category } from '../lib/inventory';
import { technologyLabels, type Workspace } from '../lib/workspace';
import { CommandForm, checked, optional, text } from './forms';
import { ActionLink, Empty, ErrorNotice, Field, Heading, Input, Loading, Select, State, useLoad } from './ui';

export const pageSize = 50;

export function Pager({ page, count, change }: { page: number; count: number; change: (page: number) => void }) {
  return (page > 0 || count === pageSize) && <div className="actions">
    <button className="button" type="button" disabled={page === 0} onClick={() => change(page - 1)}>Назад</button>
    <span>Страница {page + 1}</span>
    <button className="button" type="button" disabled={count !== pageSize} onClick={() => change(page + 1)}>Вперёд</button>
  </div>;
}

interface RecordRow { id: string; revision: number; }

export interface RecordsConfig<T extends RecordRow> {
  title: string;
  path: string;
  newLabel: string;
  name: (row: T) => string;
  summary: (row: T) => ReactNode;
  searchable?: (row: T) => string;
  describe?: (row: T) => ReactNode;
  canCreate?: boolean;
  canEdit?: (row: T) => boolean;
  fields: (row?: T) => ReactNode;
  values: (data: FormData, row?: T) => object;
  extra?: (row: T, reload: () => void) => ReactNode;
}

export function Records<T extends RecordRow>({ scope, config, initiallyCreating = false }: { scope: Workspace; config: RecordsConfig<T>; initiallyCreating?: boolean }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [creating, setCreating] = useState(initiallyCreating && !!config.canCreate);
  const result = useLoad(signal => read<T[]>(scope.base + config.path + `?limit=${pageSize}&offset=${page * pageSize}&q=${encodeURIComponent(query)}`, scope.user, signal),
    [scope.base, scope.user.uid, config.path, page, query]);
  const matching = result.data;

  return <>
    <Heading title={config.title} />
    <div className="platform-toolbar">
      <Input title="Поиск" type="search" value={query} maxLength={160} onChange={event => { setQuery(event.target.value); setPage(0); }} />
      {config.canCreate && <button type="button" className="button primary" aria-expanded={creating} onClick={() => setCreating(value => !value)}>{creating ? 'Закрыть форму' : config.newLabel}</button>}
    </div>
    {creating && <section className="card"><h2>{config.newLabel}</h2>
      <CommandForm label="Создать" draftKey={scope.base + ":" + scope.user.uid + config.path + ":new"} execute={data => write(scope.base + config.path, scope.user, config.values(data))}
        onSuccess={() => { setCreating(false); setPage(0); result.reload(); }}>
        {config.fields()}
      </CommandForm>
    </section>}
    <ErrorNotice error={result.error} />
    {result.loading ? <Loading /> : matching && <>
      {!matching.length && <Empty />}
      <div className="platform-card-list">{matching.map(row => <article className="card" key={row.id}>
        <h2>{config.name(row)}</h2>{config.summary(row)}
        {config.describe?.(row)}
        {config.canEdit?.(row) && <details className="platform-details"><summary>Редактировать</summary>
          <CommandForm key={row.revision} label="Сохранить" draftKey={scope.base + ":" + scope.user.uid + config.path + ":" + row.id + ":" + row.revision} execute={data =>
            write(scope.base + config.path + '/' + row.id, scope.user, { ...config.values(data, row), revision: row.revision }, 'PUT')} onSuccess={result.reload}>
            {config.fields(row)}
          </CommandForm>
        </details>}
        {config.extra?.(row, result.reload)}
      </article>)}</div>
      <Pager page={page} count={result.data!.length} change={setPage} />
    </>}
  </>;
}

const printerStates: [string, string][] = [['available', 'Доступен'], ['maintenance', 'На обслуживании'], ['retired', 'Снят с эксплуатации']];

export function Printers({ scope }: { scope: Workspace }) {
  return <Records<Contract['PrinterView']> scope={scope} config={{
    title: 'Принтеры', path: '/printers', newLabel: 'Добавить принтер',
    name: row => row.name, summary: row => <p>{row.technology.toUpperCase()} · {label(row.state)}</p>,
    canCreate: scope.finance, canEdit: () => scope.finance,
    fields: row => <>
      <Input title="Название" name="name" maxLength={160} defaultValue={row?.name} required />
      <Select title="Технология" name="technology" options={technologyLabels} defaultValue={row?.technology ?? 'fdm'} />
      <Select title="Состояние" name="state" options={printerStates} defaultValue={row?.state ?? 'available'} />
    </>,
    values: (data, row): Contract['PrinterInput'] => ({
      name: text(data, 'name'), technology: text(data, 'technology') as Contract['PrinterInput']['technology'],
      state: text(data, 'state') as Contract['PrinterInput']['state'],
      profile: (row?.profile ?? {}) as Record<string, string>,
    }),
    extra: row => <>
      {scope.finance && <ActionLink href={`/space/${scope.slug}/settings#profiles`}>Рабочая область и профили</ActionLink>}
      <InstalledMaterials scope={scope} id={row.id} />
    </>,
  }} />;
}

function InstalledMaterials({ scope, id }: { scope: Workspace; id: string }) {
  const [open, setOpen] = useState(false);
  return <details className="platform-details" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Материалы и история замен</summary>
    {open && <PrinterMaterialHistory scope={scope} id={id} />}
  </details>;
}

function PrinterMaterialHistory({ scope, id }: { scope: Workspace; id: string }) {
  type Assignment = {
    id: string; unit_id: string; slot: string; name: string; category: Category;
    on_hand: string; reserved: string; created_at: string; ended_at?: string;
  };
  const [page, setPage] = useState(0);
  const result = useLoad(signal => read<{ installed: Assignment[]; history: Assignment[]; has_more: boolean }>(
    scope.base + `/inventory/printers/${id}/assignments?offset=${page * 25}`, scope.user, signal),
  [scope.base, id, page]);
  const unit = (row: Assignment) => <a href={`/space/${scope.slug}/warehouse/${row.unit_id}`}>{row.name}</a>;
  return <><ErrorNotice error={result.error} />
    {result.loading ? <Loading /> : result.data && <>
      {result.data.installed.length ? <ul className="platform-list">{result.data.installed.map(row => <li key={row.id}>
        Слот {row.slot} · {unit(row)} · {measure(row.on_hand)} {unitLabel(row.category)} · Резерв {measure(row.reserved)}
      </li>)}</ul> : <p>Материалы не установлены.</p>}
      {result.data.history.length > 0 && <ul className="platform-list">{result.data.history.map(row => <li key={row.id}>
        Слот {row.slot} · {unit(row)} · Снят {dateTime(row.ended_at)}
      </li>)}</ul>}
      {(page > 0 || result.data.has_more) && <div className="actions">
        <button type="button" className="button" disabled={!page} onClick={() => setPage(page - 1)}>Назад</button>
        <button type="button" className="button" disabled={!result.data.has_more} onClick={() => setPage(page + 1)}>Далее</button>
      </div>}
    </>}
  </>;
}

export function Warehouse({ scope, creating }: { scope: Workspace; creating?: boolean }) {
  return <Records<Contract['MaterialView']> scope={scope} initiallyCreating={creating} config={{
    title: 'Виды материалов', path: '/materials', newLabel: 'Добавить материал',
    name: row => row.name, summary: row => <p>В наличии {row.on_hand} {row.unit} · Резерв {row.reserved} {row.unit}</p>,
    describe: row => row.unit_cost_cents != null && <p>{rub(row.unit_cost_cents)} за {row.unit}</p>,
    canCreate: scope.finance, canEdit: () => scope.finance,
    fields: row => <>
      <Input title="Название материала" name="name" maxLength={160} defaultValue={row?.name} required />
      {!row && <Select title="Единица" name="unit" options={[[ 'g', 'грамм' ], [ 'ml', 'миллилитр' ], [ 'pcs', 'штука' ]]} />}
      <Input title="Цена за единицу, ₽" name="cost" type="number" min="0" step="0.01" defaultValue={(row?.unit_cost_cents ?? 0) / 100} required />
    </>,
    values: (data, row) => ({
      name: text(data, 'name'), unit_cost_cents: cents(data.get('cost')),
      ...(!row && { unit: text(data, 'unit') }),
    }),
    extra: (row, reload) => scope.manage && <Stock scope={scope} material={row} reload={reload} />,
  }} />;
}

function Stock({ scope, material, reload }: { scope: Workspace; material: Contract['MaterialView']; reload: () => void }) {
  const [open, setOpen] = useState(false);
  return <details className="platform-details" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Движения материала</summary>
    {open && <Movements scope={scope} material={material} />}
    {scope.finance && <CommandForm label="Записать движение" onSuccess={reload}
      execute={data => write(scope.base + `/materials/${material.id}/movements`, scope.user, {
        kind: text(data, 'kind') === 'receipt' ? 'receipt' : 'correction',
        direction: text(data, 'kind') === 'decrease' ? 'decrease' : 'increase',
        quantity: text(data, 'quantity'), reason: text(data, 'reason'),
        unit_cost_cents: optional(data, 'cost') == null ? null : cents(data.get('cost')),
      } satisfies Contract['StockMovement'])}>
      <Select title="Операция" name="kind" options={[[ 'receipt', 'Приход' ], [ 'increase', 'Корректировка вверх' ], [ 'decrease', 'Корректировка вниз' ]]} />
      <Input title={`Количество, ${material.unit}`} type="number" name="quantity" min=".001" step=".001" required />
      <Input title="Цена за единицу, ₽" type="number" name="cost" min="0" step=".01" />
      <Input title="Причина" name="reason" required maxLength={250} />
    </CommandForm>}
  </details>;
}

function Movements({ scope, material }: { scope: Workspace; material: Contract['MaterialView'] }) {
  const result = useLoad(signal => read<Contract['MovementView'][]>(scope.base + `/materials/${material.id}/movements?limit=20`, scope.user, signal), [scope.base, material.id, material.revision]);
  const types: Record<string, string> = { receipt: 'Приход', correction: 'Корректировка', reserve: 'Резерв', consume: 'Расход', release: 'Возврат резерва' };
  return <><ErrorNotice error={result.error} />{result.loading ? <Loading /> : result.data?.length ? <ul className="platform-list">
    {result.data.map(row => <li key={row.id}>{types[row.kind] ?? row.kind} · {row.quantity} {material.unit} · {dateTime(row.created_at)}</li>)}
  </ul> : <p>Движений пока нет.</p>}</>;
}

export function StudioCatalog({ scope }: { scope: Workspace }) {
  return <Records<Contract['CatalogView']> scope={scope} config={{
    title: 'Каталог студии', path: '/catalog', newLabel: 'Добавить изделие',
    name: row => row.name, summary: row => <p>{rub(row.price_cents)} · {row.published ? 'Опубликовано' : 'Скрыто'}</p>,
    describe: row => row.description && <p>{row.description}</p>, searchable: row => row.description,
    canCreate: scope.finance, canEdit: () => scope.finance,
    fields: row => <>
      <Input title="Название изделия" name="name" maxLength={160} defaultValue={row?.name} required />
      <Field title="Описание"><textarea name="description" maxLength={2000} defaultValue={row?.description} /></Field>
      <Input title="Цена, ₽" name="price" type="number" min="0" step="0.01" defaultValue={row?.price_cents == null ? '' : row.price_cents / 100} />
      <label className="check"><input type="checkbox" name="published" defaultChecked={row?.published} />Опубликовать в каталоге</label>
    </>,
    values: data => ({
      name: text(data, 'name'), description: text(data, 'description'),
      price_cents: optional(data, 'price') == null ? null : cents(data.get('price')), published: checked(data, 'published'),
    } satisfies Contract['CatalogInput']),
  }} />;
}

export function Clients({ scope }: { scope: Workspace }) {
  return <Records<Contract['ClientView']> scope={scope} config={{
    title: 'Клиенты', path: '/clients', newLabel: 'Добавить клиента',
    name: row => row.name, summary: row => row.contact && <p>{row.contact}</p>,
    searchable: row => row.contact ?? '', canCreate: scope.manage, canEdit: () => scope.manage,
    fields: row => <>
      <Input title="Имя" name="name" maxLength={160} defaultValue={row?.name} required />
      <Input title="Контакт" name="contact" maxLength={254} defaultValue={row?.contact ?? ''} />
    </>,
    values: data => ({ name: text(data, 'name'), contact: optional(data, 'contact') } satisfies Contract['ClientInput']),
  }} />;
}

export function Employees({ scope }: { scope: Workspace }) {
  const roles: [string, string][] = [['operator', 'Оператор'], ['manager', 'Менеджер']];
  if (scope.role === 'owner') roles.push(['admin', 'Администратор']);
  const list = useLoad(signal => read<Contract['StaffInviteView'][]>(scope.base + '/invitations?limit=50', scope.user, signal), [scope.base, scope.user.uid]);
  const [invite, setInvite] = useState<{ link: string; email: string }>();
  const [copied, setCopied] = useState(false);
  return <>
    <article className="card fields"><h2>Приглашение сотрудника</h2>
      <p>Оператор работает с заказами, заданиями и расходом материалов. Менеджер также ведёт клиентов и заявки. Администратор управляет расчётами, финансами и доступом.</p>
      <CommandForm label="Создать ссылку" onSuccess={list.reload} execute={async data => {
        const email = text(data, 'email');
        const result = await write<Contract['StaffInviteCreated']>(scope.base + '/invitations', scope.user, {
          role: text(data, 'role'), email: email || null,
        });
        const link = new URL(`/space/${scope.slug}/invite#${result.id}.${result.proof}`, window.location.origin).href;
        setCopied(false);
        setInvite({ link, email });
      }}>
        <Select title="Роль" name="role" options={roles} />
        <Input title="Почта сотрудника (необязательно)" name="email" type="email" maxLength={254} />
        <small>Ссылка действует 7 дней и используется один раз. Если указать почту, принять приглашение сможет владелец этого адреса.</small>
      </CommandForm>
      {invite && <div className="fields">
        <Input title="Ссылка на приглашение" value={invite.link} readOnly onFocus={event => event.currentTarget.select()} />
        <div className="actions">
          <button className="button" type="button" onClick={async () => {
            try { await navigator.clipboard.writeText(invite.link); setCopied(true); } catch { setCopied(false); }
          }}>Скопировать ссылку</button>
          {invite.email && <a className="button" href={`mailto:${encodeURIComponent(invite.email)}?subject=${encodeURIComponent('Приглашение в ENOT Space')}&body=${encodeURIComponent(invite.link)}`}>Открыть письмо</a>}
        </div>
        {copied && <p role="status">Ссылка скопирована.</p>}
      </div>}
    </article>
    <section className="card fields">
      <h2>История приглашений</h2>
      <ErrorNotice error={list.error} />
      {list.loading ? <Loading /> : list.data?.length ? list.data.map(row => {
        const active = !row.used_at && !row.revoked_at && Date.parse(row.expires_at) > Date.now();
        return <article className="platform-row" key={row.id}><div>
          <strong>{row.email || 'Приглашение по ссылке'}</strong>
          <p>{label(row.role)} · {row.used_at ? 'Принято' : row.revoked_at ? 'Отозвано' : active ? 'Ожидает принятия' : 'Срок истёк'} · {dateTime(row.expires_at)}</p>
        </div>
          {active && <CommandForm label="Отозвать приглашение" onSuccess={() => { setInvite(undefined); list.reload(); }}
            execute={() => write(scope.base + '/invitations/' + row.id + '/revoke', scope.user, {})}>{null}</CommandForm>}
        </article>;
      }) : <Empty>Приглашений пока нет.</Empty>}
    </section>
    <Records<Contract['MemberView']> scope={scope} config={{
      title: 'Сотрудники и доступ', path: '/members', newLabel: 'Предоставить доступ',
      name: row => row.uid === scope.user.uid ? 'Вы' : `Аккаунт ${short(row.uid)}`,
      summary: row => <p>{label(row.role)} · <State value={row.active ? 'active' : 'paused'} /></p>,
      canEdit: row => !['owner', 'customer'].includes(row.role) && (scope.role === 'owner' || row.role !== 'admin'),
      fields: row => <>
        <Select title="Роль" name="role" options={roles} defaultValue={row?.role ?? 'operator'} />
        <label className="check"><input type="checkbox" name="active" defaultChecked={row?.active} />Доступ активен</label>
      </>,
      values: data => ({ role: text(data, 'role'), active: checked(data, 'active') }),
    }} />
  </>;
}
