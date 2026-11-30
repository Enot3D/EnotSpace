const cross = ([a,b,c], [x,y,z]) => [b*z-c*y,c*x-a*z,a*y-b*x];
const subtract = (a,b) => a.map((x,i) => x-b[i]);

// Connect an outer rectangular contour to an inner circular contour.
function plate(width, height, radius, thickness, transform) {
  const triangles = [];
  function ring(index, back) {
    const angle = index * Math.PI / 24;
    const x = Math.cos(angle);
    const y = Math.sin(angle);
    const edge = Math.min(width / Math.max(1e-8, Math.abs(x)), height / Math.max(1e-8, Math.abs(y)));
    const bevel = edge * .94 + (width + height) * .015;
    return [transform(x*bevel,y*bevel,back),transform(x*radius,y*radius,back)];
  }
  const quad = (a,b,c,d) => triangles.push([a,b,c], [a,c,d]);
  for(let i=0;i<48;i++) {
    const [outer,hole] = ring(i,0), [next,inner] = ring(i+1,0);
    const [base, bore] = ring(i,thickness), [baseNext,boreNext] = ring(i+1,thickness);
    quad(outer,next,inner,hole);
    quad(base,bore,boreNext,baseNext);
    quad(outer,base,baseNext,next);
    quad(hole,inner,boreNext,bore);
  }
  return triangles;
}
export const sample = [
  ...plate(.68,.83,.23,.34,(x,y,z)=>[x-.68,z-.9,y+.18]),
  ...plate(.68,.83,.23,.34,(x,y,z)=>[x+.68,z-.9,y+.18]),
  ...plate(1.36,.78,.26,.33,(x,y,z)=>[x,y+.21,-z-.65]),
  [[-1.15,-.55,-.55],[-1.15,.65,-.64],[-1.15,-.55,.78]],
  [[-.99,-.55,-.55],[-.99,-.55,.78],[-.99,.65,-.64]],
  [[-1.15,.65,-.64],[-.99,.65,-.64],[-.99,-.55,.78]],
  [[-1.15,.65,-.64],[-.99,-.55,.78],[-1.15,-.55,.78]],
];

export async function readMesh(file) {
  if(file.size > 12*1024*1024) throw Error('Для предпросмотра выберите файл до 12 МБ.');
  const buffer = await file.arrayBuffer();
  const data = new DataView(buffer);
  const triangles = [];
  const extension = file.name.split('.').pop().toLowerCase();
  if(extension === 'stl' && buffer.byteLength >= 84 && data.getUint32(80,true)*50+84 === buffer.byteLength) {
    const count = data.getUint32(80,true);
    const stride = Math.ceil(count/8000);
    for(let face=0;face<count;face+=stride) {
      triangles.push([0,1,2].map(vertex=>[0,1,2].map(axis=>data.getFloat32(96+face*50+vertex*12+axis*4,true))));
    }
  } else if(extension === 'stl') {
    const vertices = [...new TextDecoder().decode(buffer).matchAll(/\bvertex\s+([^\s]+)\s+([^\s]+)\s+([^\s]+)/gi)];
    const stride = Math.max(1,Math.ceil(vertices.length/24000))*3;
    for(let i=0;i+2<vertices.length;i+=stride) triangles.push(vertices.slice(i,i+3).map(match=>match.slice(1).map(Number)));
  } else if(extension === 'obj') {
    const vertices = [];
    for(const line of new TextDecoder().decode(buffer).split(/\r?\n/)) {
      const [kind,...parts] = line.trim().split(/\s+/);
      if(kind === 'v') vertices.push(parts.slice(0,3).map(Number));
      if(kind === 'f' && triangles.length < 8000) {
        const face = parts.map(part => {
          const index = Number(part.split('/')[0]);
          return vertices[index < 0 ? vertices.length+index : index-1];
        });
        for(let i=1;i+1<face.length && triangles.length<8000;i++) triangles.push([face[0],face[i],face[i+1]]);
      }
    }
  } else {
    throw Error('Предпросмотр доступен для STL и OBJ. Этот файл можно приложить для проверки.');
  }
  const valid = triangles.filter(face=>face.every(point=>point?.length===3 && point.every(Number.isFinite)));
  if(!valid.length) throw Error('В файле не удалось прочитать поверхность. Вы можете приложить его для проверки.');
  const lower = [Infinity,Infinity,Infinity], upper = [-Infinity,-Infinity,-Infinity];
  for(const face of valid) for(const vertex of face) vertex.forEach((x,i)=>{
    lower[i]=Math.min(lower[i],x);
    upper[i]=Math.max(upper[i],x);
  });
  const size = Math.max(...upper.map((x,i)=>x-lower[i]));
  if(!Number.isFinite(size) || size <= 0) throw Error('В файле нет объёмной поверхности для показа.');
  return valid.map(face=>face.map(vertex=>vertex.map((x,i)=>((x-lower[i])-(upper[i]-lower[i])/2)*2.75/size)));
}

export function viewer(canvas, mesh, color) {
  const context = canvas.getContext('2d');
  let azimuth = -.60, tilt = -.52, scale = 1, start;
  function draw() {
    const width = canvas.width, height = canvas.height;
    context.clearRect(0,0,width,height);
    const factor = Math.min(width,height)*.26*scale;
    const ca = Math.cos(azimuth), sa = Math.sin(azimuth);
    const cb = Math.cos(tilt), sb = Math.sin(tilt);
    const faces = mesh.map(face=>face.map(([x,y,z])=>{
      const h = x*ca-z*sa, d = x*sa+z*ca;
      return [h,y*cb-d*sb,y*sb+d*cb];
    }));
    faces.sort((a,b)=>a.reduce((s,p)=>s+p[2],0)-b.reduce((s,p)=>s+p[2],0));
    const rgb = [1,3,5].map(i=>parseInt(color.slice(i,i+2),16));
    for(const face of faces) {
      const [a,b,c] = face;
      const n = cross(subtract(b,a),subtract(c,a));
      const diffuse = Math.abs((n[0]*-.32+n[1]*.56+n[2]*.76)/(Math.hypot(...n)||1));
      const shade = .53+.44*diffuse;
      const fill = 'rgb('+rgb.map(x=>Math.round(x*shade + (1-shade)*15)).join(',')+')';
      context.beginPath();
      face.forEach(([x,y],i)=>context[i?'lineTo':'moveTo'](width/2+x*factor,height/2-y*factor));
      context.closePath();
      context.fillStyle = fill;
      context.strokeStyle = fill;
      context.fill();
      context.stroke();
    }
  }
  function adjust(key) {
    if(key === 'reset') { azimuth=-.6; tilt=-.52; scale=1; }
    if(key === 'left') azimuth-=.26;
    if(key === 'right') azimuth+=.26;
    if(key === 'up') tilt-=.20;
    if(key === 'down') tilt+=.20;
    if(key === 'zoom') scale=scale >= 1.65 ? 1 : scale+.24;
    draw();
  }
  canvas.onpointerdown = event=>{ start=[event.clientX,event.clientY]; canvas.setPointerCapture(event.pointerId); };
  canvas.onpointermove = event=>{
    if(!start) return;
    azimuth+=(event.clientX-start[0])*.014;
    tilt+=(event.clientY-start[1])*.014;
    start=[event.clientX,event.clientY];
    draw();
  };
  canvas.onpointerup = canvas.onpointercancel = ()=>{ start=null; };
  canvas.onkeydown = event=>{
    const action = {ArrowLeft:'left',ArrowRight:'right',ArrowUp:'up',ArrowDown:'down','+':'zoom',Home:'reset'}[event.key];
    if(action) {event.preventDefault(); adjust(action);}
  };
  draw();
  return adjust;
}
