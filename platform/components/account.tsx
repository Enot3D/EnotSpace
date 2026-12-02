'use client';

import {
  createUserWithEmailAndPassword, EmailAuthProvider, linkWithCredential, sendEmailVerification,
  sendPasswordResetEmail, signInWithEmailAndPassword, signOut, type User,
} from '@firebase/auth';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { authClient, authError, type Audience } from '../lib/auth';
import { ErrorNotice, Input, Submit } from './ui';

type Mode = 'login' | 'signup' | 'reset';

export function Account({ audience, user, onVerified, initialMode = 'login' }: { audience: Audience; user: User | null; onVerified?: () => void; initialMode?: Mode }) {
  const [mode, setMode] = useState<Mode>(initialMode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [message, setMessage] = useState('');
  const [verificationSent, setVerificationSent] = useState(false);
  const locked = useRef(false);

  useEffect(() => {
    function sync() {
      setVerificationSent(!!user && sessionStorage.getItem('enot-verification-' + user.uid) === 'sent');
    }
    sync();
    window.addEventListener('enot-verification', sync);
    return () => window.removeEventListener('enot-verification', sync);
  }, [user?.uid]);

  async function sendVerification(account: User) {
    authClient(audience).languageCode = 'ru';
    await sendEmailVerification(account);
    sessionStorage.setItem('enot-verification-' + account.uid, 'sent');
    window.dispatchEvent(new Event('enot-verification'));
    setVerificationSent(true);
  }

  function switchMode(next: Mode) {
    setError(undefined);
    setMessage('');
    setMode(next);
    const url = new URL(window.location.href);
    url.searchParams.set('mode', next);
    window.history.replaceState(null, '', url);
  }
  const guest = user?.isAnonymous ?? false;

  async function act(action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(undefined);
    setMessage('');
    try { await action(); } catch (failure) { setError(new Error(authError(failure))); } finally { setBusy(false); locked.current = false; }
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
          await sendVerification(account.user);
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

  return <section className="card account-card">
    <h2>{guest ? 'Сохранить доступ на другом устройстве' : user ? 'Учётная запись' : mode === 'signup' ? 'Регистрация' : mode === 'reset' ? 'Восстановление пароля' : 'Вход по почте'}</h2>
    {user && !guest ? <div className="fields">
      <p className="platform-long">{user.email}</p>
      {audience === 'studio' && !user.emailVerified && <>
        <div className="notice platform-long" role="status">
          <strong>Подтвердите почту</strong>
          <p>{verificationSent ? `Мы отправили письмо на ${user.email}.` : 'Запросите письмо, если ещё не получили его.'}
            {' '}Откройте ссылку из письма, вернитесь сюда и нажмите «Проверить подтверждение».</p>
        </div>
        <div className="actions">
          <button type="button" className="button" disabled={busy} onClick={() => void act(async () => {
            await sendVerification(user);
            setMessage('Письмо для подтверждения отправлено.');
          })}>{verificationSent ? 'Отправить ещё раз' : 'Отправить письмо'}</button>
          <button type="button" className="button primary" disabled={busy} onClick={() => void act(async () => {
            await user.reload();
            await user.getIdToken(true);
            if (!user.emailVerified) throw new Error('Почта ещё не подтверждена.');
            onVerified?.();
          })}>Проверить подтверждение</button>
        </div>
      </>}
      <button type="button" className="button" disabled={busy} onClick={() => void act(() => signOut(authClient(audience)))}>{audience === 'studio' && !user.emailVerified ? 'Выйти и изменить почту' : 'Выйти'}</button>
    </div> : <form className="fields platform-form" onSubmit={submit}>
      {guest && <p>Привяжите почту к текущему сеансу, чтобы сохранить доступ к заявкам.</p>}
      <Input title="Почта" autoComplete="email" type="email" name="email" required maxLength={254} />
      {(mode !== 'reset' || guest) && <Input title="Пароль" autoComplete={guest || mode === 'signup' ? 'new-password' : 'current-password'} type="password" name="password" aria-describedby={guest || mode === 'signup' ? 'password-policy' : undefined} onInvalid={event => { if (event.currentTarget.validity.tooShort) event.currentTarget.setCustomValidity('Введите не менее 6 символов.'); }} onInput={event => event.currentTarget.setCustomValidity('')} minLength={guest || mode === 'signup' ? 6 : undefined} required />}
      {(guest || mode === 'signup') && <small id="password-policy">Не менее 6 символов.</small>}
      <Submit busy={busy}>{guest ? 'Привязать почту' : mode === 'signup' ? 'Создать аккаунт' : mode === 'reset' ? 'Отправить письмо' : 'Войти'}</Submit>
      {!guest && <div className="actions">
        {mode !== 'login' && <button type="button" className="button text-button" disabled={busy} onClick={() => switchMode('login')}>Вход</button>}
        {mode !== 'signup' && <button type="button" className="button text-button" disabled={busy} onClick={() => switchMode('signup')}>Регистрация</button>}
        {mode !== 'reset' && <button type="button" className="button text-button" disabled={busy} onClick={() => switchMode('reset')}>Забыли пароль?</button>}
      </div>}
    </form>}
    {message && <p role="status" className="notice">{message}</p>}
    <ErrorNotice error={error} />
  </section>;
}
