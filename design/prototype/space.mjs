import {asset, badge, button, card, chart, empty, escape, heading, icon, input, link, modelImage, money, progress, select, table} from './ui.mjs';

import {demoRequests} from './session.mjs';

export const spaceRoutes = [
 ['space','Обзор','home'],['inbox','Входящие','inbox'],['orders','Заказы','orders'],['production','Производство','production'],
 ['queue','Очередь печати','layers'],['calendar','Календарь','calendar'],['printers','Принтеры','printer'],['warehouse','Склад','warehouse'],
 ['catalog-space','Продукция','catalog'],['clients','Клиенты','users'],['finance','Финансы','finance'],['analytics','Аналитика','analytics'],
 ['employees','Сотрудники','user'],['settings','Настройки','settings'],
];
const orders = [
  {id:'1047',title:'Кронштейн v3',client:'Studio Forma',total:2600,status:'В работе',deadline:'29 января',cost:1150,actual:980,material:'PETG',qty:4},
  {id:'1046',title:'Шестерня',client:'Механика НН',total:1850,status:'Готово',deadline:'28 января',cost:720,actual:690,material:'ABS-like Resin',qty:5},
  {id:'1045',title:'Корпус',client:'Анна С.',total:4200,status:'В работе',deadline:'30 января',cost:1870,actual:2100,material:'ASA',qty:2},
  {id:'1044',title:'Настольная подставка',client:'Денис М.',total:490,status:'Новая',deadline:'31 января',cost:230,actual:0,material:'PLA',qty:1},
];
const printers = [
  ['Bambu Lab A1 mini','FDM','Печать','Кронштейн v3',76,'fdm'],
  ['Creality Raptor','FDM','Печать','Корпус',43,'fdm'],
  ['Elegoo Saturn 4 Ultra','SLA','Свободен','Следующее задание в 14:30',0,'sla'],
];
const renderStatus = value => badge(value,{'Готово':'positive','Свободен':'positive','Новая':'accent','В работе':'accent','Печать':'accent','Пополнить':'warning'}[value] || '');
const numeral = n => `<strong class="number">${n}</strong>`;
const orderLink = row => `<a class="table-link" href="#order-detail/${row.id}"><small>EN-${row.id}</small><strong>${row.title}</strong></a>`;
const orderRows = rows => table(['Заказ','Клиент','Статус','Срок','Сумма'],rows.map(row=>[orderLink(row),row.client,renderStatus(row.status),row.deadline,money(row.total)]));
const jobs = () => `<div class="jobs">${orders.slice(0,3).map((row,i)=>`<a class="job" href="#order-detail/${row.id}"><span class="job-thumb">${i===1?`<img src="${asset('illustrations/gear.svg')}" alt="">`:`<img src="${modelImage}" alt="">`}</span><span><strong>${row.title}</strong>${i!==1?progress(i===0?76:43,'Готовность заказа '+row.title):'<small>Контроль качества пройден</small>'}</span><b>${i===1?'<span class="positive-text">✓ Готово</span>':i===0?'76 %':'43 %'}</b>${icon('arrow',17)}</a>`).join('')}</div>`;
let period = 0;
const dates = ['1–31 января','1–31 декабря'];
const periodSelector = () => `<label class="period">${icon('calendar')}<select id="period" aria-label="Отчётный период">${dates.map((date,i)=>`<option value="${i}" ${i===period?'selected':''}>${date}</option>`).join('')}</select></label>`;
const sales = () => card(`<h2>Выручка</h2>${numeral(money(period ? 363220 : 428600))}<p class="trend"><b>+${period?11:18} %</b> к прошлому месяцу</p>${chart()}`, 'revenue');
const utilization = () => card(`<h2>Загрузка принтеров</h2><div class="utilization"><div class="donut" style="--progress:${period?61:72}%"><b>${period?61:72} %</b></div><ul class="legend"><li><b>10</b> активны</li><li><b>4</b> свободны</li><li><b>2</b> на обслуживании</li></ul></div>`);
const stats = () => card(`<h2>Заказы</h2><div class="stats">${[['inbox','Поступило',27],['orders','В работе',12],['ready','Готово',13]].map(([glyph,label,value],i)=>`<a href="#${i===0?'inbox':'orders'}">${icon(glyph,19)} ${label} <b>${value}</b>${i===0?'<span class="positive-text">+16 %</span>':''}</a>`).join('')}</div>`);
const printerCards = () => `<div class="cards three">${printers.map(([name,kind,status,job,value,glyph])=>card(`<span class="icon-tile">${icon(glyph,28)}</span>${renderStatus(status)}<h2>${name}</h2><p>${kind} · ${job}</p>${progress(value,'Текущая загрузка '+name)}${link('К расписанию','calendar','text-button','calendar')}`)).join('')}</div>`;
let week = 0;
const calendar = () => {
  const monday = new Date(Date.UTC(2026,0,26+week*7));
  const date = offset => new Date(Date.UTC(monday.getUTCFullYear(),monday.getUTCMonth(),monday.getUTCDate()+offset));
  const format = (day,options) => new Intl.DateTimeFormat('ru-RU',{timeZone:'UTC',...options}).format(day);
  return card(`<div class="section-head"><h2>${format(date(0),{day:'numeric',month:'long'})} — ${format(date(6),{day:'numeric',month:'long'})}</h2><div class="actions">${button('←','previous-week')}${button('→','next-week')}</div></div><div class="calendar-grid">${Array.from({length:7},(_,i)=>`<article><strong>${format(date(i),{weekday:'short',day:'numeric'})}</strong>${!week&&i<4 ? `<a href="#order-detail/${orders[i].id}">${orders[i].title}<small>${['A1 mini','Raptor','Saturn','A1 mini'][i]} · 14:30</small></a>`:'<small>Свободно</small>'}</article>`).join('')}</div>`);
};
const data = {
 warehouse:['Склад материалов','Остатки и резервы по партиям','materials',['Материал','Партия','Доступно','Статус'],[['PETG · серый','EN-PG-14','3,8 кг','В наличии'],['PLA · синий','EN-PL-11','1,6 кг','В наличии'],['ABS-like Resin','EN-RS-02','260 мл','Пополнить']]],
 'catalog-space':['Каталог продукции','Позиции и стартовые цены для витрины','catalog',['Изделие','Раздел','Цена','Статус'],[['Кронштейн','Крепления','от 650 ₽','Опубликовано'],['Брелок ENOT','Сувениры','от 250 ₽','Опубликовано'],['Настольная подставка','Аксессуары','от 490 ₽','Черновик']]],
 clients:['База клиентов','Контакты и история заказов студии','users',['Клиент','Сегмент','Заказов','Статус'],[['Studio Forma','Компания','8','Постоянный'],['Механика НН','Компания','5','Постоянный'],['Анна С.','Частный клиент','1','Новый']]],
 employees:['Сотрудники','Команда и роли рабочего пространства','user',['Имя','Роль','Последняя активность','Статус'],[['Егор Н.','Владелец','Сегодня','Активен'],['Мария К.','Менеджер','Сегодня','Активен'],['Илья Р.','Оператор','Вчера','Активен']]],
};
function directory(route) {
  const [name,description,glyph,columns,rows] = data[route];
  return heading(name,description)+card(`<div class="toolbar">${icon(glyph)}${input('Поиск','id="filter" type="search" placeholder="Название или статус"')}</div><div id="filtered">${table(columns,rows.map(row=>row.map((cell,i)=>i===3?renderStatus(cell):cell)))}</div>`);
}
const detail = id => {
  const request=demoRequests().find(entry=>entry.id===id);
  if(request) return heading(escape(request.title),'EN-'+request.id+' · Демо-заявка',link('Входящие','inbox','','back'))+card(`<h2>${renderStatus(request.status)}</h2><dl class="facts"><dt>Цвет</dt><dd>${escape(request.color)}</dd><dt>Тираж</dt><dd>${request.qty} шт.</dd><dt>Предварительная цена</dt><dd>${request.estimate||'По согласованию'}</dd></dl><p>${escape(request.description||'Ожидает проверки модели')}</p>`);
  const row = orders.find(entry=>entry.id===id);
  if(!row) return heading('Заказ не найден','Вернитесь к списку заказов',link('Все заказы','orders'));
  return heading(row.title,`EN-${row.id} · ${row.client} · срок ${row.deadline}`,link('Все заказы','orders','','back'))+`<div class="cards two">
    ${card(`<h2>Заказ ${renderStatus(row.status)}</h2><dl class="facts"><dt>Количество</dt><dd>${row.qty} шт.</dd><dt>Технология</dt><dd>${row.material==='ABS-like Resin'?'SLA · демонстрационный профиль':'FDM'}</dd><dt>Материал</dt><dd>${row.material}</dd><dt>Высота слоя</dt><dd>0,20 мм</dd><dt>Заполнение</dt><dd>35 %</dd><dt>Поддержки</dt><dd>По необходимости</dd></dl>`, 'detail-card')}
    ${card(`<h2>Смета и факт</h2><dl class="facts"><dt>Цена</dt><dd>${money(row.total)}</dd><dt>Наценка к плану</dt><dd>${Math.round((row.total/row.cost-1)*100)} %</dd><dt>Себестоимость плана</dt><dd>${money(row.cost)}</dd><dt>Фактический расход</dt><dd>${row.actual?money(row.actual):'Ожидается'}</dd></dl>${link('Калькулятор себестоимости','calculator','primary','calculator')}`)}
  </div>`;
};
export function space(route,id) {
  if(route in data) return directory(route);
  switch(route) {
    case 'space': return heading('Добро пожаловать в ENOT Space','Производство, заказы и финансы вашей студии в одном месте',periodSelector())+`<div class="cards two metrics-grid">${sales()}${utilization()}</div><div class="cards overview-grid">${stats()}${card('<h2>Производство</h2>'+jobs())}</div>${card(`<div class="section-head"><div><h2>Требует внимания</h2><p>ABS-like Resin · осталось 260 мл</p></div>${link('Открыть склад','warehouse','','arrow')}</div>`, 'attention')}`;
    case 'inbox': return heading('Входящие заявки','Новые запросы, которые ждут ответа студии',link('Открыть витрину','order','','store'))+card(table(['Заявка','Тираж','Статус','Предварительная цена'],[...demoRequests().map(row=>[orderLink({...row,title:escape(row.title)}),row.qty+' шт.',renderStatus(row.status),row.estimate||'По согласованию']),...orders.filter(row=>row.status==='Новая').map(row=>[orderLink(row),row.qty+' шт.',renderStatus(row.status),money(row.total)])]));
    case 'orders': return heading('Управление заказами','Сроки, согласования и оплата',link('Открыть калькулятор','calculator','','calculator'))+card(`<div class="toolbar">${input('Поиск заказов','id="filter" type="search" placeholder="Номер, заказ или клиент"')}</div><div id="filtered">${orderRows(orders)}</div>`);
    case 'order-detail': return detail(id);
    case 'production': return heading('Центр производства','Активные партии и состояние оборудования',link('Очередь печати','queue','primary','arrow'))+`<div class="cards two">${card('<h2>Активные партии</h2>'+jobs())}${utilization()}</div>${printerCards()}`;
    case 'queue': return heading('Очередь печати','Приоритетные партии на смену',link('К календарю','calendar','','calendar'))+card(jobs());
    case 'calendar': return heading('Календарь производства','План загрузки оборудования по дням')+calendar();
    case 'printers': return heading('Управление принтерами','Состояние парка и назначения на смену')+printerCards();
    case 'finance': return heading('Финансы','Поступления, расходы и расчётная маржа',link('Калькулятор','calculator','','calculator'))+`<div class="cards two">${sales()}${card('<h2>Расходы</h2>'+numeral('184 230 ₽')+'<p>Маржа до общих расходов студии</p>'+numeral('57 %'))}</div>`+card(table(['Операция','Сумма','Статус'],[['Оплата EN-1046','1 850 ₽',renderStatus('Готово')],['Закупка PETG','−3 900 ₽',badge('Проведено')]]));
    case 'analytics': return heading('Аналитика','Выпуск, загрузка и выручка',periodSelector())+`<div class="cards two">${sales()}${utilization()}${stats()}${card('<h2>Годные изделия</h2>'+numeral('96 %')+progress(96,'Доля годных изделий'))}</div>`;
    case 'calculator': return heading('Калькулятор себестоимости','Оцените себестоимость и цену для клиента')+`<div class="cards two">${card(`<form id="cost-form" class="fields">${select('Технология','technology',['FDM','SLA'])}${input('Расход материала, г или мл','name="amount" type="number" min="0" value="78"')}${input('Цена материала, ₽/кг или ₽/л','name="rate" type="number" min="0" value="1800"')}${input('Время печати, часы','name="time" type="number" min="0" step=".1" value="2.5"')}${input('Станочный час, ₽','name="hourly" type="number" min="0" value="140"')}${input('Постобработка, ₽','name="finishing" type="number" min="0" value="60"')}${input('Наценка, %','name="markup" type="number" min="0" value="35"')}</form>`)}${card('<h2>Себестоимость</h2><output id="cost" class="number"></output><h2>Цена клиенту</h2><output id="cost-retail" class="number"></output><p>Демонстрационная формула. Налоги и дополнительные расходы согласуются в смете.</p>')}</div>`;
    case 'settings': return heading('Настройки','Рабочее пространство и интерфейс')+card(`<h2>Студия ENOT</h2><div class="fields">${input('Название студии','id="studio-name" value="Студия ENOT"')}${select('Язык','language',['Русский'])}${button('Переключить тему','theme','','moon')}${link('Настроить витрину','storefront','','store')}</div>`);
  }
}
export function mountSpace(route, render) {
  const periodInput = document.querySelector('#period');
  if(periodInput) periodInput.onchange=event=>{period=Number(event.target.value);render('period');};
  const filter = document.querySelector('#filter');
  if(filter) filter.oninput=()=>{
    const root = document.querySelector('#filtered');
    const rows = [...root.querySelectorAll('tbody tr')];
    rows.forEach(row=>{row.hidden=!row.textContent.toLowerCase().includes(filter.value.trim().toLowerCase());});
    root.querySelector('.empty')?.remove();
    const grid = root.querySelector('table');
    grid.hidden=rows.every(row=>row.hidden);
    if(grid.hidden) root.insertAdjacentHTML('beforeend',empty('Ничего не найдено','Измените запрос','search'));
  };
  const form = document.querySelector('#cost-form');
  if(form) {
    const calculate = ()=>{
      const get = key => Math.max(0,Number(form.elements[key].value)||0);
      const cost = get('amount')*get('rate')/1000+get('time')*get('hourly')+get('finishing');
      document.querySelector('#cost').textContent=money(cost);
      document.querySelector('#cost-retail').textContent=money(cost*(1+get('markup')/100));
    };
    form.oninput=calculate;
    calculate();
  }
}
export function spaceAction(action,render) {
  if(action==='previous-week'||action==='next-week') {
    week+=action==='previous-week'?-1:1;
    render(action);
  }
}
