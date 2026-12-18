import {lookup} from 'node:dns/promises';
import {get as http} from 'node:http';
import {get as https} from 'node:https';
import {isIP} from 'node:net';
import ipaddr from 'ipaddr.js';
import {Parser} from 'htmlparser2';
import {maxBytes,picture,type Picture} from './images.js';

export function publicAddress(address:string) {
  const ip=ipaddr.parse(address);
  return ip.range()==='unicast' && (ip.kind()==='ipv4' || (ip.toByteArray()[0]! & 224)===32);
}
function web(raw:string,base?:string) {
  const uri=new URL(raw,base);
  if(!['https:','http:'].includes(uri.protocol)||uri.username||uri.password||uri.port||uri.href.length>2048)
    throw Error('address');
  uri.hash='';
  return uri;
}
export type Load=(url:string,signal:AbortSignal)=>Promise<{url:string;bytes:Buffer;html:boolean}>;
export const loadPublic:Load=async (raw,signal)=>{
  let uri=web(raw);
  for(let hop=0;hop<=3;hop++){
    signal.throwIfAborted();
    const host=uri.hostname.replace(/^\[|\]$/g,'');
    const addresses=isIP(host)?[{address:host,family:isIP(host)}]:await lookup(host,{all:true,verbatim:false});
    const pinned=addresses[0];
    if(!pinned||!addresses.every(a=>publicAddress(a.address))) throw Error('address');
    // No proxy, credentials or pooled sockets. Resolve and validate anew on every redirect.
    const res=await new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
      const request=uri.protocol==='https:'?https:http;
      request(uri,{agent:false,signal,family:pinned.family,
        lookup:(_host,_opts,done)=>done(null,pinned.address,pinned.family),
        headers:{'user-agent':'partsMarket/1.0 (catalog image preview)',accept:'text/html,image/*','accept-encoding':'identity'}},
      resolve).on('error',reject);
    });
    if([301,302,303,307,308].includes(res.statusCode??0) && res.headers.location){
      res.destroy();uri=web(res.headers.location,uri.href);continue;
    }
    const type=res.headers['content-type']?.split(';')[0]?.trim().toLowerCase()??'';
    const html=type==='text/html'||type==='application/xhtml+xml';
    const limit=html?2*1024*1024:maxBytes;
    if(res.statusCode!==200 || Number(res.headers['content-length'])>limit ||
      !(html||type.startsWith('image/')||type==='application/octet-stream')){
      res.destroy();throw Error('response');
    }
    const parts:Buffer[]=[];
    let size=0;
    for await(const chunk of res){
      size+=chunk.length;
      if(size>limit) throw Error('size');
      parts.push(chunk);
    }
    return {bytes:Buffer.concat(parts),html,url:uri.href};
  }
  throw Error('redirects');
};

export function imageLinks(html:string,base:string,number:string) {
  const found=new Map<string,number>();
  const norm=(s:string)=>s.toLowerCase().replace(/[^a-z0-9]/g,'');
  const code=norm(number);
  function add(value:string|undefined,weight:number,label='') {
    if(!value || found.size>=400) return;
    try {
      const url=web(value,base).href;
      if(/\.(svg|ico|pdf)(?:\?|$)|(?:^|[^a-z])(?:sprite|favicon|tracking|pixel|spacer|banner|logo)(?:[^a-z]|$)/i.test(url)) return;
      if(code.length>=4 && norm(url+' '+label).includes(code)) weight+=100;
      if(/diagram|exploded|schem|product|part[-_]?image/i.test(url+' '+label)) weight+=15;
      found.set(url,Math.max(weight,found.get(url)??0));
    } catch { /* Non-web link. */ }
  }
  const parser=new Parser({onopentag(tag,a){
    if(tag==='meta' && /^(og:image(:url|:secure_url)?|twitter:image(:src)?|image)$/i.test(a.property||a.name||a.itemprop||'')) add(a.content,60);
    if(tag==='link' && (a.rel==='image_src'||a.as==='image')) add(a.href,50);
    if(tag==='a' && /\.(?:jpe?g|webp|png|gif|avif)(?:\?|$)/i.test(a.href??'')) add(a.href,35);
    if(tag!=='img' && tag!=='source') return;
    const label=[a.alt,a.title,a.class,a.id].join(' ');
    for(const key of ['data-zoom-image','data-large','data-original','data-src','data-lazy-src','src'])
      add(a[key],key==='src'?10:30,label);
    for(const item of (a['data-srcset']||a.srcset||'').split(',').slice(0,10)) {
      const [src,size]=item.trim().split(/\s+/);
      add(src,20+Math.min(25,(parseInt(size??'')||0)/80),label);
    }
  }});
  parser.end(html);
  return [...found].sort((a,b)=>b[1]-a[1]).slice(0,12).map(([url])=>url);
}

export async function discover(load:Load,url:string,direct:string,number:string) {
  const stop=AbortSignal.timeout(18000);
  const result=new Map<string,Picture & {url:string}>();
  let total=0;
  async function fetchOne(link:string) {
    const page=await load(link,AbortSignal.any([stop,AbortSignal.timeout(7500)]));
    total+=page.bytes.length;
    if(!page.html) {
      const p=await picture(page.bytes);
      if(Math.max(p.width,p.height)>=120 && Math.min(p.width,p.height)>=45)
        result.set(p.digest,{...p,url:page.url});
    }
    return page;
  }
  if(direct) await fetchOne(direct).catch(()=>null);
  if(url!==direct) {
    const page=await fetchOne(url).catch(()=>null);
    if(page?.html) {
      const links=imageLinks(page.bytes.toString(),page.url,number).filter(l=>l!==direct);
      for(let i=0;i<links.length && result.size<8 && !stop.aborted && total<30*1024*1024;i+=2)
        await Promise.all(links.slice(i,i+2).map(item=>fetchOne(item).catch(()=>null)));
    }
  }
  return [...result.values()].slice(0,8);
}
