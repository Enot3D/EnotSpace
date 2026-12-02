'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { rememberStudio, write, type Contract } from '../lib/api';
import { useSession } from '../lib/auth';
import { Account } from './account';
import { CommandForm } from './forms';
import { ActionLink, Heading, Loading, Shell } from './ui';

export function Invitation({ slug }: { slug: string }) {
  const session = useSession('studio');
  const router = useRouter();
  const mode = useSearchParams().get('mode');
  const [invitation, setInvitation] = useState<Contract['StaffInviteAccept']>();
  const [loaded, setLoaded] = useState(false);
  const [, refresh] = useState(0);

  useEffect(() => {
    const [id, proof] = window.location.hash.slice(1).split('.');
    if (/^[0-9a-f-]{36}$/.test(id ?? '') && /^[0-9a-f]{64}$/.test(proof ?? '')) setInvitation({ id, proof });
    setLoaded(true);
  }, []);

  const user = session.user;

  return <Shell product="cloud">
    <Heading title="Приглашение в студию">Войдите и подтвердите почту, чтобы принять приглашение.</Heading>
    {!loaded || session.loading ? <Loading /> : !invitation ?
      <p className="notice">Откройте полную ссылку, которую отправил владелец студии.</p> :
      <div className="cards two">
        <Account audience="studio" user={user} initialMode={mode === 'signup' || mode === 'reset' ? mode : 'login'} onVerified={() => refresh(value => value + 1)} />
        {user?.emailVerified && <section className="card fields"><h2>Открыть доступ</h2>
          <p>Приглашение будет принято для {user.email}.</p>
          <CommandForm label="Принять приглашение" execute={async () => {
            const studio = await write<Contract['StudioView']>(`/v1/staff-invites/${slug}/accept`, user, invitation, 'POST', invitation.id);
            rememberStudio(user, studio);
            router.replace(`/space/${slug}/${studio.role === 'operator' ? 'production' : ''}`.replace(/\/$/, ''));
          }}>{null}</CommandForm>
        </section>}
      </div>}
    <div><ActionLink href="/cloud">Мои студии</ActionLink></div>
  </Shell>;
}
