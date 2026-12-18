import { createHash } from 'node:crypto';
import sharp from 'sharp';

export const maxBytes=12*1024*1024;
export type Region={left:number;top:number;width:number;height:number};
export type Picture=Awaited<ReturnType<typeof picture>>;

export async function picture(bytes:Buffer,region?:Region) {
  if(!bytes.length || bytes.length>maxBytes) throw Error('size');
  // Do not feed arbitrary documents, in particular SVG, into a renderer.
  const format=bytes.toString('ascii',0,4);
  if(!(bytes[0]===255 && bytes[1]===216 && bytes[2]===255) &&
    !bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) &&
    !(format==='RIFF' && bytes.toString('ascii',8,12)==='WEBP') &&
    format!=='GIF8' && !['ftypavif','ftypavis'].includes(bytes.toString('ascii',4,12))) throw Error('format');
  const input=sharp(bytes,{limitInputPixels:40_000_000,failOn:'error'});
  const meta=await input.metadata();
  if(!['jpeg','png','webp','gif','heif'].includes(meta.format) || (meta.pages??1)>1) throw Error('format');
  if(region) input.extract(region);
  const {data:image,info:{width,height}}=await input.autoOrient()
    .resize({width:4096,height:4096,fit:'inside',withoutEnlargement:true})
    .webp({quality:92,effort:3}).timeout({seconds:8}).toBuffer({resolveWithObject:true});
  if(image.length>maxBytes) throw Error('size');
  const thumbnail=await sharp(image).resize({width:420,height:350,fit:'inside',withoutEnlargement:true}).webp({quality:85}).toBuffer();
  return {digest:createHash('sha256').update(image).digest('hex'),image,thumbnail,width,height};
}
