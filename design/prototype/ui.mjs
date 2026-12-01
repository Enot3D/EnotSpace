import {glyphs} from '../icons/glyphs.mjs';
export const escape = value => String(value).replace(/[&<>"']/g, character => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
})[character]);
export const icon = (name, size = 20) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${glyphs[name] ?? glyphs.cube}"/></svg>`;
export const button = (label, action, variant = '', glyph = '') => `<button type="button" class="button ${variant}" data-action="${action}">${glyph ? icon(glyph) : ''}${label}</button>`;
export const iconButton = (label, action, glyph) => `<button type="button" class="icon-button" data-action="${action}" title="${label}" aria-label="${label}">${icon(glyph)}</button>`;
export const link = (label, route, variant = '', glyph = '') => `<a class="button ${variant}" href="#${route}">${glyph ? icon(glyph) : ''}${label}</a>`;
export const card = (body, className = '') => `<section class="card ${className}">${body}</section>`;
export const badge = (text, tone = '') => `<span class="badge ${tone}">${text}</span>`;
export const progress = (value, label) => `<progress value="${value}" max="100" aria-label="${label}"></progress>`;
export const input = (label, attrs) => `<label class="field">${label}<input ${attrs}></label>`;
export const select = (label, id, options) => `<label class="field">${label}<select id="${id}" name="${id}">${options.map(option => `<option>${option}</option>`).join('')}</select></label>`;
export const empty = (label, detail, glyph = 'inbox') => `<div class="empty"><span class="icon-tile">${icon(glyph,24)}</span><strong>${label}</strong><small>${detail}</small></div>`;
export const table = (head, rows) => `<table><thead><tr>${head.map(label => `<th scope="col">${label}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map((cell, i) => `<td data-label="${head[i]}">${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
export const money = amount => new Intl.NumberFormat('ru-RU', {maximumFractionDigits:0}).format(amount) + ' ₽';
export const heading = (title, subtitle, action = '') => `<div class="page-heading"><div><h1>${title}</h1><p>${subtitle}</p></div>${action}</div>`;
export const asset = path => globalThis.ENOT_ASSETS?.[path] ?? '../'+path;
export const brand = (name, route) => `<a class="brand" href="#${route}"><img src="${asset('logos/enot-'+name.toLowerCase()+'-mark-mono.svg')}" alt="" width="39" height="39"><span><b>ENOT</b> ${name}</span></a>`;
export const modelImage = asset('illustrations/bracket.webp');
export const chart = (label = 'Выручка растёт в течение месяца') => `<svg class="chart" viewBox="0 0 400 140" preserveAspectRatio="none" role="img" aria-label="${label}"><defs><linearGradient id="area" x2="0" y2="1"><stop stop-color="#6982ff" stop-opacity=".55"/><stop offset="1" stop-color="#6982ff" stop-opacity="0"/></linearGradient></defs><path fill="url(#area)" d="M0 126Q52 70 96 90T157 83Q181 62 212 74T262 67Q286 51 304 55T340 43Q367 39 400 4V140H0Z"/><path fill="none" stroke="#2458ff" stroke-width="2.5" vector-effect="non-scaling-stroke" d="M0 126Q52 70 96 90T157 83Q181 62 212 74T262 67Q286 51 304 55T340 43Q367 39 400 4"/></svg>`;
