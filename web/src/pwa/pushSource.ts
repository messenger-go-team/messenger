/** No provider-provided text, icons or target URL are ever displayed/opened. */
export const pushSource = String.raw`
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function pushTarget(data){
  if (!data || !['later', 'message'].includes(data.type)) return null;
  const ids = [data.user_id, data.chat_id, data.message_id, data.event_id];
  if (!ids.every(id => typeof id === 'string' && UUID.test(id))) return null;
  return {type:data.type, user_id:data.user_id, chat_id:data.chat_id,
    message_id:data.message_id, event_id:data.event_id};
}

function pushOwner(){
  return new Promise((resolve,reject) => {
    const open = self.indexedDB.open('tiding-web-push-v1',1);
    open.onupgradeneeded = () => open.result.createObjectStore('device');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('device','readonly');
      const read = tx.objectStore('device').get('active');
      tx.oncomplete = () => { db.close(); resolve(read.result && read.result.owner); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

async function appWindows() {
  const tabs = await self.clients.matchAll({type:'window'});
  return tabs.filter(tab => tab.url.startsWith(self.registration.scope));
}

async function showPush(target) {
  if (await pushOwner() !== target.user_id) return;
  const tabs = await appWindows();
  // userVisibleOnly requires a visible notification. In a focused app the
  // tab already owns audio; do not make a second sound on this installation.
  const focused = tabs.some(tab => tab.focused && tab.visibilityState === 'visible');
  await self.registration.showNotification('Tiding', {
    body: target.type === 'later' ? 'Пора вернуться к сообщению' : 'Новое сообщение',
    tag: 'tiding:' + target.event_id,
    icon: new URL('icons/icon-192.png', self.registration.scope).href,
    data: target,
    ...(focused ? {silent:true} : {})
  });
}

self.addEventListener('push', event => {
  let target;
  try { target = pushTarget(event.data.json()); } catch { return; }
  if (target) event.waitUntil(showPush(target));
});

async function openPush(target){
  if (await pushOwner() !== target.user_id) return;
  const tabs = await appWindows();
  const tab = tabs.find(item => item.focused) || tabs[0];
  const hash = '#notification/' + [target.type,target.user_id,target.chat_id,target.message_id].join('/');
  if (tab) {
    await tab.focus();
    tab.postMessage({type:'tiding:open-notification',hash});
    return;
  }
  // Fragment stays local to the browser. The app verifies the current owner
  // before requesting a chat or rendering the message context.
  await self.clients.openWindow(new URL(hash, self.registration.scope).href);
}

self.addEventListener('notificationclick',event => {
  event.notification.close();
  const target = pushTarget(event.notification.data);
  if (target) event.waitUntil(openPush(target));
});
`
