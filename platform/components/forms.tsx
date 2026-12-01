'use client';

import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ErrorNotice, Submit } from './ui';

export const text = (data: FormData, name: string) => String(data.get(name) ?? '').trim();
export const optional = (data: FormData, name: string) => text(data, name) || null;
export const number = (data: FormData, name: string) => Number(data.get(name));
export const checked = (data: FormData, name: string) => data.has(name);
export const iso = (data: FormData, name: string) => {
  const value = text(data, name);
  return value ? new Date(value).toISOString() : null;
};

export function localDateTime(value: Date | string) {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function CommandForm({ children, execute, label, disabled, onSuccess }: {
  children: ReactNode;
  execute: (data: FormData) => Promise<unknown>;
  label: string;
  disabled?: boolean;
  onSuccess?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [saved, setSaved] = useState(false);
  const locked = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current) return;
    const form = event.currentTarget;
    locked.current = true;
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      await execute(new FormData(form));
      setSaved(true);
      onSuccess?.();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
      locked.current = false;
    }
  }

  return <form className="fields platform-form" onSubmit={submit}>
    {children}
    <Submit busy={busy} disabled={disabled}>{label}</Submit>
    <ErrorNotice error={error} />
    {saved && <p role="status" className="notice">Сохранено.</p>}
  </form>;
}
