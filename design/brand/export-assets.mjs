import { writeFile } from 'node:fs/promises';
import { glyphs } from '../icons/glyphs.mjs';
const out = (path, value) => writeFile(new URL('../' + path, import.meta.url), value + '\n');
const svg = (box, body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}">${body}</svg>`;
for (const [name, d] of Object.entries(glyphs)) {
  await out('icons/' + name + '.svg', svg('0 0 24 24', `<path d="${d}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round"/>`));
}
const raccoon = (ink, face) => `<path fill="${ink}" d="M10 17C3 9 10 2 17 8l4 4a29 29 0 0 1 22 0l4-4c7-6 14 1 7 9l-2 2 8 12c2 3 0 7-4 8l-6 1c-3 8-8 12-18 15-10-3-15-7-18-15l-6-1c-4-1-6-5-4-8l8-12z"/><path fill="${face}" d="M10 34l9-13 13 5 13-5 9 13-10 3c-1 6-5 10-12 13-7-3-11-7-12-13z M12 11l5 4-4 2z M52 11l-5 4 4 2z"/><path fill="${ink}" d="M15 32l7-7 7 5-4 7z M49 32l-7-7-7 5 4 7z M28 39q4-3 8 0l-4 4z"/><path fill="${face}" d="M23 30h2v2h-2z M39 30h2v2h-2z"/>`;
for (const [name, accent] of [['space','#164ff4'],['order','#1354ea'],['cloud','#644bd5']]) {
  for (const [tone, ink, face] of [['color',accent,'#fff'],['mono','#101529','#fff'],['inverse','#fff','#101529']]) {
    const mark = raccoon(ink, face);
    await out(`logos/enot-${name}-mark-${tone}.svg`, svg('0 0 64 64', mark));
    await out(`logos/enot-${name}-${tone}.svg`, svg('0 0 230 64', `<g transform="translate(0 2)">${mark}</g><text x="71" y="42" font-family="Arial,sans-serif" font-size="29" letter-spacing="-1.1" fill="${tone === 'inverse' ? ink : '#101529'}"><tspan font-weight="800">ENOT</tspan><tspan dx="5">${name[0].toUpperCase() + name.slice(1)}</tspan></text>`));
  }
}
await out('logos/app-icon.svg', svg('0 0 128 128', `<defs><linearGradient id="blue" x2="0.8" y2="1"><stop stop-color="#5482ff"/><stop offset="1" stop-color="#1648df"/></linearGradient></defs><rect width="128" height="128" fill="url(#blue)"/><g transform="translate(26 29) scale(1.1875)">${raccoon('#fff','#1239a8')}</g>`));
