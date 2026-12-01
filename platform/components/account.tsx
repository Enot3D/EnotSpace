'use client';

import {
  createUserWithEmailAndPassword, EmailAuthProvider, linkWithCredential, sendEmailVerification,
  sendPasswordResetEmail, signInWithEmailAndPassword, signOut, type User,
} from '@firebase/auth';
import { useState, type FormEvent } from 'react';
import { authClient, authError, type Audience } from '../lib/auth';
import { ErrorNotice, Input, Submit } from './ui';

type Mode = 'login' | 'signup' | 'reset';

export function Account({ audience, user, onVerified, initialMode = 'login' }: { audience: Audience; user: User | null; onVerified?: () => void; initialMode?: Mode }) {
  const [mode, setMode] = useState<Mode>(initialMode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [message, setMessage] = useState('');
  const guest = user?.isAnonymous ?? false;

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    setMessage('');
    try { await action(); } catch (failure) { setError(new Error(authError(failure))); } finally { setBusy(false); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const email = String(data.get('email')).trim();
    const password = String(data.get('password'));
    void act(async () => {
      const auth = authClient(audience);
      if (guest && user) {
        await linkWithCredential(user, EmailAuthProvider.credential(email, password));
        await user.getIdToken(true);
        onVerified?.();
        setMessage('Вход привязан. Заявки доступны на других устройствах через эту почту.');
      } else if (mode === 'signup') {
        const account = await createUserWithEmailAndPassword(auth, email, password);
        if (audience === 'studio') {
          await sendEmailVerification(account.user);
          setMessage('Проверьте письмо для подтверждения почты.');
        }
      } else if (mode === 'reset') {
        try {
          await sendPasswordResetEmail(auth, email);
        } catch (failure) {
          if ((failure as { code?: string }).code !== 'auth/user-not-found') throw failure;
        }
        setMessage('Если адрес зарегистрирован, на него придёт письмо для сброса пароля.');
      } else {
        await signInWithEmailAndPassword(auth, email, password);
      }
    });
  }

  return <section className="card">
    <h2>{guest ? 'Сохранить доступ на другом устройстве' : user ? 'Учётная запись' : mode === 'signup' ? 'Регистрация' : mode === 'reset' ? 'Восстановление пароля' : 'Вход по почте'}</h2>
    {user && !guest ? <div className="fields">
      <p>{user.email}</p>
      {audience === 'studio' && <details className="platform-details">
        <summary>Идентификатор для приглашения</summary>
        <p className="platform-long">{user.uid}</p>
        <button type="button" className="button" disabled={busy} onClick={() => void act(async () => {
          await navigator.clipboard.writeText(user.uid);
          setMessage('Идентификатор скопирован.');
        })}>Скопировать идентификатор</button>
      </details>}
      {audience === 'studio' && !user.emailVerified && <>
        <p>Подтверждение почты требуется для создания студии.</p>
        <div className="actions">
          <button type="button" className="button" disabled={busy} onClick={() => void act(async () => {
            await sendEmailVerification(user);
            setMessage('Письмо для подтверждения отправлено.');
          })}>Отправить письмо</button>
          <button type="button" className="button" disabled={busy} onClick={() => void act(async () => {
            await user.reload();
            await user.getIdToken(true);
            if (!user.emailVerified) throw new Error('Почта ещё не подтверждена.');
            onVerified?.();
          })}>Я подтвердил почту</button>
        </div>
      </>}
      <button type="button" className="button" disabled={busy} onClick={() => void act(() => signOut(authClient(audience)))}>Выйти</button>
    </div> : <form className="fields platform-form" onSubmit={submit}>
      {guest && <p>Привяжите почту к текущему сеансу, чтобы сохранить доступ к заявкам.</p>}
      <Input title="Почта" autoComplete="email" type="email" name="email" required maxLength={254} />
      {(mode !== 'reset' || guest) && <Input title="Пароль" autoComplete={guest || mode === 'signup' ? 'new-password' : 'current-password'} type="password" name="password" minLength={guest || mode === 'signup' ? 6 : undefined} required />}
      <Submit busy={busy}>{guest ? 'Привязать почту' : mode === 'signup' ? 'Создать аккаунт' : mode === 'reset' ? 'Отправить письмо' : 'Войти'}</Submit>
      {!guest && <div className="actions">
        {mode !== 'login' && <button type="button" className="button text-button" disabled={busy} onClick={() => { setError(undefined); setMessage(''); setMode('login'); }}>Вход</button>}
        {mode !== 'signup' && <button type="button" className="button text-button" disabled={busy} onClick={() => { setError(undefined); setMessage(''); setMode('signup'); }}>Регистрация</button>}
        {mode !== 'reset' && <button type="button" className="button text-button" disabled={busy} onClick={() => { setError(undefined); setMessage(''); setMode('reset'); }}>Забыли пароль?</button>}
      </div>}
    </form>}
    {message && <p role="status" className="notice">{message}</p>}
    <ErrorNotice error={error} />
  </section>;
}
