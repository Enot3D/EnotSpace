import { dateTime, rub, type Contract } from '../lib/api';

export function RequestPositions({ row, estimates = true, calculated }: { row: Contract['RequestView']; estimates?: boolean; calculated?: Map<string, number> }) {
  if (!row.positions?.length) return <>{row.comment && <p className="platform-long">{row.comment}</p>}</>;
  return <ul className="platform-list position-list">{row.positions.map((item, index) => {
    const value = item.estimate_cents ?? calculated?.get(item.asset_ids?.[0] ?? '');
    return <li key={index}>
    <strong>{item.name}</strong> · {item.quantity} шт.
    {estimates && <> · {value == null ? 'По согласованию' : rub(value)}</>}
    <p>{item.priority === 'strength' ? 'Прочность' : 'Внешний вид'} · Цвет: {item.color || 'по согласованию'}</p>
    {item.comment && item.comment !== item.name && <p className="platform-long">{item.comment}</p>}
  </li>; })}</ul>;
}

export function HistoryFacts({ date, due, value }: { date: string; due?: string | null; value?: number | null }) {
  return <p>{dateTime(date)} · {value == null ? 'Цена по согласованию' : rub(value)}{due && <> · Готовность до {dateTime(due)}</>}</p>;
}
