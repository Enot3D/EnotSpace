'use client';

import { useState } from 'react';
import { read, type Contract } from '../lib/api';
import { ActionLink, Empty, ErrorNotice, Heading, Loading, Shell, useLoad } from './ui';

const pageSize = 12;

export function Storefronts({ initial }: { initial?: Contract['StorefrontListing'][] }) {
  const [offset, setOffset] = useState(0);
  const stores = useLoad(signal => read<Contract['StorefrontListing'][]>(
    '/v1/public/storefronts?' + new URLSearchParams({ limit: String(pageSize + 1), offset: String(offset) }),
    null, signal), [offset]);
  const rows = stores.data ?? (offset === 0 && stores.loading && initial?.length ? initial : undefined);

  return <Shell product="order">
    <Heading title="Заказать 3D-печать">Выберите студию для вашего заказа.</Heading>
    <ErrorNotice error={stores.error} />
    {stores.error != null && <button className="button" type="button" onClick={stores.reload}>Повторить загрузку</button>}
    {stores.loading && !rows ? <div className="platform-card-list" aria-busy="true">
      <article className="card fields"><Loading>Загружаем витрины…</Loading><div className="skeleton-line" /><div className="skeleton-line short" /></article>
    </div> : rows && <>
      {!rows.length && <Empty>Сейчас нет открытых витрин.</Empty>}
      <div className="platform-card-list">
        {rows.slice(0, pageSize).map(store => <article className="card" key={store.slug}>
          <h2>{store.name}</h2>
          {store.description && <p>{store.description}</p>}
          <ActionLink href={`/order/${store.slug}`} primary>Открыть витрину</ActionLink>
        </article>)}
      </div>
      {(offset > 0 || rows.length > pageSize) && <div className="actions">
        <button className="button" type="button" disabled={!offset} onClick={() => setOffset(offset - pageSize)}>Назад</button>
        <button className="button" type="button" disabled={rows.length <= pageSize} onClick={() => setOffset(offset + pageSize)}>Далее</button>
      </div>}
    </>}
  </Shell>;
}
