'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { User } from '@firebase/auth';
import { read, rub, write, type Contract } from '../lib/api';
import { useSession } from '../lib/auth';
import { Account } from './account';
import { CommandForm, text } from './forms';
import { ActionLink, Empty, ErrorNotice, Heading, Input, Loading, Shell, useLoad } from './ui';

export function Cloud() {
  const session = useSession('studio');
  const [, update] = useState(0);
  const plans = useLoad(signal => read<Contract['PlanView'][]>('/v1/plans', null, signal), []);

  return <Shell product="cloud">
    <Heading title="ENOT Cloud">Создайте рабочее пространство для студии 3D-печати.</Heading>
    <ErrorNotice error={session.error ? new Error(session.error) : undefined} />
    {session.loading ? <Loading /> : !session.error && <div className="cards two">
      <Account audience="studio" user={session.user} onVerified={() => update(value => value + 1)} />
      {session.user ? <Studios key={session.user.uid} user={session.user} /> : <OpenStudio />}
    </div>}
    {session.user && <OpenStudio />}
    <section className="card">
      <h2>Тарифы</h2>
      <ErrorNotice error={plans.error} />
      {plans.loading ? <Loading /> : plans.data?.map(plan => <div key={plan.code} className="platform-row">
        <strong>{plan.name}</strong><span>{plan.monthly_cents == null ? 'Условия пилота согласовываются со студией' : rub(plan.monthly_cents)} · {Math.round(plan.storage_bytes / 2 ** 20)} МиБ файлов</span>
      </div>)}
      <p>Подключение и изменение платной подписки недоступны.</p>
    </section>
  </Shell>;
}

function Studios({ user }: { user: User }) {
  const router = useRouter();
  const studios = useLoad(signal => read<Contract['StudioView'][]>('/v1/studios', user, signal), [user.uid]);
  return <section className="card">
    <h2>Мои студии</h2>
    <ErrorNotice error={studios.error} />
    {studios.loading ? <Loading /> : studios.data && !studios.data.length ? <Empty>Вы пока не создали студию.</Empty> :
      studios.data?.map(studio => <div className="actions platform-form" key={studio.id}>
        <ActionLink primary href={`/space/${studio.slug}`}>{studio.name}</ActionLink><ActionLink href={`/order/${studio.slug}`}>Витрина</ActionLink>
      </div>)}
    <CommandForm label="Создать студию" disabled={!user.emailVerified} execute={async data => {
      const body: Contract['StudioCreate'] = { name: text(data, 'name'), slug: text(data, 'slug') };
      const studio = await write<Contract['StudioView']>('/v1/studios', user, body);
      router.push(`/space/${studio.slug}/settings`);
    }}>
      <Input title="Название студии" name="name" maxLength={100} required />
      <Input title="Адрес студии" name="slug" minLength={3} maxLength={64} autoCapitalize="none" pattern="[a-z0-9]+(?:-[a-z0-9]+)*" placeholder="enot-labs" required />
      {!user.emailVerified && <small>Чтобы создать студию, подтвердите почту.</small>}
    </CommandForm>
  </section>;
}

function OpenStudio() {
  const router = useRouter();
  return <section className="card">
    <h2>Открыть кабинет студии</h2>
    <CommandForm label="Открыть кабинет" execute={async data => { router.push(`/space/${text(data, 'slug')}`); }}>
      <Input title="Адрес рабочего пространства" name="slug" minLength={3} maxLength={64} autoCapitalize="none" pattern="[a-z0-9]+(?:-[a-z0-9]+)*" required />
    </CommandForm>
  </section>;
}
