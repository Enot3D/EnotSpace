import type { Contract, Unit } from './api';

export type Position = Contract['RequestPosition'];
export type CartLine = Omit<Position, 'asset_ids' | 'quantity'> & {
  id: string;
  quantity: string;
  files: { id: string; file: File; assetId?: string }[];
  unit: Unit;
  previewInvalid?: boolean;
  product?: Contract['CatalogView'];
};

export interface Cart {
  id: string;
  lines: CartLine[];
  name: string;
  contact: string;
  uid?: string;
  requestId?: string;
  editing?: boolean;
}

export function line(kind: CartLine['kind'] = 'model'): CartLine {
  return { id: crypto.randomUUID(), kind, quantity: '1', priority: 'strength', unit: 'auto', files: [], load: 2, detail: 2 };
}

export function emptyCart(): Cart {
  return { id: crypto.randomUUID(), lines: [line()], name: '', contact: '' };
}

function transaction<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('enot-order', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('carts');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const tx = database.transaction('carts', mode);
      const request = operation(tx.objectStore('carts'));
      tx.oncomplete = () => { database.close(); resolve(request.result); };
      tx.onabort = () => { database.close(); reject(tx.error); };
    };
  });
}

export function loadCart(slug: string): Promise<Cart | undefined> {
  return transaction('readonly', store => store.get(slug));
}

export function saveCart(slug: string, cart: Cart) {
  return transaction('readwrite', store => store.put(cart, slug));
}

export async function clearCart(slug: string, requestId?: string) {
  if (requestId && (await loadCart(slug))?.requestId !== requestId) return;
  await transaction('readwrite', store => store.delete(slug));
}
