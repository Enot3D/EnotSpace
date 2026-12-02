'use client';

import { getApps, initializeApp } from '@firebase/app';
import { connectAuthEmulator, getAuth, onAuthStateChanged, signInAnonymously, type Auth, type User } from '@firebase/auth';
import { useEffect, useState } from 'react';

export type Audience = 'customer' | 'studio';

const config = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

const clients = new Map<Audience, Auth>();

export function authClient(audience: Audience) {
  const existing = clients.get(audience);
  if (existing) return existing;
  if (!config.apiKey || !config.projectId) throw new Error('Firebase Auth для этого окружения не настроен.');
  const name = `enot-${audience}`;
  const previous = getApps().find(app => app.name === name);
  const auth = getAuth(previous ?? initializeApp(config, name));
  const emulator = process.env.NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_URL;
  if (emulator && !previous) connectAuthEmulator(auth, emulator, { disableWarnings: true });
  clients.set(audience, auth);
  return auth;
}

export function useSession(audience: Audience) {
  const [state, setState] = useState<{ user: User | null; loading: boolean; error?: string }>({ user: null, loading: true });
  useEffect(() => {
    try {
      return onAuthStateChanged(authClient(audience), user => setState({ user, loading: false }));
    } catch (error) {
      setState({ user: null, loading: false, error: (error as Error).message });
    }
  }, [audience]);
  return state;
}

export async function customerSession() {
  const auth = authClient('customer');
  await auth.authStateReady();
  return auth.currentUser ?? (await signInAnonymously(auth)).user;
}

const firebaseErrors: Record<string, string> = {
  'auth/invalid-credential': 'Проверьте почту и пароль.',
  'auth/user-not-found': 'Проверьте почту и пароль.',
  'auth/wrong-password': 'Проверьте почту и пароль.',
  'auth/user-disabled': 'Доступ к аккаунту приостановлен.',
  'auth/invalid-email': 'Проверьте адрес электронной почты.',
  'auth/email-already-in-use': 'Эта почта уже используется. Войдите или восстановите пароль.',
  'auth/weak-password': 'Пароль должен содержать не менее шести символов.',
  'auth/network-request-failed': 'Сервис входа временно недоступен.',
  'auth/too-many-requests': 'Слишком много попыток. Повторите позже.',
  'auth/operation-not-allowed': 'Способ входа не включён для этого окружения.',
};

export function authError(error: unknown) {
  const code = (error as { code?: string })?.code;
  if (code?.startsWith('auth/')) return firebaseErrors[code] ?? 'Не удалось выполнить вход. Проверьте настройки и данные.';
  return error instanceof Error ? error.message : 'Не удалось выполнить вход.';
}
