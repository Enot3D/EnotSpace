import type { User } from '@firebase/auth';
import type { Contract } from './api';

export interface Workspace {
  slug: string;
  base: string;
  role: Contract['StudioView']['role'];
  user: User;
  finance: boolean;
  manage: boolean;
}

export const orderSteps: Record<string, [string, string][]> = {
  confirmed: [['planned', 'Запланировать']],
  planned: [['production', 'Начать производство']],
  production: [['quality', 'Передать на контроль']],
  quality: [['ready', 'Готов к выдаче'], ['production', 'Вернуть в производство']],
  ready: [['completed', 'Подтвердить выдачу']],
};

export const jobSteps: Record<string, [string, string][]> = {
  queued: [['running', 'Начать учёт печати'], ['cancelled', 'Отменить']],
  running: [['quality', 'Передать на контроль'], ['failed', 'Зафиксировать сбой'], ['cancelled', 'Отменить']],
  quality: [['done', 'Завершить контроль'], ['failed', 'Зафиксировать брак'], ['cancelled', 'Отменить']],
};

export const technologyLabels: [string, string][] = [['fdm', 'FDM'], ['sla', 'SLA'], ['other', 'Другое']];
