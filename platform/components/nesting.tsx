'use client';

import { Pager, pageSize } from './resources';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { cents, dateTime, hours, read, rub, short, write, type Contract } from '../lib/api';
import { modelFormats, units, working } from '../lib/engineering';
import type { Workspace } from '../lib/workspace';
import { CommandForm, iso, number, text } from './forms';
import { InventoryAllocation, selectedUnits } from './inventory-allocation';
import { ActionLink, Empty, ErrorNotice, Facts, Heading, Input, Loading, Select, State, useLoad } from './ui';

type Position = Contract['NestingPlacement'];
type Line = Contract['NestingLine'];
type Point = [number, number];
type Polygon = Point[][];
type Geometry = { type: 'Polygon'; coordinates: Polygon } | { type: 'MultiPolygon'; coordinates: Polygon[] };
type Placement = Omit<Position, 'plate'> & { order_id: string; item_id: string; outline: Geometry | null };
interface Plate { index: number; placements: Placement[]; used_percent: number; print_seconds?: number; }
interface Allocation { order_id: string; nested_cost_cents: number; separate_cost_cents: number; shared_cost_cents: number; savings_cents: number; }
interface Option {
  id: string;
  printer: string;
  algorithm: string;
  printer_profile: { data: { bed_mm: [number, number, number] } };
  bed: Geometry;
  working_area: Geometry;
  plates: Plate[];
  verification: 'fdm_slicer' | 'geometry_only';
  verified: boolean;
  feasible: boolean | null;
  cost_cents?: number;
  saving_cents?: number;
  print_seconds?: number;
  saved_print_seconds?: number;
  separate?: { cost_cents: number; print_seconds: number; plates: number };
  order_allocations?: Allocation[];
}
interface Batch {
  id: string;
  state: string;
  created_at: string;
  error?: string | null;
  technology?: 'fdm' | 'sla';
  material_id?: string;
  parent_id?: string | null;
  result?: {
    best_option_id: string | null;
    comparison_complete: boolean;
    options: Option[];
    comparisons: { id: string; printer: string; algorithm: string; reason?: string }[];
    incompatible_printers: { printer?: string; reason?: string }[];
  };
  recorded_plates?: { plate: number; option: string }[];
}

const algorithms: Record<string, string> = { 'bottom-left': 'Bottom-Left', bottom_left: 'Bottom-Left', outline: 'Размещение по контуру', shelves: 'Полки', shelf: 'Полки', manual: 'Ручное размещение' };
const palette = ['#5475e4', '#9259c8', '#159783', '#c97e25', '#b74c83', '#477d9d', '#82583b', '#5f8d36'];
const batchRoute = (scope: Workspace, id?: string) => `/space/${scope.slug}/nesting${id ? '/' + id : ''}`;
const apiPath = (scope: Workspace) => scope.base + '/engineering/nesting';

export function Nesting({ scope, id }: { scope: Workspace; id?: string }) {
  return <>
    <Heading title="Совместная печать">Разместите изделия из подтверждённых заказов на рабочих платформах студии.</Heading>
    {id ? <BatchDetail scope={scope} id={id} key={id} /> : <BatchList scope={scope} />}
  </>;
}

function BatchList({ scope }: { scope: Workspace }) {
  const router = useRouter();
  const [filtered, setFiltered] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [page, setPage] = useState(0);
  const [historyPage, setHistoryPage] = useState(0);
  const orders = useLoad(signal => read<Contract['OrderView'][]>(
    scope.base + '/orders?' + new URLSearchParams({ limit: String(pageSize), offset: String(page * pageSize), nesting: 'true', q: filtered }),
    scope.user, signal), [scope.base, scope.user.uid, page, filtered]);
  const history = useLoad(signal => read<Batch[]>(apiPath(scope) + `?limit=${pageSize}&offset=${historyPage * pageSize}`,
    scope.user, signal), [scope.base, scope.user.uid, historyPage]);

  function updateLine(line: Line) {
    setLines(items => [...items.filter(item => item.item_id !== line.item_id), ...(line.quantity ? [line] : [])]);
  }

  const show = orders.data;
  return <>
    <section className="card"><h2>Заказы для размещения</h2>
      <div className="platform-form"><Input title="Поиск заказов" type="search" value={filtered} maxLength={160} onChange={event => { setFiltered(event.target.value); setPage(0); }} /></div>
      <ErrorNotice error={orders.error} />
      {orders.loading ? <Loading /> : show?.length ? show.map(row => <OrderLines key={row.id} scope={scope} row={row} lines={lines} change={updateLine} />) :
        <Empty>Подходящих заказов с моделью пока нет.</Empty>}
      {show && <Pager page={page} count={show.length} change={setPage} />}
      <p aria-live="polite">Выбрано позиций {lines.length} · Изделий {lines.reduce((sum, line) => sum + line.quantity, 0)}</p>
      {!!lines.length && <ul className="platform-list">{lines.map(line => <li key={line.item_id}>
        № {short(line.order_id)} · {line.quantity} шт. <button className="button text-button" type="button" onClick={() => updateLine({ ...line, quantity: 0 })}>Убрать позицию</button>
      </li>)}</ul>}
      <CommandForm label="Найти размещение" disabled={!lines.length || lines.reduce((sum, line) => sum + line.quantity, 0) > 100} execute={async data => {
        const batch = await write<Batch>(apiPath(scope), scope.user, { items: lines, start_after: iso(data, 'start') } satisfies Contract['NestingRequest']);
        router.push(batchRoute(scope, batch.id));
      }}>
        <Input title="Начинать сравнение сроков с" name="start" type="datetime-local" />
        <small>До 100 изделий в одном расчёте. Система проверит совместимость производства по согласованным предложениям.</small>
      </CommandForm>
    </section>
    <section className="card"><h2>История размещений</h2><ErrorNotice error={history.error} />
      {history.loading ? <Loading /> : history.data?.length ? history.data.map(batch => <div className="platform-row" key={batch.id}>
        <span>№ {short(batch.id)} · {dateTime(batch.created_at)} · <State value={batch.state} /></span>
        <ActionLink href={batchRoute(scope, batch.id)}>Открыть размещение</ActionLink>
      </div>) : <Empty>Расчётов пока нет.</Empty>}
      {history.data && <Pager page={historyPage} count={history.data.length} change={setHistoryPage} />}
    </section>
  </>;
}

function OrderLines({ scope, row, lines, change }: { scope: Workspace; row: Contract['OrderView']; lines: Line[]; change: (line: Line) => void }) {
  const [open, setOpen] = useState(false);
  return <details className="platform-details" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{row.title} · № {short(row.id)}{lines.some(line => line.order_id === row.id) ? ' · Выбрано' : ''}</summary>
    {open && <LineChoices scope={scope} row={row} lines={lines} change={change} />}
  </details>;
}

function LineChoices({ scope, row, lines, change }: { scope: Workspace; row: Contract['OrderView']; lines: Line[]; change: (line: Line) => void }) {
  const result = useLoad(signal => Promise.all([
    read<Contract['OrderView']>(scope.base + '/orders/' + row.id, scope.user, signal),
    read<Contract['FileInfo'][]>(scope.base + `/requests/${row.request_id}/files`, scope.user, signal),
  ]), [scope.base, scope.user.uid, row.id, row.request_id]);
  const assets = result.data?.[1].filter(file => file.state === 'ready' && modelFormats.includes(file.format)) ?? [];
  const items = result.data?.[0].items?.filter(item => item.technical?.material_id && ['fdm', 'sla'].includes(String(item.technical?.technology))) ?? [];
  return <><ErrorNotice error={result.error} />{result.loading ? <Loading /> :
    !items.length || !assets.length ? <p>Нужны проверенная модель и согласованное предложение с параметрами печати.</p> : items.map(item => {
      const line = lines.find(current => current.item_id === item.id);
      return <fieldset className="card" key={item.id}><legend>{item.name}</legend>
        <CommandForm label={line ? 'Обновить позицию' : 'Добавить позицию'} execute={async data => {
          change({ order_id: row.id, item_id: item.id, asset_id: text(data, 'asset'), quantity: number(data, 'quantity'),
            unit: text(data, 'unit') as Contract['NestingLine']['unit'] });
        }}>
          <Select title="Модель" name="asset" defaultValue={line?.asset_id} options={assets.map(asset => [asset.id, asset.filename])} />
          <Input title="Количество изделий" name="quantity" type="number" min="1" max={Math.min(100, item.quantity)} defaultValue={line?.quantity ?? Math.min(100, item.quantity)} required />
          <Select title="Единицы" name="unit" defaultValue={line?.unit ?? 'auto'} options={units} />
          <small>Для STL и OBJ укажите фактические единицы, если они не сохранены в рассчитанной смете.</small>
        </CommandForm>
      </fieldset>;
    })}</>;
}

function BatchDetail({ scope, id }: { scope: Workspace; id: string }) {
  const [batch, setBatch] = useState<Batch>();
  const [error, setError] = useState<unknown>();
  const [revision, refresh] = useState(0);
  const [selected, setSelected] = useState('');
  const path = apiPath(scope) + '/' + id;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const data = await read<Batch>(path, scope.user, controller.signal);
        if (controller.signal.aborted) return;
        setBatch(data);
        setError(undefined);
        if (working(data.state)) timer = setTimeout(update, 2500);
      } catch (failure) { if (!controller.signal.aborted) setError(failure); }
    };
    void update();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, scope.user, revision]);
  const result = batch?.result;
  const option = result?.options.find(candidate => candidate.id === selected) ??
    result?.options.find(candidate => candidate.id === result.best_option_id) ?? result?.options[0];

  return <>
    <div className="actions"><ActionLink href={batchRoute(scope)} icon="back">К размещениям</ActionLink>
      {batch?.parent_id && <ActionLink href={batchRoute(scope, batch.parent_id)}>Исходное размещение</ActionLink>}
      <button className="button" type="button" onClick={() => refresh(value => value + 1)}>Обновить</button></div>
    <ErrorNotice error={error} />
    {!batch && !error && <Loading />}
    {batch && <>
      <section className="card">
        <div className="section-head"><h2>Размещение № {short(batch.id)}</h2><State value={batch.state} /></div>
        {working(batch.state) ? <>
          <Loading>Сравниваем платформы и варианты размещения…</Loading>
          <CommandForm label="Отменить расчёт" onSuccess={() => refresh(value => value + 1)} execute={() => write(path + '/cancel', scope.user, {})}>{null}</CommandForm>
        </> : batch.error && batch.error !== 'sla_geometry_only' ? <p className="platform-long">Причина {batch.error}</p> : null}
        {result && !result.comparison_complete && <p className="notice">Время поиска истекло. Показаны варианты, которые система успела проверить.</p>}
        {result && !!result.options.length && <Select title="Принтер и алгоритм" value={option?.id ?? ''} onChange={event => setSelected(event.target.value)}
          options={result.options.map(item => [item.id, `${item.printer} · ${algorithms[item.algorithm] ?? item.algorithm}${item.id === result.best_option_id ? ' · Лучший вариант' : ''}`])} />}
        {result && !result.options.length && <Empty>Размещение не найдено. Проверьте единицы, габариты и совместимость профилей.</Empty>}
        {result?.comparisons.some(item => item.reason) && <details className="platform-details"><summary>Причины отказа отдельных вариантов</summary>
          <ul className="platform-list">{result.comparisons.filter(item => item.reason).map(item => <li key={item.id}>{item.printer} · {algorithms[item.algorithm] ?? item.algorithm} · {item.reason}</li>)}</ul>
        </details>}
        {!!result?.incompatible_printers?.length && <details className="platform-details"><summary>Несовместимые принтеры</summary>
          <ul className="platform-list">{result.incompatible_printers.map((item, index) => <li key={index}>{item.printer ?? 'Профиль'} · {item.reason ?? 'Недоступен'}</li>)}</ul>
        </details>}
      </section>
      {option && <LayoutEditor key={option.id} scope={scope} path={path} option={option} batch={batch} reload={() => refresh(value => value + 1)} />}
    </>}
  </>;
}

function polygons(geometry: Geometry | null): Polygon[] {
  if (!geometry) return [];
  return geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
}

function outline(geometry: Geometry | null, transform: (point: Point) => Point = point => point) {
  return polygons(geometry).flatMap(polygon => polygon.map(ring =>
    ring.map((point, index) => `${index ? 'L' : 'M'}${transform(point).join(' ')}`).join(' ') + ' Z')).join(' ');
}

function movedOutline(piece: Placement, placement: Position) {
  const theta = (placement.rotation_deg - piece.rotation_deg) * Math.PI / 180;
  const cosine = Math.cos(theta), sine = Math.sin(theta);
  const rotated = ([x, y]: Point): Point => [(x - piece.x_mm) * cosine - (y - piece.y_mm) * sine, (x - piece.x_mm) * sine + (y - piece.y_mm) * cosine];
  const points = polygons(piece.outline).flat(2).map(rotated);
  const minX = Math.min(...points.map(point => point[0])), minY = Math.min(...points.map(point => point[1]));
  return outline(piece.outline, point => {
    const [x, y] = rotated(point);
    return [x - minX + placement.x_mm, y - minY + placement.y_mm];
  });
}

function LayoutEditor({ scope, path, option, batch, reload }: { scope: Workspace; path: string; option: Option; batch: Batch; reload: () => void }) {
  const router = useRouter();
  const [plateIndex, setPlateIndex] = useState(0);
  const [positions, setPositions] = useState<Position[]>(() => option.plates.flatMap(plate => plate.placements.map(piece => ({
    copy_id: piece.copy_id, plate: plate.index, x_mm: piece.x_mm, y_mm: piece.y_mm, rotation_deg: piece.rotation_deg,
  }))));
  const [selected, setSelected] = useState('');
  const [dirty, setDirty] = useState(false);
  const drag = useRef<{ id: string; dx: number; dy: number } | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const [width, height] = option.printer_profile.data.bed_mm;
  const pieces = option.plates.flatMap(plate => plate.placements);
  const orders = [...new Set(pieces.map(piece => piece.order_id))].sort();
  const colors = new Map(orders.map((id, index) => [id, palette[index % palette.length]]));
  const editable = !batch.recorded_plates?.length;
  const current = positions.find(position => position.copy_id === selected);
  const geometryOnly = option.verification === 'geometry_only';
  const visible = positions.filter(position => position.plate === plateIndex);
  const rounding = (value: number) => Math.round(value * 100) / 100;
  const patch = (copy: string, delta: Partial<Position>) => {
    if (!editable) return;
    setDirty(true);
    setPositions(rows => rows.map(row => row.copy_id === copy ? { ...row, ...delta } : row));
  };
  function world(x: number, y: number) {
    const matrix = svg.current?.getScreenCTM();
    if (!matrix) return null;
    const point = new DOMPoint(x, y).matrixTransform(matrix.inverse());
    return { x: point.x, y: height - point.y };
  }

  return <section className="card">
    <div className="section-head"><h2>Печатная платформа</h2>
      <span className={`badge ${geometryOnly ? 'warning' : 'positive'}`}>{geometryOnly ? 'SLA · Геометрическая проверка' : 'FDM · Проверено слайсером'}</span>
    </div>
    {geometryOnly && <p>Для SLA требуется ручная проверка поддержек, времени и расхода смолы.</p>}
    {!geometryOnly && option.feasible === false && <p className="notice">Вариант не укладывается в сроки или доступные остатки. Проверьте заказ и склад.</p>}
    {dirty && <p className="notice">Изменённый контур предварительный. Запустите повторную проверку пересечений и границ.</p>}
    <Select title="Номер платформы" value={String(plateIndex)}
      onChange={event => { setPlateIndex(Number(event.target.value)); setSelected(''); }}
      options={option.plates.map(plate => [String(plate.index), `Платформа ${plate.index + 1} · ${plate.used_percent}% занято`])} />
    <svg ref={svg} className="platform-nesting" viewBox={`-3 -3 ${width + 6} ${height + 6}`} role="img" aria-label="Контуры изделий на печатной платформе"
      onPointerMove={event => {
        if (!drag.current) return;
        const point = world(event.clientX, event.clientY);
        if (point) patch(drag.current.id, {
          x_mm: rounding(Math.min(2000, Math.max(0, point.x - drag.current.dx))),
          y_mm: rounding(Math.min(2000, Math.max(0, point.y - drag.current.dy))),
        });
      }} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
      <g transform={`translate(0 ${height}) scale(1 -1)`}>
        <path d={outline(option.bed)} fill="#dce3f6" stroke="#a0a9c2" strokeWidth="0.6" fillRule="evenodd" />
        <path d={outline(option.working_area)} fill="#f8f9fe" stroke="#8193c2" strokeDasharray="2 2" strokeWidth="0.8" fillRule="evenodd" />
        {visible.map(position => {
          const piece = pieces.find(piece => piece.copy_id === position.copy_id)!;
          return <path key={piece.copy_id} d={movedOutline(piece, position)} data-piece={piece.copy_id} fill={colors.get(piece.order_id)}
            opacity={0.84} fillRule="evenodd" stroke={selected === piece.copy_id ? '#1c2850' : '#fff'} strokeWidth={selected === piece.copy_id ? '1.35' : '0.65'}
            onPointerDown={event => {
              setSelected(piece.copy_id);
              if (!editable) return;
              const point = world(event.clientX, event.clientY);
              if (!point) return;
              svg.current!.setPointerCapture(event.pointerId);
              drag.current = { id: piece.copy_id, dx: point.x - position.x_mm, dy: point.y - position.y_mm };
            }}><title>Заказ № {short(piece.order_id)} · Изделие {piece.copy_id.split(':').at(-1)}</title></path>;
        })}
      </g>
    </svg>
    {visible.some(position => !pieces.find(piece => piece.copy_id === position.copy_id)?.outline) && <p>Для части изделий упрощённый контур недоступен. Их координаты остаются в списке и учитываются при проверке.</p>}
    <div className="platform-choice" aria-label="Цвета заказов">{orders.map(id =>
      <span key={id} className="badge" style={{ backgroundColor: colors.get(id), color: 'white' }}>№ {short(id)}</span>)}</div>
    <div className="fields platform-form">
      <Select title="Изделие на платформе" value={selected} onChange={event => setSelected(event.target.value)} options={[
        ['', 'Выберите изделие'], ...visible.map(row => {
          const piece = pieces.find(piece => piece.copy_id === row.copy_id)!;
          return [row.copy_id, `Заказ № ${short(piece.order_id)} · Позиция ${short(piece.item_id)} · Копия ${row.copy_id.split(':').at(-1)}`] as [string, string];
        }),
      ]} />
      {current && <div className="cards three">
        {([['x_mm', 'X, мм'], ['y_mm', 'Y, мм'], ['rotation_deg', 'Поворот, °']] as const).map(([key, title]) =>
          <Input title={title} type="number" key={key} min="0" max={key === 'rotation_deg' ? '359.9' : '2000'} step=".01" disabled={!editable}
            value={current[key]} onChange={event => patch(current.copy_id, { [key]: Number(event.target.value) })} />)}
      </div>}
      {editable && <CommandForm label="Проверить изменённое размещение" disabled={!dirty} execute={async () => {
        if (positions.some(position => position.x_mm < 0 || position.x_mm > 2000 || position.y_mm < 0 || position.y_mm > 2000 || position.rotation_deg < 0 || position.rotation_deg >= 360)) throw new Error('Координаты или угол выходят за допустимые пределы.');
        const revised = await write<Batch>(path + '/layout', scope.user, { printer: option.printer, placements: positions } satisfies Contract['NestingLayout']);
        router.push(batchRoute(scope, revised.id));
      }}>{null}</CommandForm>}
    </div>
    {option.separate && <><h2>Совместная и раздельная печать</h2>
      <Facts values={[
        ['Совместно', `${option.plates.length} пл. · ${hours(option.print_seconds ?? 0)} · ${rub(option.cost_cents)}`],
        ['Раздельно', `${option.separate.plates} пл. · ${hours(option.separate.print_seconds)} · ${rub(option.separate.cost_cents)}`],
        ['Экономия', `${hours(option.saved_print_seconds ?? 0)} · ${rub(option.saving_cents)}`],
      ]} />
      <h2>Распределение расходов</h2>
      {option.order_allocations?.map(row => <div className="platform-row" key={row.order_id}>
        <ActionLink href={`/space/${scope.slug}/orders/${row.order_id}`}>Заказ № {short(row.order_id)}</ActionLink>
        <span>Вместе {rub(row.nested_cost_cents)} · Отдельно {rub(row.separate_cost_cents)} · Доля общих расходов {rub(row.shared_cost_cents)}</span>
      </div>)}
    </>}
    {batch.state === 'done' && option.verified && option.feasible && !dirty &&
      (batch.recorded_plates?.some(record => record.plate === plateIndex) ? <p className="notice">Факт по этой платформе учтён.</p> :
        !batch.recorded_plates?.some(record => record.option !== option.id) && <details className="platform-details"><summary>Учесть фактическую печать</summary>
          <CommandForm label="Сохранить факт платформы" onSuccess={reload} execute={data =>
            write(path + '/actual', scope.user, { option: option.id, plate: plateIndex, material_g: text(data, 'material'),
              print_seconds: number(data, 'minutes') * 60, shared_cost_cents: cents(data.get('cost')), units: selectedUnits(data) })}>
            <Input title="Фактический расход, г" name="material" type="number" min=".001" step=".001" required />
            {batch.material_id && <InventoryAllocation scope={scope} material={batch.material_id} unit="г" />}
            <Input title="Фактическое время, мин" name="minutes" type="number" min="1" max="10080" required />
            <Input title="Прочие общие расходы, ₽" name="cost" type="number" min="0" step=".01" defaultValue="0" required />
          </CommandForm>
        </details>)}
  </section>;
}
