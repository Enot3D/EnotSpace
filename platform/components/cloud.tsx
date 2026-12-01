'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import type { User } from '@firebase/auth';
import { label, read, write, type Contract } from '../lib/api';
import { useSession } from '../lib/auth';
import { Account } from './account';
import { CommandForm, text } from './forms';
import { ActionLink, ErrorNotice, Heading, Input, Loading, Shell, useLoad } from './ui';

type Mode = 'login' | 'signup' | 'profile' | 'create';

export function Cloud({ mode }: { mode: Mode }) {
  const session = useSession('studio');
  const [, update] = useState(0);

  return <Shell product="cloud">
    <Heading title={mode === 'profile' ? 'Профиль' : 'Управление студией'} />
    <ErrorNotice error={session.error ? new Error(session.error) : undefined} />
    {session.loading ? <Loading /> : !session.error && (
      session.user ? <Studios key={session.user.uid} user={session.user} mode={mode} onVerified={() => update(value => value + 1)} /> :
        <div className="auth-panel"><Account audience="studio" user={null} initialMode={mode === 'signup' ? 'signup' : 'login'} /></div>
    )}
  </Shell>;
}

function Studios({ user, mode, onVerified }: { user: User; mode: Mode; onVerified: () => void }) {
  const router = useRouter();
  const studios = useLoad(signal => read<Contract['StudioView'][]>('/v1/studios', user, signal), [user.uid]);
  const draft = useRef<{ name: string; slug: string } | null>(null);
  const destination = studios.data?.length === 1 && (mode === 'login' || mode === 'signup') ? studios.data[0].slug : undefined;

  useEffect(() => {
    if (destination) router.replace(`/space/${destination}`);
  }, [destination, router]);

  if (destination) return <Loading>Открываем кабинет…</Loading>;

  return <div className="cards two">
    <Account audience="studio" user={user} onVerified={onVerified} />
    <section className="card">
      <h2>Мои студии</h2>
      <ErrorNotice error={studios.error} />
      {studios.loading ? <Loading /> : studios.data && <>
        {!studios.data.length && <p>Если вас пригласили в студию, передайте владельцу идентификатор из профиля.</p>}
        {studios.data.map(studio => <div className="platform-row" key={studio.id}>
          <div><strong>{studio.name}</strong><p>{label(studio.role)}</p></div>
          <ActionLink href={`/space/${studio.slug}`}>Открыть кабинет</ActionLink>
        </div>)}
        {(mode === 'create' || !studios.data.length) ? (
          user.emailVerified ? <CommandForm label="Создать студию" execute={async data => {
            const name = text(data, 'name');
            if (draft.current?.name !== name) draft.current = { name, slug: 'studio-' + crypto.randomUUID().slice(0, 12) };
            const studio = await write<Contract['StudioView']>('/v1/studios', user, draft.current);
            router.push(`/space/${studio.slug}/settings`);
          }}>
            <Input title="Название студии" name="name" maxLength={100} required />
          </CommandForm> : <p>Подтвердите почту, чтобы создать студию.</p>
        ) : <ActionLink href="/cloud?mode=create" icon="plus">Создать студию</ActionLink>}
      </>}
    </section>
  </div>;
}
