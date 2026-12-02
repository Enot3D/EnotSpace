import {badge, button, card, escape, heading, icon, input, link, modelImage, select} from './ui.mjs';

export const cloudRoutes = [
 ['cloud','Возможности','cloud'],['pricing','Тарифы','plan'],['register','Регистрация','plus'],
 ['onboarding','Настройка студии','settings'],['subscription','Подписка','receipt'],['storefront','Витрина','store'],
];
const plans = [
 ['Старт','Бесплатно','1 сотрудник','Ручные заявки и каталог'],
 ['Студия','2 490 ₽ / мес.','До 5 сотрудников','Витрина, сметы и производство'],
 ['Производство','5 990 ₽ / мес.','До 20 сотрудников','Планирование парка и аналитика'],
];
const state={name:'Студия ENOT',slug:'enot-labs',plan:1,color:'#164ff4',tagline:'Печать изделий под ваш проект',pickup:'Самовывоз и доставка'};
export function cloud(route) {
  switch(route) {
    case 'cloud': return `<section class="cloud-hero"><div><h1>Студия 3D-печати<br>в одном пространстве</h1><p class="lead">Принимайте заказы, планируйте печать и считайте прибыль. У вашей студии будет собственная витрина.</p><div class="actions">${link('Создать студию','register','primary','arrow')}${link('Смотреть тарифы','pricing')}</div></div><div class="cloud-art"><img src="${modelImage}" alt="Серебристый кронштейн"></div></section><div class="cards three">${[['store','Витрина студии','Принимайте файлы и пожелания клиента с телефона.'],['production','Производство','Распределяйте партии и следите за загрузкой принтеров.'],['finance','Смета и факт','Сверяйте расходы с ценой по каждому заказу.']].map(([glyph,title,description])=>card(`<span class="icon-tile">${icon(glyph,26)}</span><h2>${title}</h2><p>${description}</p>`)).join('')}</div>`;
    case 'pricing': return heading('Тарифы ENOT Cloud','Пример условий для согласования')+`<div class="cards three">${plans.map(([name,price,team,description],i)=>card(`<h2>${name}</h2><strong class="plan-price">${price}</strong><p>${team}</p><p>${description}</p>${button('Выбрать '+name,'plan-'+i,i===1?'primary':'','arrow')}`,i===1?'selected-card':'')).join('')}</div>`;
    case 'register': return heading('Регистрация студии','Создайте тестовое рабочее пространство')+card(`<form id="cloud-form" class="fields">${input('Название студии',`name="name" value="${escape(state.name)}" required maxlength="70"`)}${input('Эл. почта','type="email" name="email" placeholder="studio@example.ru" required')}<p>Выбранный тариф · ${plans[state.plan][0]}</p><button class="button primary">Продолжить ${icon('arrow')}</button></form>`, 'narrow');
    case 'onboarding': return heading('Первоначальная настройка',escape(state.name))+card(`<form id="cloud-form" class="fields">${input('Адрес витрины',`name="slug" value="${escape(state.slug)}" required pattern="[a-z0-9\\-]{3,40}" title="От 3 до 40 строчных латинских букв, цифр и дефисов"`)}${select('Передача заказа','pickup',[state.pickup,...['Самовывоз','Доставка','Самовывоз и доставка'].filter(x=>x!==state.pickup)])}<button class="button primary">Настроить оформление ${icon('arrow')}</button></form>`,'narrow');
    case 'subscription': return heading('Управление подпиской',escape(state.name))+`<div class="cards two">${card(`<h2>${plans[state.plan][0]} ${badge('Демо','accent')}</h2><strong class="plan-price">${plans[state.plan][1]}</strong><p>${plans[state.plan][2]}</p>${link('Сменить тариф','pricing','primary','plan')}`)}${card('<h2>История выставления счетов</h2><p>Платежей в этом сеансе нет.</p>')}</div>`;
    case 'storefront': return heading('Оформление витрины','Задайте имя студии, акцентный цвет и описание')+`<div class="cards two">${card(`<form id="cloud-form" class="fields">${input('Название',`name="name" value="${escape(state.name)}" required maxlength="70"`)}${input('Описание',`name="tagline" value="${escape(state.tagline)}" required maxlength="100"`)}${input('Фирменный цвет',`name="color" type="color" value="${escape(state.color)}"`)}<button class="button primary">Сохранить в демо</button></form>`)}${card(`<div class="store-preview" style="--studio-color:${state.color}"><span id="preview-name" class="preview-name">${escape(state.name)}</span><h2 id="preview-tagline">${escape(state.tagline)}</h2><p>${escape(state.pickup)} · /${escape(state.slug)}</p><img src="${modelImage}" alt=""><span class="preview-cta">Заказать печать</span></div>`)}</div>`;
  }
}
export function mountCloud(route,toast) {
  const form=document.querySelector('#cloud-form');
  if(!form) return;
  if(route==='storefront') {
    form.oninput=()=>{
      document.querySelector('#preview-name').textContent=form.elements.name.value;
      document.querySelector('#preview-tagline').textContent=form.elements.tagline.value;
      document.querySelector('.store-preview').style.setProperty('--studio-color',form.elements.color.value);
    };
  }
  form.onsubmit=event=>{
    event.preventDefault();
    const fields = new FormData(form);
    for(const name of ['name','slug','pickup','tagline','color']) if(fields.has(name)) state[name]=fields.get(name);
    if(route==='register') location.hash='onboarding';
    if(route==='onboarding') location.hash='storefront';
    if(route==='storefront') toast('Оформление сохранено в текущем сеансе.');
  };
}
export function choosePlan(index) {state.plan=index;location.hash='register';}
