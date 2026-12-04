export const inventorySections = [
  ['', 'Обзор'], ['spools', 'Катушки'], ['resins', 'Фотополимеры'], ['catalog', 'Справочник'],
  ['receipts', 'Поступления'], ['movements', 'Движения'], ['purchases', 'Закупки'],
  ['suppliers', 'Поставщики'], ['count', 'Инвентаризация'],
] as const;

export const inventoryIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
