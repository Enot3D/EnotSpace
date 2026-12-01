import {badge, button, card, escape, icon, iconButton, input, link, modelImage, money} from './ui.mjs';
import {addDemoRequest} from './session.mjs';
import {readMesh, sample, viewer} from './viewer.mjs';

const colors = [['Графит','#585962'],['Лавандовый серый','#bfc3d6'],['Белый','#f7f7ff'],['Голубой','#90b3ff'],['Красный','#ba334d'],['Жёлтый','#e6ab16'],['Зелёный','#438e51']];
const levels = {strength:['Низкая','Средняя','Высокая'],detail:['Стандартная','Высокая','Максимальная']};
const state = {mode:'strength',level:1,color:1,quantity:1,file:null,mesh:null,example:true,manual:false,critical:false,description:'',attachments:[],error:'',loading:false,active:false,product:''};
let update, control;
let generation = 0;
const manualReview = () => state.manual || state.critical || !!state.error || !(state.file || state.example || state.product);
const price = () => money((450 + state.level*200)*state.quantity);
const filename = () => state.file?.name || (state.example ? 'Кронштейн_v3.stl' : state.product);
const estimate = () => manualReview() ? 'По согласованию' : '≈ '+price();
const swatches = () => `<div class="swatches" aria-label="Цвет изделия">${colors.map(([label,color],i)=>`<button type="button" class="swatch" style="--swatch:${color}" data-action="color-${i}" aria-label="${label}" title="${label}" aria-pressed="${state.color===i}"></button>`).join('')}</div>`;
const viewerMarkup = () => `<section class="model" aria-label="Предпросмотр модели"><div class="model-stage">
  ${state.example && !state.active ? `<img class="model-image" src="${modelImage}" alt="Серебристый кронштейн с тремя монтажными отверстиями">` : ''}
  ${(state.mesh || state.example) && (state.active || !state.example) ? '<canvas id="model-canvas" width="900" height="770" tabindex="0" aria-label="3D-модель. Стрелки поворачивают, плюс увеличивает, Home сбрасывает ракурс"></canvas>' : ''}
  ${!state.mesh && !state.example ? `<div class="model-placeholder">${icon('cube',58)}<strong>${state.loading?'Читаем модель…':state.product || 'Предпросмотр модели'}</strong><small>${state.error ? 'Можно продолжить без просмотра' : 'STL или OBJ'}</small></div>` : ''}
  ${state.example || state.mesh ? `<div class="model-tools">${iconButton('Исходный ракурс','model-reset','cube')}${iconButton('Повернуть модель','model-right','orbit')}${iconButton('Изменить масштаб','model-zoom','zoom')}</div>` : ''}
  ${state.mesh || state.example ? '<div class="model-orbit"><span>360°</span></div>' : ''}
</div></section>`;

export function order() {
  return `<div class="order-page">
    <div class="order-hero">
      <div class="order-start">
        <h1>Напечатайте<br>свою идею</h1><p class="lead">Загрузите модель и получите готовое изделие без сложных настроек</p>
        ${state.manual ? `<div class="manual-panel"><label class="field">Что нужно изготовить?<textarea id="description" placeholder="Опишите изделие и укажите размеры">${escape(state.description)}</textarea></label><label class="field">Фотографии и чертежи<input id="attachments" type="file" multiple accept="image/*,.pdf,.dxf"></label>${state.attachments.map(f=>`<small>${escape(f.name)}</small>`).join('')}</div>` :
        `<label id="dropzone" class="dropzone" for="model-file">${icon('upload',32)}<strong>Загрузите 3D-модель</strong><small>STL, OBJ, 3MF</small><input id="model-file" type="file" accept=".stl,.obj,.3mf"></label>
        ${filename() ? `<div class="file-row"><span class="icon-tile">${icon('cube',24)}</span><div><strong>${escape(filename())}</strong><small>${state.example?'Пример модели':state.file ? (state.file.size/1024).toFixed(1)+' КБ' : 'Из каталога'}</small></div>${iconButton('Удалить модель','file-remove','close')}</div>` : ''}
        ${state.loading ? '<p role="status" class="notice">Читаем модель…</p>' : ''}
        ${state.error ? `<p role="status" class="notice">${escape(state.error)}</p>` : ''}`}
        ${button(state.manual?'У меня есть 3D-модель':'У меня нет 3D-модели','manual','text-button')}
      </div>
      ${viewerMarkup()}
    </div>
    <div class="order-options">
      <section class="preferences"><h2>Что для вас важнее?</h2><div class="mode-grid">
        ${[['strength','Прочность','Для креплений, корпусов и рабочих изделий'],['detail','Внешний вид','Для фигурок, декора и макетов']].map(([key,label,detail])=>`<button type="button" class="mode" aria-pressed="${state.mode===key}" data-action="mode-${key}"><span class="icon-tile">${icon(key,25)}</span><strong>${label}</strong>${state.mode===key?`<i>${icon('check',15)}</i>`:''}<small>${detail}</small></button>`).join('')}
      </div>
      <div class="range-label"><label for="level">${state.mode==='strength'?'Нагрузка на деталь':'Детализация'}</label><output id="level-name" for="level">${levels[state.mode][state.level]}</output></div>
      <input id="level" type="range" aria-valuetext="${levels[state.mode][state.level]}" min="0" max="2" step="1" value="${state.level}">
      <div class="range-labels">${levels[state.mode].map((label,i)=>`<span>${label}${state.mode==='strength'?`<small>${['Лёгкое использование','Повседневное','Рабочие нагрузки'][i]}</small>`:''}</span>`).join('')}</div>
      ${state.mode==='strength' ? `<label class="check"><input id="critical" type="checkbox" ${state.critical?'checked':''}> Ответственная деталь, требуется согласование</label>${state.critical&&!state.manual?`<label class="field">Условия эксплуатации<textarea id="description" placeholder="Нагрузки, температура и последствия поломки">${escape(state.description)}</textarea></label>`:''}` : ''}
      </section>
      <div class="order-summary">${card(`<h2>Выберите цвет</h2>${swatches()}`, 'color-card')}
      ${card(`<div class="summary-top"><div><h2>Предварительная цена</h2><strong class="quote" id="estimate">${estimate()}</strong></div>${input('Количество','id="quantity" type="number" min="1" max="500" value="'+state.quantity+'"')}</div>
      <p class="delivery-line">${icon('clock',18)} <span id="lead-time">${manualReview()?'Срок после проверки':'2–3 дня · после подтверждения модели'}</span></p>
      ${button('Оформить заявку','checkout','primary','arrow')}`, 'quote-card')}</div>
    </div>
  </div>`;
}
async function load(file) {
  if(!file) return;
  const revision = ++generation;
  Object.assign(state,{file,mesh:null,example:false,active:true,product:'',error:'',loading:true});
  update('file-remove');
  try {
    const mesh = await readMesh(file);
    if(revision===generation) state.mesh=mesh;
  } catch(error) {
    if(revision===generation) state.error=error.message;
  } finally {
    if(revision===generation) {state.loading=false;update('file-remove');}
  }
}
export function mountOrder(render) {
  update=render;
  const find = id => document.getElementById(id);
  const canvas = find('model-canvas');
  control = canvas ? viewer(canvas,state.mesh || sample,colors[state.color][1]) : null;
  const zone = find('dropzone');
  if(zone) {
    find('model-file').onchange=event=>load(event.target.files[0]);
    zone.ondragover=event=>{event.preventDefault();zone.classList.add('over');};
    zone.ondragleave=()=>zone.classList.remove('over');
    zone.ondrop=event=>{event.preventDefault();load(event.dataTransfer.files[0]);zone.classList.remove('over');};
  }
  if(find('attachments')) find('attachments').onchange=event=>{state.attachments=[...event.target.files];update('attachments');};
  if(find('description')) find('description').oninput=event=>{state.description=event.target.value;};
  if(find('critical')) find('critical').onchange=event=>{state.critical=event.target.checked;update('critical');};
  find('quantity').oninput=event=>{
    state.quantity=Math.min(500,Math.max(1,Number(event.target.value)||1));
    find('estimate').textContent=estimate();
  };
  find('quantity').onchange=event=>{event.target.value=state.quantity;};
  find('level').oninput=event=>{
    state.level=Number(event.target.value);
    const label=levels[state.mode][state.level];
    event.target.setAttribute('aria-valuetext',label);
    find('level-name').textContent=label;
    find('estimate').textContent=estimate();
  };
}
export function orderAction(action, dialog, toast) {
  if(action.startsWith('model-')) {
    if(!state.active) {state.active=true;update(action);}
    control?.(action.slice(6));
  } else if(action.startsWith('mode-')) {
    state.mode=action.slice(5);
    if(state.mode==='detail') state.critical=false;
    update(action);
  } else if(action.startsWith('color-')) {
    state.color=Number(action.slice(6));
    state.active=true;
    update(action);
  } else if(action==='manual') {
    state.manual=!state.manual;
    update(action);
  } else if(action==='file-remove') {
    generation++;
    Object.assign(state,{file:null,mesh:null,example:false,product:'',error:'',loading:false});
    update('model-file');
  } else if(action==='checkout') {
    if(state.loading) {toast('Дождитесь окончания предпросмотра.');return;}
    if(!(state.manual || state.file || state.example || state.product)) {toast('Добавьте модель или опишите изделие.');(document.querySelector('#model-file')||document.querySelector('#description'))?.focus();return;}
    if((state.manual || state.critical) && !state.description.trim()) {toast('Добавьте описание изделия или условий эксплуатации.');document.querySelector('#description')?.focus();return;}
    dialog('Заявка на изготовление',`<p>${escape(state.manual?'По описанию':filename())} · ${state.quantity} шт. · ${colors[state.color][0]}</p><p>${manualReview()?'Параметры, цену и срок подтверждает специалист.':'Предварительная цена '+price()+'. Точную смету подтверждает студия.'}</p>${input('Эл. почта','type="email" name="email" placeholder="name@example.ru" required')}${'<label class="check"><input type="checkbox" required> Использовать тестовый контакт для этой демонстрации</label>'}`,'Создать демо-заявку',()=>{
      const entry=addDemoRequest({title:state.manual?'Изделие по описанию':filename(),qty:state.quantity,review:manualReview(),estimate:manualReview()?null:price(),description:state.description,color:colors[state.color][0]});
      toast('Демо-заявка EN-'+entry.id+' создана в этом сеансе.');
    });
  }
}
export const orderCatalog = [
  ['Кронштейн','Крепление под ваш проект','от 650 ₽','cube'],
  ['Брелок ENOT','Подарок с вашим цветом','от 250 ₽','layers'],
  ['Настольная подставка','Опора для телефона','от 490 ₽','pickup'],
];
export const catalog = () => `<h1>Каталог изделий</h1><div class="cards three">${orderCatalog.map(([name,detail,priceLabel,glyph],i)=>card(`${i===0?`<img class="catalog-art" src="${modelImage}" alt="">`:`<div class="catalog-art illustrated">${icon(glyph,80)}</div>`}<h2>${name}</h2><p>${detail}</p><strong>${priceLabel}</strong>${button('Выбрать','product-'+i,'primary','arrow')}`)).join('')}</div>`;
export function chooseProduct(index) {
  generation++;
  Object.assign(state,{product:orderCatalog[index][0],example:false,file:null,mesh:null,loading:false,error:'',manual:false,critical:false});
  location.hash='order';
}
export const orderInfo = () => `<h1>Как это работает</h1><div class="cards three">${[['upload','Загрузите модель','Если модели нет, приложите фото или чертёж.'],['palette','Выберите свойства','Укажите, важнее ли стойкость к нагрузке или детализация.'],['delivery','Получите предложение','Студия проверит заявку и согласует цену, срок и доставку.']].map(([glyph,title,detail])=>card(`<span class="icon-tile">${icon(glyph,25)}</span><h2>${title}</h2><p>${detail}</p>`)).join('')}</div>${link('Перейти к заявке','order','primary','arrow')}`;
