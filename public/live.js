'use strict';
/* LOCAPA live: an open line to the site while this page is in front of you. It is what lights the lamp on the other side, and it brings new chat lines at once.
   hear gets what comes over it. ask is the backup: some networks do not let the line open, and then the page asks every 21 seconds while it is in front of you */
function live(q,hear,ask){let s=null,t,back=0,tries=0,stop=false;
 const check=()=>{if(!stop&&!document.hidden)ask()};
 const up=()=>{if(stop||s||document.hidden)return;const w=s=new WebSocket(location.origin.replace(/^http/,'ws')+'/api/live'+q);let quiet=0,beat,was=false;
  w.onopen=()=>{was=true;tries=0;clearInterval(back);back=0;beat=setInterval(()=>{if(quiet++>1)w.close();else w.send('ping')},34e3);hear({t:'open'})};
  w.onmessage=e=>{quiet=0;if(e.data!=='pong')hear(JSON.parse(e.data))};
  w.onclose=()=>{clearInterval(beat);if(s===w)s=null;if(stop)return;if(was)hear({t:'shut'});if(!back){back=setInterval(check,21e3);if(!was)check()}clearTimeout(t);if(tries<8)t=setTimeout(up,1e3*2**tries++)}};
 /* away: the page is behind something else for 21 seconds */
 const look=()=>{clearTimeout(t);if(document.hidden)t=setTimeout(()=>s&&s.close(),21e3);else{tries=0;up();if(back)check()}};
 document.addEventListener('visibilitychange',look);up();
 return()=>{stop=true;clearTimeout(t);clearInterval(back);document.removeEventListener('visibilitychange',look);if(s)s.close()}}

/* "chats" in the menu, for anyone who has one and for every seller, with the number of new lines */
async function chatMenu(){let on;try{on=localStorage.chats}catch(e){}if(!on)return;
 const g=await fetch('/api/chats/new',{cache:'no-store'}).then(r=>r.ok?r.json():null).catch(()=>null);if(!g)return;if(!g.any){localStorage.removeItem('chats');return}
 const a=document.createElement('a'),b=document.createElement('b');let n=g.n;a.href='/chat';a.append('chats',b);const show=()=>{b.textContent=n||'';b.hidden=!n};show();document.querySelector('.nav').prepend(a);
 live('',m=>{if(m.t==='line'&&!m.mine){n++;show()}},()=>fetch('/api/chats/new',{cache:'no-store'}).then(r=>r.json()).then(g=>{if(g.n>=0){n=g.n;show()}}).catch(()=>{}))}
