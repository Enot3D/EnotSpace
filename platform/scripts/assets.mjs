import { cp, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const source = new URL('../../design/', import.meta.url);
const destination = new URL('../public/enot/', import.meta.url);
const paths = ['icons', 'logos', 'illustrations', 'brand/fonts', 'tokens', 'prototype/style.css'];

for (const path of paths) {
  const target = new URL(path, destination);
  await mkdir(new URL('.', target), { recursive: true });
  await cp(new URL(path, source), fileURLToPath(target), {
    recursive: true,
    filter: entry => !entry.endsWith('.mjs'),
  });
}
