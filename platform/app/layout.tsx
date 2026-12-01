import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './platform.css';

export const metadata: Metadata = {
  title: 'ENOT Space 2.0',
  description: 'Витрина и кабинет студии 3D-печати',
  icons: '/enot/logos/app-icon.svg',
};

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="ru"><head><link rel="stylesheet" href="/enot/prototype/style.css" /></head><body>{children}</body></html>;
}
