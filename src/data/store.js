import { useState, useCallback, useEffect, useRef } from 'react';
import { v4 as uuid } from 'uuid';
import { workspaceRequest } from '../services/workspace';

const defaultData = {
  settings: {
    businessName: 'ENOT SPACE',
    currency: '₽',
    electricityRate: 6.5,
    defaultMargin: 40,
    monthlyGoal: 100000,
    weeklyGoal: 25000,
    laborRatePerHour: 0,
    reservePercent: 10, // % от каждого заказа на "чёрный день"
  },
  orders: [],
  clients: [],
  printers: [],
  materials: [],
  products: [],
  purchases: [],
  goals: [],
  notes: [],
  transactions: [],
  printSchedule: [],
  reminders: [],
  // subtasks per order: { orderId: [ {id, title, done} ] }
  subtasks: {},
  // project notes: { orderId: [ {id, title, body, createdAt} ] }
  projectNotes: {},
  // daily tasks: { 'YYYY-MM-DD': [ {id, title, done, createdAt, blockedUntil} ] }
  dailyTasks: {},
  // user categories: { userId: [ {id, name, icon, color} ] }
  userCategories: {},
};


export function useStore(user, orgId, role) {
  const [snapshot, setSnapshot] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState(null);
  const writing = useRef(false);
  const data = snapshot?.data || defaultData;
  const revision = snapshot?.revision;

  const accept = useCallback(payload => {
    if (payload.orgId !== orgId || payload.role !== role) {
      setSnapshot(null);
      throw new Error('Полномочия изменились. Войдите снова.');
    }
    setSnapshot(previous => {
      if (previous && previous.revision >= payload.revision) return previous;
      return { revision: payload.revision, data: { ...defaultData, ...payload.data,
        settings: { ...defaultData.settings, ...payload.data.settings } } };
    });
  }, [orgId, role]);

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    const refresh = async () => {
      try {
        const next = await workspaceRequest('/workspace', { uid: user.uid, signal: controller.signal });
        if (!controller.signal.aborted) accept(next);
      } catch (error) {
        if (!controller.signal.aborted) {
          setSnapshot(null);
          setSyncError(error.message);
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 10000);
      }
    };
    refresh();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [accept, user.uid]);

  const submit = useCallback(async (path, changes, expectedRevision = revision, operationId = uuid()) => {
    if (writing.current || revision === undefined) return false;
    writing.current = true;
    setSyncing(true);
    setSyncError(null);
    const options = { uid: user.uid, body: { ...changes, orgId, role, revision: expectedRevision, operationId } };
    try {
      let next;
      try {
        next = await workspaceRequest(path, options);
      } catch (error) {
        if (error.status && error.status < 500) throw error;
        next = await workspaceRequest(path, options);
      }
      accept(next);
      return true;
    } catch (error) {
      if ([401, 403].includes(error.status)) setSnapshot(null);
      setSyncError(error.message);
      if (error.status === 409) {
        await workspaceRequest('/workspace', { uid: user.uid }).then(accept).catch(() => {});
      }
      return false;
    } finally {
      writing.current = false;
      setSyncing(false);
    }
  }, [orgId, role, revision, user.uid, accept]);

  const update = useCallback((updater) => {
    if (!snapshot) return Promise.resolve(false);
    const next = typeof updater === 'function' ? updater(data) : { ...data, ...updater };
    const patch = Object.fromEntries(Object.entries(next).filter(([key, value]) =>
      value !== data[key] && JSON.stringify(value) !== JSON.stringify(data[key])));
    if (!Object.keys(patch).length) return Promise.resolve(true);
    return submit('/workspace', { patch });
  }, [data, snapshot, submit]);

  const addItem = useCallback((key, item) => {
    if (key === 'orders') return submit('/orders', { order: item });
    return update(prev => (prev[key] || []).some(row => row?.id === item.id) ? prev :
      { ...prev, [key]: [...(prev[key] || []), item] });
  }, [submit, update]);

  const updateItem = useCallback((key, id, changes) => {
    if (key === 'orders' && changes.status) {
      return submit('/orders', { transition: true, orderId: id, status: changes.status });
    }
    return update(prev => ({ ...prev, [key]: prev[key].map(row => row?.id === id ? { ...row, ...changes } : row) }));
  }, [submit, update]);

  const deleteItem = useCallback((key, id) =>
    update(prev => ({ ...prev, [key]: prev[key].filter(row => row?.id !== id) })), [update]);

  const saveOrder = useCallback((order, allowPartial, expectedRevision) =>
    submit('/orders', { order, allowPartial }, expectedRevision), [submit]);
  const archiveOrder = useCallback(orderId =>
    submit('/orders', { archive: true, orderId }), [submit]);

  // ── Finance stats ──────────────────────────────────────────────────────
  const getFinanceStats = useCallback(() => {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStart  = new Date(todayStart); weekStart.setDate(weekStart.getDate() - ((weekStart.getDay()+6)%7));
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const txs = data.transactions || [];
    const sum = (arr, type, from) =>
      arr.filter(t => t.type===type && new Date(t.date)>=from).reduce((s,t)=>s+t.amount,0);

    const todayIncome  = sum(txs,'income', todayStart);
    const weekIncome   = sum(txs,'income', weekStart);
    const monthIncome  = sum(txs,'income', monthStart);
    const monthExpense = sum(txs,'expense',monthStart);
    const monthProfit  = monthIncome - monthExpense;
    const margin       = monthIncome > 0 ? Math.round((monthProfit/monthIncome)*100) : 0;

    // Reserve (чёрный день) — sum of all reserve transactions
    const totalReserve = txs.filter(t=>t.category==='reserve').reduce((s,t)=>s+t.amount,0);

    const orders = (data.orders || []).filter(o => !o.archived);
    const activeOrders  = orders.filter(o=>['new','in_progress'].includes(o.status)).length;
    const urgentOrders  = orders.filter(o=>{
      if (!['new','in_progress'].includes(o.status)) return false;
      return (new Date(o.deadline)-now) < 86400000*2;
    }).length;

    return { todayIncome, weekIncome, monthIncome, monthExpense, monthProfit, margin, activeOrders, urgentOrders, totalReserve };
  }, [data.transactions, data.orders]);

  // ── Smart alerts ───────────────────────────────────────────────────────
  const getAlerts = useCallback(() => {
    const alerts = [];
    const now = new Date();
    (data.materials||[]).forEach(m => {
      if (m.quantity <= m.minQuantity)
        alerts.push({ type:'warning', icon:'📦', text:`Мало: ${m.name} — ${m.quantity}${m.unit}`, action:'warehouse' });
    });
    (data.printers||[]).forEach(p => {
      if (p.hoursSinceMaintenance >= p.maintenanceIntervalHours)
        alerts.push({ type:'danger', icon:'🖨', text:`${p.name}: нужно ТО`, action:'printers' });
    });
    (data.orders||[]).filter(o=>!o.archived && ['new','in_progress'].includes(o.status)).forEach(o => {
      const dl = new Date(o.deadline);
      if (dl < now) alerts.push({ type:'danger', icon:'⏰', text:`Просрочен: ${o.title}`, action:'orders' });
      else if ((dl-now)<86400000) alerts.push({ type:'warning', icon:'⚡', text:`Сдача сегодня: ${o.title}`, action:'orders' });
    });
    const unpaid = (data.orders||[]).filter(o=>!o.archived && o.status==='done' && o.paid === false);
    if (unpaid.length>0)
      alerts.push({ type:'info', icon:'💰', text:`${unpaid.length} заказов ждут оплаты`, action:'orders' });
    // Reminders
    const now2 = new Date();
    (data.reminders||[]).filter(r=>!r.done).forEach(r => {
      const diff = new Date(r.dueDate) - now2;
      if (diff < 0)
        alerts.push({ type:'danger', icon:'🔔', text:`Просрочено: ${r.title}`, action:'dashboard' });
      else if (diff < 86400000*1)
        alerts.push({ type:'warning', icon:'🔔', text:`Сегодня: ${r.title}`, action:'dashboard' });
      else if (diff < 86400000*3)
        alerts.push({ type:'info', icon:'🔔', text:`Через ${Math.floor(diff/86400000)}д: ${r.title}`, action:'dashboard' });
    });
    return alerts;
  }, [data.materials, data.printers, data.orders, data.reminders]);

  return {
    data,
    update,
    addItem,
    updateItem,
    deleteItem,
    saveOrder,
    archiveOrder,
    recordStock: (fields, expectedRevision) => submit('/stock', fields, expectedRevision, fields.movementId),
    ready: Boolean(snapshot),
    revision,
    getFinanceStats,
    getAlerts,
    syncing,
    syncError,
  };
}
