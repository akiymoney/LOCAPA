'use strict';
/* LOCAPA: getting a photo ready and sending it. The Sell page and Capa share it */
const sheet=(w,h)=>make('canvas',{width:Math.max(1,Math.round(w)),height:Math.max(1,Math.round(h))});
function size(i,side){const w=i.naturalWidth||i.width,h=i.naturalHeight||i.height,s=Math.min(1,side/Math.max(w,h)),c=sheet(w*s,h*s),x=c.getContext('2d');x.imageSmoothingQuality='high';x.drawImage(i,0,0,c.width,c.height);return c}
async function jpeg(c,most){let q=.8,d;do{d=await new Promise(f=>c.toBlob(f,'image/jpeg',q));if(!d)throw 0;q-=.1}while(d.size>most*1024&&q>.3);return d}
async function both(c){const small=await jpeg(size(c,377),55);return{big:await jpeg(size(c,987),377),small,see:URL.createObjectURL(small)}}
const picture=async b=>{const u=URL.createObjectURL(b),i=new Image();try{i.src=u;await i.decode();return i}finally{URL.revokeObjectURL(u)}};

/* the studio: Cloudflare takes the background away and never touches the part. Here the part goes in the middle of a white
   square of 987, filling 89% of it, all of it equally brighter, with a shadow where it stands. Gives nothing if the cut looks wrong */
async function studio(c){const r=await fetch('/api/sell/studio',{method:'POST',headers:{'Content-Type':'image/jpeg'},body:await jpeg(c,987)});if(!r.ok)return;
 const cut=size(await picture(await r.blob()),1597),w=cut.width,h=cut.height,x=cut.getContext('2d'),all=x.getImageData(0,0,w,h),d=all.data,X=new Uint32Array(w),Y=new Uint32Array(h),low=new Int32Array(w).fill(-1),H=new Uint32Array(256);let n=0;
 for(let y=0,k=0;y<h;y++)for(let i=0;i<w;i++,k+=4)if(d[k+3]>144){X[i]++;Y[y]++;low[i]=y;H[Math.max(d[k],d[k+1],d[k+2])]++;n++}
 if(n<w*h*.01||n>w*h*.89)return;
 const ends=A=>{let p=0,q=A.length-1;while(p<q&&A[p]<4)p++;while(q>p&&A[q]<4)q--;return[p,q+1]},[l,e]=ends(X),[t,b]=ends(Y);
 let top=255,s=0;while(top>89&&(s+=H[top])<n*.01)top--;const L=Uint8ClampedArray.from({length:256},(_,v)=>255*Math.min(1,v/top)**.89);for(let k=0;k<d.length;k+=4){d[k]=L[d[k]];d[k+1]=L[d[k+1]];d[k+2]=L[d[k+2]]}x.putImageData(all,0,0);
 const N=987,k=N*.89/Math.max(e-l,b-t),o=sheet(N,N),g=o.getContext('2d'),ox=N/2-(l+e)/2*k,oy=N/2-(t+b)/2*k;g.fillStyle='#fff';g.fillRect(0,0,N,N);
 /* the shadow follows the lower edge only, so the part stands and does not float: one dark and close, one wide and faint */
 for(const [blur,down,thick,dark] of [[13,3,8,.55],[55,13,34,.34]]){g.save();g.shadowColor='rgba(34,34,34,'+dark+')';g.shadowBlur=blur;g.shadowOffsetX=N*2;g.shadowOffsetY=down;g.beginPath();let on=false;
  for(let i=l;i<e;i+=3){if(low[i]<t+(b-t)*.34)continue;const px=ox+i*k-N*2,py=oy+low[i]*k-thick/2;on?g.lineTo(px,py):g.moveTo(px,py);on=true}g.lineWidth=thick;g.lineCap=g.lineJoin='round';g.stroke();g.restore()}
 g.imageSmoothingQuality='high';g.drawImage(cut,ox,oy,w*k,h*k);return both(o)}

/* one photo: the original at once, and a clean one when the studio is done. tell() runs when it is */
let line=Promise.resolve();
async function photo(f,tell){const i=size(await picture(f),1597),c=sheet(i.width,i.height),x=c.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,c.width,c.height);x.drawImage(i,0,0);
 const p={own:await both(c),use:'own',busy:true};
 p.work=line=line.then(()=>!p.gone&&studio(c)).catch(()=>{}).then(got=>{p.busy=false;c.width=1;if(got){p.studio=got;p.use='studio'}if(!p.gone)tell(p)});return p}
/* photos go up one at a time. One that is up stays up, so trying again only sends the rest. ask() is the page's own */
async function sendPhoto(p){const f=new FormData(),v=p[p.use];f.append('big',v.big,'big.jpg');f.append('small',v.small,'small.jpg');p.id=(await ask('photo',f)).id}
