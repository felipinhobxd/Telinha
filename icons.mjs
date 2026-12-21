import { PNG } from 'pngjs';
import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('dist',{recursive:true});
function icon(size) {
  const image = new PNG({width:size,height:size});
  for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
    const nx=x/size, ny=y/size;
    const dx=Math.abs(nx-.5), dy=Math.abs(ny-.465);
    const ring = Math.hypot(Math.max(0,dx-.235), Math.max(0,dy-.114));
    const white = (ring<.079 && ring>.032) || (dx<.125 && Math.abs(ny-.742)<.022);
    const gradient = (nx+ny)/2;
    image.data.set(white ? [255,255,255,255] : [161-64*gradient,127-62*gradient,253,255],(y*size+x)*4);
  }
  const png=PNG.sync.write(image);
  writeFileSync('dist/icon-'+size+'.png',png);
  return png;
}
icon(192);
icon(512);
const data=icon(256);
const header=Buffer.alloc(22);
header.writeUInt16LE(1,2);
header.writeUInt16LE(1,4);
header.writeUInt16LE(1,10);
header.writeUInt16LE(32,12);
header.writeUInt32LE(data.length,14);
header.writeUInt32LE(header.length,18);
writeFileSync('dist/telinha.ico',Buffer.concat([header,data]));
