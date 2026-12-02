'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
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

export function CommandForm({ children, execute, label, disabled, onSuccess, draftKey }: {
  children: ReactNode;
  execute: (data: FormData) => Promise<unknown>;
  label: string;
  disabled?: boolean;
  onSuccess?: () => void;
  draftKey?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [saved, setSaved] = useState(false);
  const locked = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const slot = draftKey ? 'enot-form:' + draftKey : undefined;

  useEffect(() => {
    if (!slot || !formRef.current) return;
    try {
      const values = JSON.parse(sessionStorage.getItem(slot) ?? 'null') as Record<string, string[]> | null;
      if (!values) return;
      for (const field of Array.from(formRef.current.elements)) {
        if (field instanceof HTMLInputElement && ['checkbox', 'radio'].includes(field.type)) {
          field.checked = values[field.name]?.includes(field.value) ?? false;
        } else if (field instanceof HTMLInputElement && !['file', 'password'].includes(field.type) ||
          field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) {
          if (field.name && values[field.name]?.length) field.value = values[field.name][0];
        }
      }
    } catch { /* The form remains available when session storage is disabled. */ }
  }, [slot]);

  function save(form: HTMLFormElement) {
    if (!slot) return;
    const values: Record<string, string[]> = Object.create(null);
    const data = new FormData(form);
    for (const [name, value] of data) {
      if (typeof value !== 'string' || form.querySelector(`input[type="password"][name="${CSS.escape(name)}"]`)) continue;
      (values[name] ??= []).push(value);
    }
    try { sessionStorage.setItem(slot, JSON.stringify(values)); } catch { /* Keep current input. */ }
  }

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
      try { if (slot) sessionStorage.removeItem(slot); } catch { /* The saved command succeeded. */ }
      setSaved(true);
      onSuccess?.();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
      locked.current = false;
    }
  }

  return <form ref={formRef} className="fields platform-form" onSubmit={submit} onChange={event => save(event.currentTarget)}>
    {children}
    <Submit busy={busy} disabled={disabled}>{label}</Submit>
    <ErrorNotice error={error} />
    {saved && <p role="status" className="notice">Сохранено.</p>}
  </form>;
}
