/* LOCAPA: a chat line came while you were away. The push itself is empty; the words stay on the site */
self.addEventListener('push',e=>e.waitUntil(self.registration.showNotification('LOCAPA',{body:'You have a new message',tag:'chat',icon:'/lcp.svg',data:'/chat'})));
self.addEventListener('notificationclick',e=>{e.notification.close();e.waitUntil(clients.matchAll({type:'window'}).then(all=>{const c=all.find(x=>new URL(x.url).pathname==='/chat');return c?c.focus():clients.openWindow('/chat')}))});
