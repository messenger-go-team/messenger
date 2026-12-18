import { PWA_PRIMARY_ICON } from './assets.ts'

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
    open.onblocked = () => reject(new Error('Push storage blocked'));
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

function showGenericPush(){
  // userVisibleOnly requires visible UI even for a queued packet we can no
  // longer attribute to this login. No account data, navigation or alert sound.
  return self.registration.showNotification('Tiding', {
    body: 'Уведомление недоступно',
    tag: 'tiding:unavailable',
    silent:true
  });
}

async function showPush(target) {
  async function display(){
    if (!target || await pushOwner().catch(() => undefined) !== target.user_id)
      return showGenericPush();
    const tabs = await appWindows().catch(() => []);
    // The local binding can change while enumerating tabs, including in browsers
    // without Web Locks. Do not retain account-specific data past that boundary.
    if (await pushOwner().catch(() => undefined) !== target.user_id)
      return showGenericPush();
    const focused = tabs.some(tab => tab.focused && tab.visibilityState === 'visible');
    await self.registration.showNotification('Tiding', {
      body: target.type === 'later' ? 'Пора вернуться к сообщению' : 'Новое сообщение',
      tag: 'tiding:' + target.event_id,
      icon: new URL(${JSON.stringify(PWA_PRIMARY_ICON)}, self.registration.scope).href,
      data: target,
      ...(focused ? {silent:true} : {})
    });
  }
  // Serialize against deleting the binding and closing existing notices on
  // logout wherever the browser supports cross-context Web Locks.
  if (self.navigator?.locks) return self.navigator.locks.request('tiding-web-push-v1', display);
  return display();
}

self.addEventListener('push', event => {
  let target = null;
  try { target = pushTarget(event.data.json()); } catch {}
  event.waitUntil(showPush(target));
});

function offerToReadyTab(tab, hash){
  if (typeof self.MessageChannel !== 'function' || typeof tab.postMessage !== 'function')
    return Promise.resolve(false);
  return new Promise(resolve => {
    const channel = new self.MessageChannel();
    const expiresAt = Date.now() + 250;
    const finish = (accepted) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(accepted);
    };
    const timer = setTimeout(() => finish(false), 275);
    channel.port1.onmessage = event => finish(event.data === 'tiding:notification-opened');
    try {
      tab.postMessage({type:'tiding:open-notification',hash,expiresAt}, [channel.port2]);
    } catch {
      channel.port2.close();
      finish(false);
    }
  });
}

async function openPush(target){
  const ownsNotification = async () => await pushOwner().catch(() => undefined) === target.user_id;
  if (!await ownsNotification()) return;
  const tabs = await appWindows().catch(() => []);
  if (!await ownsNotification()) return;
  const tab = tabs.find(item => item.focused) || tabs[0];
  const destination = new URL(self.registration.scope);
  // A fixed query distinguishes launch from the app's plain root. IDs stay
  // in the fragment and survive first load, auth bootstrap and app upgrades.
  destination.searchParams.set('notification','1');
  destination.hash = 'notification/' + [target.type,target.user_id,target.chat_id,target.message_id].join('/');
  // A ready app handles the click without a reload. Old bundles, login
  // bootstrap and discarded tabs do not ACK, so they get the durable URL.
  if (tab) {
    const accepted = await offerToReadyTab(tab, destination.hash);
    // Logout or an account switch may have happened while waiting for ACK.
    if (!await ownsNotification()) return;
    if (accepted) {
      try { await tab.focus(); } catch {}
      return;
    }
  }
  if (tab && typeof tab.navigate === 'function') {
    const current = new URL(tab.url);
    if (current.pathname !== destination.pathname || current.search !== destination.search) {
      let navigated;
      try { navigated = await tab.navigate(destination.href); } catch {}
      if (!await ownsNotification()) return;
      if (navigated) {
        try { await navigated.focus(); } catch {}
        return;
      }
    }
  }
  await self.clients.openWindow(destination.href);
}

self.addEventListener('notificationclick',event => {
  event.notification.close();
  const target = pushTarget(event.notification.data);
  if (target) event.waitUntil(openPush(target));
});
`
