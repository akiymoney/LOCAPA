'use strict';
/* LOCAPA: a photo over the whole screen. Swipe for the next one, pinch or double tap to come closer. The phone's back button closes it */
function view(all,n,title,done){
 const d=document.createElement('dialog'),mk=(t,c,x)=>{const e=document.createElement(t);e.className=c;if(x)e.textContent=x;return e},im=mk('img',''),at=mk('span','v-at'),x=mk('button','v-x','×'),q=mk('button','v-go','‹'),w=mk('button','v-go v-next','›');
 d.className='view';d.setAttribute('aria-label','Photos');im.draggable=false;x.type=q.type=w.type='button';x.setAttribute('aria-label','Close');q.setAttribute('aria-label','Photo before');w.setAttribute('aria-label','Next photo');d.append(im,at,q,w,x);document.body.append(d);
 let k=1,X=0,Y=0,on=new Map(),from=null,last=0,swipe=0;
 const put=slow=>{im.style.transition=slow?'transform .2s':'none';im.style.transform='translate('+(X+swipe)+'px,'+Y+'px) scale('+k+')';im.style.cursor=k>1?'grab':'zoom-in'};
 const hold=()=>{k=Math.min(5,Math.max(1,k));const mx=Math.max(0,(im.offsetWidth*k-innerWidth)/2),my=Math.max(0,(im.offsetHeight*k-innerHeight)/2);X=Math.min(mx,Math.max(-mx,X));Y=Math.min(my,Math.max(-my,Y))};
 /* closer, around the point under the finger */
 const zoom=(to,cx,cy,slow)=>{to=Math.min(5,Math.max(1,to));const px=cx-innerWidth/2,py=cy-innerHeight/2;X=px-(px-X)*to/k;Y=py-(py-Y)*to/k;k=to;hold();put(slow)};
 const show=i=>{n=i;k=1;X=Y=swipe=0;im.src=all[n];im.alt=title+', photo '+(n+1);at.textContent=n+1+' / '+all.length;at.hidden=all.length<2;q.hidden=!n;w.hidden=n===all.length-1;put()},turn=s=>{if(all[n+s])show(n+s);else{swipe=0;put(true)}};
 const mid=()=>{const p=[...on.values()];return p.length>1?{x:(p[0].x+p[1].x)/2,y:(p[0].y+p[1].y)/2,d:Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y)}:{x:p[0].x,y:p[0].y,d:0}};
 d.onpointerdown=e=>{if(e.target.tagName==='BUTTON')return;on.set(e.pointerId,{x:e.clientX,y:e.clientY});d.setPointerCapture(e.pointerId);from={...mid(),moved:on.size>1}};
 d.onpointermove=e=>{if(!on.has(e.pointerId))return;on.set(e.pointerId,{x:e.clientX,y:e.clientY});const m=mid(),dx=m.x-from.x,dy=m.y-from.y;
  if(!from.moved&&Math.hypot(dx,dy)<5)return;from.moved=true;
  if(on.size>1){X+=dx;Y+=dy;zoom(k*m.d/from.d,m.x,m.y)}else if(k>1){X+=dx;Y+=dy;hold();put()}else{swipe+=dx;put()}Object.assign(from,m)};
 d.onpointerup=d.onpointercancel=e=>{if(!on.delete(e.pointerId))return;if(on.size){Object.assign(from,mid());return}
  if(swipe){const s=swipe;Math.abs(s)>55?turn(s<0?1:-1):(swipe=0,put(true));return}
  if(!from.moved&&e.type==='pointerup'){if(e.timeStamp-last<300){zoom(k>1?1:3,e.clientX,e.clientY,true);last=0}else last=e.timeStamp}};
 d.onwheel=e=>{e.preventDefault();zoom(k*Math.exp(-e.deltaY/377),e.clientX,e.clientY)};
 d.onkeydown=e=>{if(e.key==='ArrowRight')turn(1);if(e.key==='ArrowLeft')turn(-1)};q.onclick=()=>turn(-1);w.onclick=()=>turn(1);
 const shut=()=>{removeEventListener('popstate',shut);d.close();d.remove();if(done)done(n)};x.onclick=()=>history.back();d.oncancel=e=>{e.preventDefault();history.back()};
 history.pushState({...history.state,view:1},'');addEventListener('popstate',shut);show(n);d.showModal()}
