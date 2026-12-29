import {readFileSync,existsSync} from 'node:fs';import {performance} from 'node:perf_hooks';
const R=process.argv[2],N=16,CH=200,D=new TextDecoder();
const fnv=s=>{let h=2166136261;for(const b of new TextEncoder().encode(s))h=Math.imul(h^b,16777619)>>>0;return h};
const stem=w=>w.length>3&&w.endsWith('s')&&!w.endsWith('ss')?w.slice(0,-1):w;const STOP=new Set(['and','of','the','for','in','at']);
let reads=0,io=0;const rd=f=>{const t=performance.now();const b=readFileSync(`${R}/${f}`);reads++;const a=b.buffer.slice(b.byteOffset,b.byteOffset+b.length);io+=performance.now()-t;return a};
function meet(a,b){const o=new Uint32Array(a.length);let k=0,j=0;const g=b.length>16*a.length;for(let i=0;i<a.length;i++){const v=a[i];if(g){let l=j,r=b.length;while(l<r){const q=(l+r)>>1;if(b[q]<v)l=q+1;else r=q}j=l}else while(j<b.length&&b[j]<v)j++;if(j>=b.length)break;if(b[j]===v)o[k++]=v}return o.subarray(0,k)}
function q({titles,states,near,miles=25,days=14,limit=25,off=0}){
 const T=titles.map(t=>[...new Set((t.toLowerCase().match(/[a-z0-9+#]+/g)||[]).map(stem).filter(w=>!STOP.has(w)))]);
 const BH=T.map(ws=>ws.map(fnv));const B=new Set(BH.flat().map(h=>h%N)),min=(30-days)*24,K=Math.PI/180;
 const S=[],hist=new Uint32Array(1024);let m=0;
 for(const p of states){
  const c=rd(`c/${p}.bin`),h=new Uint32Array(c,0,2),n=h[0],np=h[1];let o=8;
  const ph=new Uint32Array(c,o,np);o+=4*np;const co=new Float32Array(c,o,2*np);o+=8*np+4*n;
  const hrs=new Uint16Array(c,o,n),pl=new Uint16Array(c,o+2*n,n);let ok=null;
  if(near){const z=ph.indexOf(fnv(near));if(z>=0){ok=new Uint8Array(np);const la=co[2*z],lo=co[2*z+1],cs=Math.cos(la*K);for(let i=0;i<np;i++){const a=(co[2*i]-la)*69,b=(co[2*i+1]-lo)*69*cs;if(co[2*i]&&a*a+b*b<=miles*miles)ok[i]=1}}}
  const bk=[];for(const b of B){const f=rd(`w/${p}/${b}.bin`),k=new Uint32Array(f,0,1)[0];bk[b]={k,H:new Uint32Array(f,4,k),O:new Uint32Array(f,4+4*k,k+1),V:new Uint32Array(f,8+8*k)}}
  const get=x=>{const b=bk[x%N];let l=0,r=b.k;while(l<r){const q=(l+r)>>1;if(b.H[q]<x)l=q+1;else r=q}return l<b.k&&b.H[l]===x?b.V.subarray(b.O[l],b.O[l+1]):null};
  const seen=new Uint8Array(n);
  for(const ws of BH){let L=ws.map(get);if(!L.length||L.includes(null))continue;L.sort((a,b)=>a.length-b.length);let cur=L[0];for(let j=1;j<L.length;j++)cur=meet(cur,L[j]);
   for(let i=0;i<cur.length;i++){const v=cur[i],t=hrs[v];if(t>=min&&!seen[v]&&(ok===null||ok[pl[v]])){seen[v]=1;hist[t]++;m++}}}
  S.push({p,n,hrs,seen});}
 let cut=1023,acc=0;while(cut>0&&(acc+=hist[cut])<off+limit)cut--;
 const ord=[];S.forEach((s,si)=>{let v=-1;while((v=s.seen.indexOf(1,v+1))>=0)if(s.hrs[v]>=cut)ord.push([s.hrs[v],si,v])});ord.sort((a,b)=>b[0]-a[0]||a[1]-b[1]||a[2]-b[2]);
 const files=new Map(),out=[];
 for(let i=off;i<ord.length&&out.length<limit;i++){const [,s,v]=ord[i],f=`r/${states[s]}/${Math.floor(v/CH)}.bin`;if(!files.has(f)){if(files.size>=15)break;files.set(f,rd(f))}const a=files.get(f),n=new Uint32Array(a,0,1)[0],O=new Uint32Array(a,4,n+1),x=v%CH;out.push(JSON.parse(D.decode(new Uint8Array(a,8+4*n+O[x],O[x+1]-O[x]))))}
 return {m,out,rows:files.size};}
const Q={worst:{titles:['store manager','sales associate','sales manager','assistant manager','customer service representative','warehouse associate'],states:['CA','TX','REMOTE'],days:30},
 singles:{titles:['manager','sales','associate','engineer','nurse','assistant'],states:['CA','TX','FL'],days:30},
 near:{titles:['forklift operator','warehouse associate','material handler'],states:['OH'],near:'columbus',days:14},
 thin:{titles:['graphic designer','visual designer','production artist'],states:['IL','REMOTE'],days:14}};
const name=process.argv[3],x=Q[name];const cpu0=process.cpuUsage(),t0=performance.now();const r=q(x);const cold=performance.now()-t0-io;const ioc=io,rc=reads;
const w=[];for(let i=0;i<30;i++){io=0;const t=performance.now();q(x);w.push(performance.now()-t-io)}w.sort((a,b)=>a-b);
console.log(name,{matches:r.m,returned:r.out.length,rowFiles:r.rows,reads:rc,coldMs:+cold.toFixed(1),warmP50:+w[15].toFixed(1),warmMax:+w[29].toFixed(1)});
if(process.argv[4])console.log(r.out.slice(0,6).map(j=>j.slice(0,3).join(' | ')).join('\n'));
