'use client';

import {
  createUserWithEmailAndPassword, EmailAuthProvider, linkWithCredential, sendEmailVerification,
  sendPasswordResetEmail, signInWithEmailAndPassword, signOut, type User,
} from '@firebase/auth';
import { useState, type FormEvent } from 'react';
import { authClient, authError, type Audience } from '../lib/auth';
import { ErrorNotice, Input, Submit } from './ui';

export function Account({ audience, user, onVerified }: { audience: Audience; user: User | null; onVerified?: () => void }) {
  const [mode, setMode] = useState<'login' | 'signup' | 'reset'>('login');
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
        await sendPasswordResetEmail(auth, email);
        setMessage('Если адрес зарегистрирован, на него придёт письмо для сброса пароля.');
      } else {
        await signInWithEmailAndPassword(auth, email, password);
      }
    });
  }

  return <section className="card">
    <h2>{guest ? 'Сохранить доступ на другом устройстве' : user ? 'Учётная запись' : 'Вход по почте'}</h2>
    {user && !guest ? <div className="fields">
      <p>{user.email}</p>
      {audience === "studio" && <p className="platform-long">UID {user.uid}</p>}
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
      {(mode !== 'reset' || guest) && <Input title="Пароль" autoComplete={guest || mode === 'signup' ? 'new-password' : 'current-password'} type="password" name="password" minLength={6} required />}
      <Submit busy={busy}>{guest ? 'Привязать почту' : mode === 'signup' ? 'Создать аккаунт' : mode === 'reset' ? 'Отправить письмо' : 'Войти'}</Submit>
      {!guest && <div className="actions">
        {mode !== 'login' && <button type="button" className="button text-button" onClick={() => setMode('login')}>Вход</button>}
        {mode !== 'signup' && <button type="button" className="button text-button" onClick={() => setMode('signup')}>Регистрация</button>}
        {mode !== 'reset' && <button type="button" className="button text-button" onClick={() => setMode('reset')}>Забыли пароль?</button>}
      </div>}
    </form>}
    {message && <p role="status" className="notice">{message}</p>}
    <ErrorNotice error={error} />
  </section>;
}
