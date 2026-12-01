import {glyphs} from '../icons/glyphs.mjs';
import {asset, badge, brand, button, card, chart, empty, escape, heading, icon, iconButton, input, link, money, progress, select, table} from './ui.mjs';
import {catalog, chooseProduct, mountOrder, order, orderAction, orderInfo} from './order.mjs';
import {mountSpace, space, spaceAction, spaceRoutes} from './space.mjs';
import {choosePlan, cloud, cloudRoutes, mountCloud} from './cloud.mjs';

const root=document.getElementById('app');
const modal=document.getElementById('dialog');
const notices=document.getElementById('toast');
const publicRoutes=[['order','Заказать печать','upload'],['catalog','Каталог','catalog'],['how','Как это работает','help'],['contact','Контакты','mail']];
const routeLinks=(routes,active)=>routes.map(([id,name,glyph])=>`<a href="#${id}" ${active===id?'aria-current="page"':''}>${icon(glyph,19)}<span>${name}</span>${id==='orders'?'<b>12</b>':''}</a>`).join('');
const globalLinks=(group)=>`<nav class="ecosystem" aria-label="Продукты ENOT">${[['order','Order'],['space','Space'],['cloud','Cloud'],['system','Дизайн-система']].map(([id,name])=>`<a href="#${id}" ${id===group?'aria-current="true"':''}>${name}</a>`).join('')}</nav>`;
let hash, route, group, toastTimer;
function toast(text) {
  notices.textContent=text;
  notices.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>notices.classList.remove('visible'),4200);
}
function dialog(title,content,submit,callback) {
  const returnFocus=document.activeElement;
  modal.innerHTML=`<div class="section-head"><h2 id="dialog-title">${title}</h2>${iconButton('Закрыть','close-dialog','close')}</div><form class="fields">${content}${submit?`<button class="button primary">${submit}</button>`:''}</form>`;
  modal.querySelector('form').onsubmit=event=>{
    event.preventDefault();
    modal.close();
    callback?.();
  };
  modal.addEventListener('close',()=>{modal.replaceChildren();returnFocus?.focus();},{once:true});
  modal.showModal();
}
function gallery() {
  return heading('ENOT Icons',Object.keys(glyphs).length+' оригинальных SVG · сетка 24 × 24',link('К компонентам','system','','back'))+card(`<div class="icon-gallery">${Object.keys(glyphs).map(name=>`<a href="${asset('icons/'+name+'.svg')}" download="${name}.svg" title="Скачать ${name}.svg">${icon(name,26)}<small>${name}</small></a>`).join('')}</div>`);
}
function designSystem() {
  return heading('Дизайн-система ENOT','Фирменный стиль, токены и компоненты',link('ENOT Icons','icons','primary','catalog'))+
    `<div class="cards two">
    ${card(`<h2>Тема и логотипы</h2><div class="brand-list">${brand('Order','order')}${brand('Space','space')}${brand('Cloud','cloud')}</div><div class="token-samples">${['bg','panel','ink','accent','selection','positive'].map(token=>`<span style="--chip:var(--${token})">${token}</span>`).join('')}</div>${button('Сменить тему','theme','','moon')}`)}
    ${card(`<h2>Управление</h2><div class="actions">${button('Подтвердить','show-dialog','primary','check')}${button('Уведомление','show-toast')}${'<button class="button" disabled>Недоступно</button>'}</div><div class="fields">${input('Название','placeholder="Введите название"')}${select('Сортировка','sort-components',['По сроку','По названию'])}<label class="field">Цвет<input type="color" value="#164ff4"></label><label class="field">Детализация<input type="range" min="0" max="2"></label><label class="field">Файл<input type="file"></label></div>`)}
    ${card(`<h2>Таблица и статусы</h2>${table(['Заказ','Статус','Готовность'],[['EN-1047',badge('В работе','accent'),progress(76,'Выполнение заказа')],['EN-1046',badge('Готово','positive'),progress(100,'Выполнение заказа')]])}`)}
    ${card(`<h2>График</h2><strong class="number">${money(428600)}</strong>${chart()}`)}
    ${card(`<h2>Состояния</h2><div class="notice" role="status"><span class="spinner"></span> Загружаем заказы…</div><div class="notice error">${icon('warning')} Не удалось обновить список. ${button('Повторить','retry','text-button')}</div>${empty('Пока пусто','Здесь появятся входящие заявки')}`)}
    ${card(`<h2>Предметные компоненты</h2><div class="fields">${link('Предпросмотр и загрузка модели','order','','cube')}${link('Карточки оборудования','printers','','printer')}${link('Карточки продукции','catalog','','catalog')}${link('Календарь производства','calendar','','calendar')}</div>`)}
    </div>`;
}
function render(focusTarget) {
  const current=location.hash.slice(1)||'order';
  const navigated=current!==hash;
  hash=current;
  const [requested,id]=current.split('/');
  route=requested;
  const owner=spaceRoutes.some(([key])=>key===route)||['order-detail','calculator'].includes(route);
  const admin=cloudRoutes.some(([key])=>key===route);
  const galleryPage=['system','icons'].includes(route);
  group=owner?'space':admin?'cloud':galleryPage?'system':'order';
  const name={space:'Space',cloud:'Cloud',order:'Order',system:'Space'}[group];
  const ownerActive=route==='calculator'||route==='order-detail'?'orders':route;
  let content;
  if(owner) content=space(route,id);
  else if(admin) content=cloud(route);
  else if(route==='system') content=designSystem();
  else if(route==='icons') content=gallery();
  else if(route==='catalog') content=catalog();
  else if(route==='how') content=orderInfo();
  else if(route==='contact') content=heading('Контакты студии','Как связаться с ENOT')+card('<h2>Студия ENOT</h2><p>Оставьте заявку, чтобы согласовать заказ, получение и доставку.</p>'+link('Оставить заявку','order','primary','arrow'));
  else {route='order';content=order();}
  const side=owner?`<aside class="sidebar"><nav aria-label="Разделы студии">${routeLinks(spaceRoutes,ownerActive)}</nav><img src="${asset('illustrations/waves.svg')}" alt=""></aside>`:'';
  root.innerHTML=`<div class="app-wrap ${owner?'owner':''}">${globalLinks(group)}<div class="shell"><header class="header">${brand(name,group==='system'?'system':group)}
    ${owner?`<span class="studio-label">Студия ENOT</span>`:`<nav class="top-nav" aria-label="Разделы">${routeLinks(admin?cloudRoutes:galleryPage?[['system','Компоненты','layers'],['icons','Иконки','catalog']]:publicRoutes,route)}</nav>`}
    <span class="demo-label">Демо</span>
    <div class="header-actions">${group==='order'?iconButton('Моя заявка','cart','cart'):''}${owner?iconButton('Уведомления','notifications','bell'):''}${iconButton('Разделы','navigation','menu')}</div></header>
    <div class="layout">${side}<main id="main" tabindex="-1" class="${route==='order'?'customer-main':''}">${content}</main></div>
    ${owner?`<nav class="bottom-nav" aria-label="Быстрый доступ">${routeLinks(spaceRoutes.filter(([key])=>['space','orders','production','queue'].includes(key)),ownerActive)}${iconButton('Все разделы','navigation','menu')}</nav>`:''}</div></div>`;
  document.title=(document.querySelector('h1')?.textContent||'ENOT')+' · ENOT '+name;
  if(owner) mountSpace(route,render);
  if(admin) mountCloud(route,toast);
  if(route==='order') mountOrder(render);
  if(focusTarget) (document.getElementById(focusTarget)||[...root.querySelectorAll('[data-action]')].find(button=>button.dataset.action===focusTarget))?.focus({preventScroll:true});
  if(navigated) window.scrollTo(0,0);
}
window.addEventListener('hashchange',()=>{
  if(location.hash==='#main') return;
  if(modal.open) modal.close();
  render();document.querySelector('main').focus({preventScroll:true});
});
document.addEventListener('click',event=>{
  if(event.target.closest('.skip')) {event.preventDefault();document.querySelector('main').focus();return;}
  const action=event.target.closest('[data-action]')?.dataset.action;
  if(!action) return;
  if(action==='close-dialog') {modal.close();return;}
  if(action==='theme') {document.documentElement.dataset.theme=document.documentElement.dataset.theme==='dark'?'light':'dark';return;}
  if(action==='navigation') {dialog('Разделы',`<nav class="dialog-nav">${routeLinks(group==='space'?spaceRoutes:group==='cloud'?cloudRoutes:group==='system'?[['system','Компоненты','layers'],['icons','Иконки','catalog']]:publicRoutes,route)}</nav>`);return;}
  if(action==='cart') {if(route==='order') orderAction('checkout',dialog,toast);else location.hash='order';return;}
  if(action==='notifications') {dialog('Уведомления',empty('Требует внимания','Запас ABS-like Resin ниже 300 мл','warning')+link('Открыть склад','warehouse'));return;}
  if(action==='show-dialog') {dialog('Подтвердить действие','<p>Пример диалога с клавиатурным фокусом.</p>','Подтвердить',()=>toast('Действие подтверждено.'));return;}
  if(action==='show-toast'||action==='retry') {toast(action==='retry'?'Демонстрационное обновление завершено.':'Изменения сохранены в демо.');return;}
  if(action.startsWith('plan-')) {choosePlan(Number(action.slice(5)));return;}
  if(action.startsWith('product-')) {chooseProduct(Number(action.slice(8)));return;}
  if(route==='order') orderAction(action,dialog,toast);
  if(group==='space') spaceAction(action,render);
});
render();
