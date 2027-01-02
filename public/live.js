'use strict';
/* LOCAPA live: an open line to the site while this page is in front of you. It is what lights the lamp on the other side, and it brings new chat lines at once */
function live(q,hear){let s=null,t,tries=0,stop=false;
 const up=()=>{if(stop||s||document.hidden)return;const w=s=new WebSocket(location.origin.replace(/^http/,'ws')+'/api/live'+q);let quiet=0,beat;
  w.onopen=()=>{tries=0;beat=setInterval(()=>{if(quiet++>1)w.close();else w.send('ping')},34e3);hear({t:'open'})};
  w.onmessage=e=>{quiet=0;if(e.data!=='pong')hear(JSON.parse(e.data))};
  w.onclose=()=>{clearInterval(beat);if(s===w)s=null;hear({t:'shut'});clearTimeout(t);if(tries<8)t=setTimeout(up,1e3*2**tries++)}};
 /* away: the page is behind something else for 21 seconds */
 const look=()=>{clearTimeout(t);if(document.hidden)t=setTimeout(()=>s&&s.close(),21e3);else{tries=0;up()}};
 document.addEventListener('visibilitychange',look);up();
 return()=>{stop=true;clearTimeout(t);document.removeEventListener('visibilitychange',look);if(s)s.close()}}

/* "chats" in the menu, for anyone who has one and for every seller, with the number of new lines */
async function chatMenu(){let on;try{on=localStorage.chats}catch(e){}if(!on)return;
 const g=await fetch('/api/chats/new',{cache:'no-store'}).then(r=>r.ok?r.json():null).catch(()=>null);if(!g)return;if(!g.any){localStorage.removeItem('chats');return}
 const a=document.createElement('a'),b=document.createElement('b');let n=g.n;a.href='/chat';a.append('chats',b);const show=()=>{b.textContent=n||'';b.hidden=!n};show();document.querySelector('.nav').prepend(a);
 live('',m=>{if(m.t==='line'&&!m.mine){n++;show()}})}
