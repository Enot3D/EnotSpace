'use client';

import { useEffect, useRef, useState } from 'react';
import { cents, dateTime, download, hours, label, read, rub, short, write, type Contract, type Unit } from '../lib/api';
import { modelFile, units, working, type EngineeringJob, type Profile } from '../lib/engineering';
import type { Workspace } from '../lib/workspace';
import { RequestPositions } from './request-summary';
import { CommandForm, checked, iso, localDateTime, number, optional, text } from './forms';
import { Pager, pageSize } from './resources';
import { ActionLink, Empty, ErrorNotice, Facts, Field, Heading, Input, Loading, Select, State, useLoad } from './ui';

const requestStatuses = ['received', 'review', 'offered', 'accepted', 'rejected'];

export function Inbox({ scope, calculator = false }: { scope: Workspace; calculator?: boolean }) {
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const rows = useLoad(signal => read<Contract['RequestView'][]>(
    scope.base + '/requests?' + new URLSearchParams({ limit: String(pageSize), offset: String(page * pageSize), q: query, ...(filter && { status: filter }) }), scope.user, signal),
    [scope.base, scope.user.uid, filter, page, query]);

  const requests = rows.data;
  return <>
    <Heading title={calculator ? 'Калькулятор' : 'Входящие заявки'}>{calculator ? 'Выберите заявку, чтобы рассчитать изготовление или подготовить смету.' : 'Заявки с витрины и созданные сотрудниками.'}</Heading>
    <div className="platform-toolbar">
      <Input title="Поиск по номеру и описанию" type="search" value={query} maxLength={160} onChange={event => { setQuery(event.target.value); setPage(0); }} />
      <Select title="Статус" options={[[ '', 'Все статусы' ], ...requestStatuses.map((value): [string, string] => [value, label(value)])]} value={filter}
        onChange={event => { setFilter(event.target.value); setPage(0); }} />
    </div>
    {!calculator && <details className="card platform-details"><summary>Создать заявку вручную</summary><StaffRequest scope={scope} reload={rows.reload} /></details>}
    <ErrorNotice error={rows.error} />
    {rows.loading ? <Loading /> : requests && <>
      {!requests.length && <Empty>Заявок по выбранным условиям пока нет.</Empty>}
      <div className="platform-card-list">{requests.map(row => <article className="card" key={row.id}>
        <div className="section-head"><h2>{row.name ?? `№ ${short(row.id)}`}</h2><State value={row.status} /></div>
        <p>{dateTime(row.created_at)} · {row.quantity} шт.</p>
        {row.comment && <p>{row.comment.slice(0, 130)}</p>}
        <ActionLink href={`/space/${scope.slug}/inbox/${row.id}${calculator ? '#calculation' : ''}`}>{calculator ? 'Открыть расчёт' : 'Открыть заявку'}</ActionLink>
      </article>)}</div>
      <Pager page={page} count={rows.data!.length} change={setPage} />
    </>}
  </>;
}

function StaffRequest({ scope, reload }: { scope: Workspace; reload: () => void }) {
  const clients = useLoad(signal => read<Contract['ClientView'][]>(scope.base + '/clients?limit=100', scope.user, signal), [scope.base, scope.user.uid]);
  return <>
    <ErrorNotice error={clients.error} />
    {clients.loading ? <Loading /> : clients.data?.length ? <CommandForm label="Добавить заявку" onSuccess={reload} execute={data =>
      write(scope.base + '/requests', scope.user, {
        kind: 'brief', client_id: text(data, 'client'), priority: text(data, 'priority') as Contract['RequestInput']['priority'],
        quantity: number(data, 'quantity'), comment: text(data, 'description'),
      } satisfies Contract['RequestInput'])}>
      <Select title="Клиент" name="client" options={clients.data.map(client => [client.id, client.name])} />
      <Select title="Приоритет" name="priority" options={[[ 'strength', 'Прочность' ], [ 'appearance', 'Внешний вид' ]]} />
      <Input title="Количество" name="quantity" type="number" min="1" max="100000" defaultValue="1" required />
      <Field title="Описание изделия"><textarea name="description" maxLength={4000} required /></Field>
    </CommandForm> : <ActionLink href={`/space/${scope.slug}/clients`}>Добавить клиента</ActionLink>}
  </>;
}

export function RequestDetail({ scope, id }: { scope: Workspace; id: string }) {
  const path = scope.base + `/requests/${id}`;
  const result = useLoad(signal => Promise.all([
    read<Contract['RequestView']>(path, scope.user, signal),
    read<Contract['FileInfo'][]>(path + '/files', scope.user, signal),
    scope.finance ? read<Contract['QuoteView'][]>(path + '/quotes?limit=100', scope.user, signal) : Promise.resolve([]),
  ]), [path, scope.user.uid, scope.finance]);
  return <>
    <Heading title={`Заявка № ${short(id)}`} />
    <div className="actions"><ActionLink href={`/space/${scope.slug}/inbox`} icon="back">К заявкам</ActionLink>
      <button className="button" type="button" onClick={result.reload}>Обновить</button></div>
    <ErrorNotice error={result.error} />
    {result.loading ? <Loading /> : result.data && (() => {
      const [row, files, quotes] = result.data;
      const active = !['accepted', 'rejected'].includes(row.status);
      return <>
        <div className="cards two">
          <article className="card">
            <div className="section-head"><h2>Требования</h2><State value={row.status} /></div>
            <Facts values={[
              ['Приоритет', row.priority === 'strength' ? 'Прочность' : 'Внешний вид'], ['Количество', `${row.quantity} шт.`],
              ['Нагрузка', row.load == null ? '—' : `${row.load} из 5`], ['Детализация', row.detail == null ? '—' : `${row.detail} из 5`],
              ['Цвет', row.color ?? 'Подбор студией'], ['Поступила', dateTime(row.created_at)],
            ]} />
            <RequestClient scope={scope} id={row.client_id} />
            <RequestPositions row={row} estimates={scope.finance} />
            {scope.finance && active && row.status !== 'offered' && <CommandForm label="Изменить состояние" onSuccess={result.reload} execute={data =>
              write(path + '/review', scope.user, { status: text(data, 'status'), revision: row.revision, manual_review: checked(data, 'manual') }, 'PUT')}>
              <Select title="Новое состояние заявки" name="status" options={[[ 'review', 'Взять на проверку' ], [ 'rejected', 'Отклонить' ]]} />
              <label className="check"><input name="manual" type="checkbox" />Только ручной расчёт</label>
            </CommandForm>}
          </article>
          <article className="card">
            <h2>Файлы заявки</h2>
            {!files.length && <p>В заявке нет файлов.</p>}
            {files.map(file => <div key={file.id} className="platform-row">
              <span>{file.filename} · <State value={file.state} /></span>
              {file.state === 'ready' && <CommandForm label="Скачать файл" execute={() => download('studios', scope.slug, scope.user, file)}>{null}</CommandForm>}
            </div>)}
          </article>
        </div>
        {scope.finance && <>
          {active && <Engineering scope={scope} row={row} files={files} reload={result.reload} />}
          <section className="card"><h2>История предложений</h2>
            {!quotes.length && <p>Предложения ещё не отправлялись.</p>}
            {quotes.map(quote => <div className="platform-row" key={quote.id}><strong>Версия {quote.version} · {rub(quote.total_cents)}</strong>
              <span><State value={quote.status} /> · Готовность до {dateTime(quote.due_at)}</span>
            </div>)}
          </section>
        </>}
      </>;
    })()}
  </>;
}

function RequestClient({ scope, id }: { scope: Workspace; id: string }) {
  const client = useLoad(signal => read<Contract['ClientView']>(scope.base + '/clients/' + id, scope.user, signal), [scope.base, scope.user.uid, id]);
  return <><ErrorNotice error={client.error} />{client.data && <p className="platform-long">{client.data.name}{client.data.contact && ' · ' + client.data.contact}</p>}</>;
}

function QuoteFields({ row }: { row: Contract['RequestView'] }) {
  const tomorrow = new Date(Date.now() + 24 * 3600_000);
  const due = new Date(Date.now() + 7 * 24 * 3600_000);
  return <>
    <Input title="Название позиции" name="name" defaultValue={row.positions?.[0]?.name ?? (row.kind === 'model' ? 'Изготовление по 3D-модели' : 'Изготовление изделия')} maxLength={160} required />
    <Input title="Предложение действует до" name="expires" type="datetime-local" defaultValue={localDateTime(tomorrow)} required />
    <Input title="Готовность заказа до" name="due" type="datetime-local" defaultValue={localDateTime(row.due_at ?? due)} required />
    <label className="check"><input name="inspected" type="checkbox" />Проверены файлы, требования и возможность изготовления</label>
  </>;
}

function quoteDates(data: FormData) {
  return { expires_at: iso(data, 'expires')!, due_at: iso(data, 'due')!, inspected: checked(data, 'inspected') };
}

function Engineering({ scope, row, files, reload }: { scope: Workspace; row: Contract['RequestView']; files: Contract['FileInfo'][]; reload: () => void }) {
  const path = scope.base + `/requests/${row.id}/engineering`;
  const asset = modelFile(files);
  const jobs = useLoad(signal => read<EngineeringJob[]>(path + '/jobs?limit=30', scope.user, signal), [path, scope.user.uid]);
  const hasRunning = jobs.data?.some(job => working(job.state)) ?? false;
  const refetch = jobs.reload;
  useEffect(() => {
    if (!hasRunning) return;
    const timer = setTimeout(refetch, 3300);
    return () => clearTimeout(timer);
  }, [hasRunning, refetch]);

  return <section id="calculation" className="fields">
    <div className="cards two">
      <article className="card"><h2>Расчёт по модели</h2>
        {!asset && <p>Для расчёта нужна проверенная 3D-модель.</p>}
        {asset && <CommandForm label="Запустить расчёт" onSuccess={jobs.reload} disabled={!row.auto_slicing_allowed || hasRunning}
          execute={data => write(path + '/calculate', scope.user, { asset_id: asset.id, unit: text(data, 'unit') as Unit, mode: text(data, 'mode') as Contract['Calculation']['mode'] } satisfies Contract['Calculation'])}>
          <Select title="Единицы модели" name="unit" options={units} />
          <Select title="Критерий подбора" name="mode" options={[[ 'balanced', 'Баланс' ], [ 'quality', 'Качество' ], [ 'cost', 'Себестоимость' ], [ 'time', 'Скорость' ]]} />
          {!row.auto_slicing_allowed && <p>Для этой заявки требуется ручной расчёт.</p>}
        </CommandForm>}
        <details className="platform-details"><summary>Расчёт по замерам или данным внешнего слайсера</summary>
          <ManualEstimate scope={scope} path={path} reload={jobs.reload} />
        </details>
      </article>
      <article className="card"><h2>Ручное коммерческое предложение</h2>
        <ManualQuote key={row.revision} scope={scope} row={row} reload={reload} />
      </article>
    </div>
    <section className="card"><h2>Результаты расчёта</h2><ErrorNotice error={jobs.error} />
      {jobs.loading ? <Loading /> : jobs.data?.length ? jobs.data.map(job => <article className="platform-form" key={job.id}>
        <div className="section-head"><strong>{job.kind === 'analyze' ? 'Геометрия' : job.kind === 'manual' ? 'Расчёт специалиста' : 'Автоматический расчёт'} · {dateTime(job.created_at)}</strong><State value={job.state} /></div>
        {job.result?.geometry?.size_mm && <p>{job.result.geometry.size_mm.map(value => value.toFixed(2)).join(' × ')} мм</p>}
        {(job.error || job.result?.issues?.length) ? <p className="platform-long">{[job.error, ...job.result?.issues ?? []].filter(Boolean).join(' · ')}</p> : null}
        {job.result?.options?.map((option, index) => <details className="platform-details" key={index}>
          <summary>{option.printer.code} · {rub(option.price.total_cents)} · {hours(option.price.lead_seconds)}</summary>
          <p>Материал {option.material.code} · Себестоимость {rub(option.price.planned_cost_cents)}</p>
          <CommandForm label="Отправить рассчитанное предложение" onSuccess={reload} execute={data =>
            write(path + `/jobs/${job.id}/quote`, scope.user, {
              revision: row.revision, option: index, name: text(data, 'name'), ...quoteDates(data),
            } satisfies Contract['SaveQuote'])}>
            <QuoteFields row={row} />
          </CommandForm>
        </details>)}
      </article>) : <p>Расчётов пока нет.</p>}
    </section>
  </section>;
}

function ManualEstimate({ scope, path, reload }: { scope: Workspace; path: string; reload: () => void }) {
  const profiles = useLoad(signal => Promise.all([
    read<Profile<Contract['PrinterProfile']>[]>(scope.base + '/engineering/profiles/printer', scope.user, signal),
    read<Profile<Contract['MaterialProfile']>[]>(scope.base + '/engineering/profiles/material', scope.user, signal),
  ]), [scope.base, scope.user.uid]);
  const [printer, setPrinter] = useState('');
  const active = profiles.data?.[0].filter(row => row.active) ?? [];
  const technology = active.find(row => row.code === printer)?.data.technology;
  const materials = profiles.data?.[1].filter(row => row.active && (technology === 'sla' ? row.data.family === 'resin' : row.data.family !== 'resin')) ?? [];
  return <>
    <ErrorNotice error={profiles.error} />
    {profiles.loading ? <Loading /> : !active.length ? <ActionLink href={`/space/${scope.slug}/settings#profiles`}>Создать профили</ActionLink> :
      <CommandForm label="Рассчитать по введённым данным" onSuccess={reload} disabled={!printer || !materials.length} execute={data =>
        write(path + '/manual', scope.user, {
          printer, material: text(data, 'material'), reason: text(data, 'reason'), source: text(data, 'source') as Contract['Manual']['source'],
          print_seconds: number(data, 'minutes') * 60, plates: number(data, 'plates'), model_material: text(data, 'model'),
          support_material: text(data, 'support'), other_material: text(data, 'other'),
        } satisfies Contract['Manual'])}>
        <Select title="Профиль принтера" value={printer} onChange={event => setPrinter(event.target.value)} options={[[ '', 'Выберите профиль' ], ...active.map((row): [string, string] => [row.code, row.code])]} />
        <Select title="Профиль материала" name="material" key={printer} options={materials.map(row => [row.code, row.code])} required />
        <Select title="Источник данных" name="source" options={[[ 'operator_estimate', 'Оценка оператора' ], [ 'external_slicer', 'Внешний слайсер' ], [ 'measured', 'Фактический замер' ]]} />
        <Input title="Причина ручного расчёта" name="reason" minLength={5} maxLength={1000} required />
        <Input title="Время печати, мин" name="minutes" type="number" min="1" max="525600" required />
        <Input title="Платформы" name="plates" type="number" min="1" max="100000" defaultValue="1" required />
        <Input title={`Материал изделий, ${technology === 'sla' ? 'мл' : 'г'}`} name="model" type="number" min=".001" step=".001" required />
        <Input title="Расход на поддержки" name="support" type="number" min="0" step=".001" defaultValue="0" required />
        <Input title="Прочий расход" name="other" type="number" min="0" step=".001" defaultValue="0" required />
      </CommandForm>}
  </>;
}

function ManualQuote({ scope, row, reload }: { scope: Workspace; row: Contract['RequestView']; reload: () => void }) {
  const positions = row.positions ?? [];
  const [extraLines, setExtraLines] = useState<number[]>(() => positions.slice(1).map((_, index) => index + 1));
  const nextLine = useRef(Math.max(positions.length, 1));
  const first = positions[0];
  const materials = useLoad(signal => read<Contract['MaterialView'][]>(scope.base + '/materials?limit=100', scope.user, signal), [scope.base, scope.user.uid]);
  return <CommandForm label="Отправить предложение" onSuccess={reload} execute={data => {
    const body: Contract['QuoteInput'] = {
      revision: row.revision, ...quoteDates(data), planned_cost_cents: cents(data.get('cost')),
      lines: [
        { name: text(data, 'name'), quantity: number(data, 'quantity'), unit_price_cents: cents(data.get('price')), technical: technicalLine(data, '', first?.kind === 'model' ? first.asset_ids?.[0] : undefined) },
        ...extraLines.map(id => ({
          name: text(data, `line-${id}-name`), quantity: number(data, `line-${id}-quantity`),
          unit_price_cents: cents(data.get(`line-${id}-price`)), technical: technicalLine(data, `line-${id}-`, positions[id]?.kind === 'model' ? positions[id].asset_ids?.[0] : undefined),
        })),
      ],
    };
    return write(scope.base + `/requests/${row.id}/quotes`, scope.user, body);
  }}>
    <QuoteFields row={row} />
    <Input title="Цена за изделие, ₽" name="price" type="number" min="0" step=".01" defaultValue={first ? first.estimate_cents == null ? undefined : first.estimate_cents / first.quantity / 100 : row.estimate_cents == null ? undefined : row.estimate_cents / row.quantity / 100} required />
    <Input title="Себестоимость всей заявки, ₽" name="cost" type="number" min="0" step=".01" required />
    <Input title="Количество по позиции" name="quantity" type="number" min="1" max="100000" defaultValue={first?.quantity ?? row.quantity} required />
    <TechnicalFields prefix="" materials={materials.data ?? []} />
    {extraLines.map((id, index) => <fieldset className="fields" key={id}>
      <legend>Позиция {index + 2}</legend>
      <Input title={`Название позиции ${index + 2}`} name={`line-${id}-name`} maxLength={160} defaultValue={positions[id]?.name} required />
      <Input title={`Количество по позиции ${index + 2}`} name={`line-${id}-quantity`} type="number" min="1" max="100000" defaultValue={positions[id]?.quantity ?? 1} required />
      <Input title={`Цена за изделие по позиции ${index + 2}, ₽`} name={`line-${id}-price`} type="number" min="0" step=".01" required />
      <TechnicalFields prefix={`line-${id}-`} materials={materials.data ?? []} />
      <button className="button" type="button" onClick={() => setExtraLines(lines => lines.filter(line => line !== id))}>Убрать позицию {index + 2}</button>
    </fieldset>)}
    <button className="button" type="button" disabled={extraLines.length >= 29} onClick={() => {
      const id = nextLine.current++;
      setExtraLines(lines => [...lines, id]);
    }}>Добавить позицию</button>
  </CommandForm>;
}

function technicalLine(data: FormData, prefix: string, modelAssetId?: string): Contract['Technical'] | null {
    const technology = text(data, prefix + 'technology');
    const family = technology as Contract['Technical']['technology'];
    const mat = optional(data, prefix + 'material');
    const nested = mat && checked(data, prefix + 'allowNesting');
    return technology ? {
      technology: family, material_id: mat, model_asset_id: modelAssetId,
      ...(family === 'fdm' && {
        layer_height_mm: optional(data, prefix + 'layer'), infill_percent: optional(data, prefix + 'infill') ? number(data, prefix + 'infill') : null,
        ...(nested && { nesting: { walls: number(data, prefix + 'walls'), supports: checked(data, prefix + 'supports'), nozzle_mm: number(data, prefix + 'nozzle'), brim_mm: number(data, prefix + 'brim'), raft_layers: number(data, prefix + 'raft') } }),
      }),
      ...(family === 'sla' && nested && { sla_nesting: { platform_lift_mm: number(data, prefix + 'lift'), base_height_mm: number(data, prefix + 'baseHeight'), base_margin_mm: number(data, prefix + 'margin') } }),
    } : null;
}

function TechnicalFields({ prefix, materials }: { prefix: string; materials: Contract['MaterialView'][] }) {
  const [technology, setTechnology] = useState('');
  return <details className="platform-details"><summary>Технологические параметры производства</summary><div className="fields">
      <Select title="Технология изготовления" name={prefix + 'technology'} value={technology} onChange={event => setTechnology(event.target.value)}
        options={[[ '', 'Уточнить позже' ], [ 'fdm', 'FDM' ], [ 'sla', 'SLA' ], [ 'other', 'Другая' ]]} />
      {['fdm', 'sla'].includes(technology) && <>
        <Select title="Материал изготовления" name={prefix + 'material'} key={technology} options={[[ '', 'Уточнить позже' ],
          ...materials.filter(row => row.unit === (technology === 'sla' ? 'ml' : 'g')).map((row): [string, string] => [row.id, row.name])]} />
        <label className="check"><input type="checkbox" name={prefix + 'allowNesting'} />Зафиксировать параметры совместной печати</label>
        {technology === 'fdm' ? <>
          <Input title="Высота слоя, мм" name={prefix + 'layer'} type="number" step=".01" min=".01" defaultValue=".2" required />
          <Input title="Заполнение, %" name={prefix + 'infill'} type="number" min="0" max="100" defaultValue="15" required />
          <Input title="Стенки" name={prefix + 'walls'} type="number" min="1" max="20" defaultValue="2" required />
          <Input title="Сопло, мм" name={prefix + 'nozzle'} type="number" min=".15" max="1.2" step=".01" defaultValue=".4" required />
          <Input title="Кайма, мм" name={prefix + 'brim'} type="number" min="0" max="20" step=".1" defaultValue="0" required />
          <Input title="Подложка, слои" name={prefix + 'raft'} type="number" min="0" max="8" defaultValue="0" required />
          <label className="check"><input type="checkbox" name={prefix + 'supports'} />Поддержки</label>
        </> : <>
          <Input title="Подъём, мм" name={prefix + 'lift'} type="number" min="0" max="40" defaultValue="5" required />
          <Input title="Высота основания, мм" name={prefix + 'baseHeight'} type="number" min="0" max="20" defaultValue="2" required />
          <Input title="Припуск основания, мм" name={prefix + 'margin'} type="number" min="0" max="30" defaultValue="3" required />
        </>}
      </>}
    </div></details>;
}
