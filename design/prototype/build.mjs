import {copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const design = dirname(here);
const target = process.argv[2] ? resolve(process.argv[2]) : resolve(design,'..','build','enot-design');
const standalone = process.argv.includes('--standalone');
const modules = (await readdir(here)).filter(name=>name.endsWith('.mjs') && name !== 'build.mjs');
for (const name of modules) execFileSync(process.execPath,['--check',join(here,name)],{stdio:'inherit'});
await mkdir(join(target,'prototype'),{recursive:true});
for (const name of ['index.html','manifest.webmanifest','style.css',...modules]) {
  await copyFile(join(here,name),join(target,'prototype',name));
}
for (const name of ['icons','logos','illustrations','tokens','brand/fonts']) {
  await cp(join(design,name),join(target,name),{recursive:true});
}

if (standalone) {
  const require = createRequire(import.meta.url);
  const webpack = require('webpack');
  const scratch = await mkdtemp(join(tmpdir(),'enot-bundle-'));
  const entry = join(here,'app.mjs');
  const encode = async (path,type) => 'data:'+type+';base64,'+(await readFile(join(design,path))).toString('base64');
  try {
    const compiler=webpack({mode:'production',entry,output:{path:scratch,filename:'app.js'},devtool:false});
    await new Promise((done,fail)=>compiler.run((error,stats)=>compiler.close(closeError=>{
      if(error||closeError) return fail(error||closeError);
      if(stats.hasErrors()) return fail(Error(stats.toString({errors:true,all:false})));
      done();
    })));
    const assetGroups = [
      ['icons','image/svg+xml',await readdir(join(design,'icons'))],
      ['logos','image/svg+xml',['enot-space-mark-mono.svg','enot-cloud-mark-mono.svg','enot-order-mark-mono.svg']],
      ['illustrations','image/svg+xml',['waves.svg','gear.svg']],
      ['illustrations','image/webp',['bracket.webp']],
    ];
    const assets = {};
    for (const [folder,type,names] of assetGroups) for (const name of names.filter(name=>!name.endsWith('.mjs'))) {
      const path=folder+'/'+name;
      assets[path]=await encode(path,type);
    }
    let tokens=await readFile(join(design,'tokens','tokens.css'),'utf8');
    for(const name of await readdir(join(design,'brand','fonts'))) if(name.endsWith('.woff')) {
      tokens=tokens.replace('../brand/fonts/'+name,await encode('brand/fonts/'+name,'font/woff'));
    }
    const css=(await readFile(join(here,'style.css'),'utf8')).replace('@import url("../tokens/tokens.css");',tokens);
    const app=(await readFile(join(scratch,'app.js'),'utf8')).replaceAll('</script','<\\/script');
    const html=(await readFile(join(here,'index.html'),'utf8'))
      .replace(/<link rel="(?:apple-touch-icon|manifest)"[^>]*>\s*/g,'')
      .replace('../logos/app-icon-32.png',await encode('logos/app-icon-32.png','image/png'))
      .replace('<link rel="stylesheet" href="style.css">',`<style>${css}</style>`)
      .replace('<script type="module" src="app.mjs"></script>',`<script>globalThis.ENOT_ASSETS=${JSON.stringify(assets)};\n${app}</script>`);
    await writeFile(join(target,'ENOT-Space-2.0.html'),html);
  } finally {
    await rm(scratch,{recursive:true,force:true});
  }
}
console.log('ENOT Design → '+target);
