"""Verifies the auth UI using the actual APK's HTML/JS/CSS in a mobile Chromium viewport.
Network is intercepted; no test or real credentials leave the browser. Not a WebView/emulator run.
"""
import json
import mimetypes
import sys
import time
from io import BytesIO
from pathlib import Path
from urllib.parse import urlparse
from zipfile import ZipFile
from PIL import Image, ImageChops, ImageDraw
from playwright.sync_api import sync_playwright

apk = Path(sys.argv[1])
ref = Path(sys.argv[2])
out = Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)
prefix = '/android-pilot/'
expected = 'staging.tidingm.ru'
policy = (
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "font-src 'self'; img-src 'self' blob: data:; connect-src 'self' wss://staging.tidingm.ru; "
    "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'"
)
with ZipFile(apk) as assets, ZipFile(ref) as designs, sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=__import__('os').environ.get('CHROMIUM_BIN'), args=['--no-sandbox'])
    context = browser.new_context(
        viewport={'width': 360, 'height': 752},
        device_scale_factor=1, is_mobile=True, has_touch=True, service_workers='block',
    )
    me = {'id':'10000000-0000-4000-8000-000000000001','username':'User','created_at':'2026-11-25T10:00:00Z'}
    peer = {'id':'10000000-0000-4000-8000-000000000002','username':'Caesar_1','created_at':'2026-11-25T10:00:00Z'}
    chat = '20000000-0000-4000-8000-000000000001'
    message = {'id':'30000000-0000-4000-8000-000000000001','chat_id':chat,'seq':1,'sender_id':peer['id'],'body':'Проверка из APK','created_at':'2026-11-25T11:00:00Z'}
    file_id = '50000000-0000-4000-8000-000000000001'
    data = b'Tiding authorized attachment fixture' * 1800
    message['attachments'] = [{'id': file_id, 'file_name': 'fixture.txt', 'media_type': 'text/plain', 'size_bytes': len(data)}]
    replies = {
        '/auth/refresh': {'token_type':'Bearer','access_token':'synthetic-test-only','expires_in':900},
        '/me': me,
        '/contacts': {'contacts':[peer]},
        '/chats': {'chats':[{'id':chat,'type':'personal','created_at':me['created_at'],'members':[me,peer],'last_message':message,'unread_count':0}]},
        '/later': {'server_time':'2026-11-26T14:00:00Z','entries':[
            {'id':'40000000-0000-4000-8000-000000000001','status':'due','message':message,'due_at':'2026-11-26T13:00:00Z','created_at':me['created_at'],'updated_at':me['created_at']}]},
        '/chats/'+chat+'/messages': {'messages':[message],'next_before_seq':None,'next_after_seq':None,'has_more_before':False,'has_more_after':False},
        '/chats/'+chat+'/receipts': {'chat_id':chat,'members':[]}
    }
    api = []
    def route_handler(route):
        req = route.request
        url = urlparse(req.url)
        path = url.path
        if url.hostname != expected or url.scheme != 'https':
            return route.abort()
        if path == f'/chats/{chat}/attachments/{file_id}':
            assert req.headers.get('authorization') == 'Bearer synthetic-test-only'
            return route.fulfill(content_type='text/plain', body=data)
        if path in replies:
            api.append((req.method,path))
            return route.fulfill(json=replies[path])
        if path != prefix[:-1] and not path.startswith(prefix):
            return route.fulfill(status=404,json={'code':'not_found','message':'Fixture has no route'})
        relative = "" if path == prefix[:-1] else path.removeprefix(prefix)
        if not relative.startswith('assets/'):
            return route.fulfill(content_type='text/html', body=assets.read('assets/tiding/index.html'),
                headers={'Content-Security-Policy':policy,'X-Content-Type-Options':'nosniff'})
        mime = mimetypes.guess_type(relative)[0]
        if relative.endswith('.js'):
            mime = 'application/javascript'
        return route.fulfill(content_type=mime, body=assets.read('assets/tiding/' + relative))
    context.route_web_socket('wss://staging.tidingm.ru/ws', lambda ws: None)
    context.route('**/*', route_handler)
    page = context.new_page()
    page_errors = []
    page.on('pageerror', lambda e: page_errors.append(str(e)))
    views = [
        ('', 'Чаты', 'heading', 'chat-list'),
        ('contacts', 'Контакты', 'heading', 'contacts'),
        ('later', 'Требует внимания', 'heading', 'later'),
        ('profile', 'Профиль', 'heading', 'profile'),
        ('chats/'+chat, 'Caesar_1', 'heading', 'chat-thread'),
    ]
    def await_save():
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if page.evaluate("window.androidSmoke.received === 'save'"):
                return
            time.sleep(.05)
        raise AssertionError("Android save message not received")

    for suffix,title,role,name in views:
        page.goto('https://' + expected + prefix + suffix, wait_until='domcontentloaded',timeout=6500)
        page.get_by_role(role,name=title,exact=True).wait_for(timeout=10000)
        page.evaluate("document.fonts.ready")
        if name == 'chat-thread':
            page.get_by_test_id('chat-thread-scroll').get_by_text(message['body'],exact=True).wait_for(timeout=5000)
        page.screenshot(path=str(out / f'fixture-{name}.png'))
        if name == 'later':
            hd = page.locator('[data-slot=android-later-header]')
            assert hd.bounding_box()['height'] == 129
            assert hd.evaluate("el => getComputedStyle(el).borderBottomColor") == 'rgb(240, 243, 247)'
            assert hd.locator('p').evaluate("el => getComputedStyle(el).color") == 'rgb(148, 163, 184)'
            mock = min(y for y in range(120, 134) if Image.open(BytesIO(designs.read('Android  Important empty.png'))).convert('RGB').getpixel((180, y+24)) == (240,243,247))
            assert mock == 127
            page.get_by_role('button', name='Пора вернуться').click()
            page.get_by_role('button', name='Перенести').click()
            page.get_by_role('dialog', name='Перенести напоминание').wait_for()
            hit = page.evaluate("!window.dispatchEvent(new Event('tiding.android-back.v1',{cancelable:true}))")
            assert hit
            page.get_by_role('dialog', name='Перенести напоминание').wait_for(state='hidden')
        if name == 'profile':
            page.get_by_role('button', name='Выйти', exact=True).click()
            alert = page.get_by_role('alertdialog', name='Выйти из аккаунта')
            alert.wait_for()
            hit = page.evaluate("!window.dispatchEvent(new Event('tiding.android-back.v1',{cancelable:true}))")
            assert hit
            alert.wait_for(state='hidden')
            page.get_by_role('link', name='Чаты', exact=True).click()
            page.wait_for_url('https://' + expected + prefix)
            page.reload(wait_until='domcontentloaded')
            page.get_by_role('heading', name='Чаты', exact=True).wait_for()
        if name == 'chat-thread':
            here = page.url
            page.get_by_role('button', name='Прикрепить',exact=True).click()
            pop = page.get_by_label('Тип вложения')
            pop.wait_for()
            hit = page.evaluate("!window.dispatchEvent(new Event('tiding.android-back.v1',{cancelable:true}))")
            assert hit and page.url == here
            pop.wait_for(state='hidden')
            page.get_by_role('button', name='Поиск по сообщениям').click()
            hit = page.evaluate("!window.dispatchEvent(new Event('tiding.android-back.v1',{cancelable:true}))")
            assert hit and page.url == here
            page.get_by_role('button', name='Поиск по сообщениям').wait_for()
            assert not page.evaluate("!window.dispatchEvent(new Event('tiding.android-back.v1',{cancelable:true}))")
            # Substitute a local native port; the real bridge and SAF require Android instrumentation.
            page.evaluate("""() => {
                const {port1,port2} = new MessageChannel();
                window.androidSmoke = {frames:[], body:'', nextState:'ok'};
                port1.onmessage = ({data}) => {
                    const {id, action, bytes, ...rest} = JSON.parse(data);
                    window.androidSmoke.frames.push({action, ...rest});
                    if (bytes) window.androidSmoke.body += atob(bytes);
                    window.androidSmoke.received = action;
                    const status = action === 'save' ? window.androidSmoke.nextState : 'ok';
                    port1.postMessage(JSON.stringify({id, status}));
                };
                window.dispatchEvent(new MessageEvent('message', {data:'tiding.android-port.v1', ports:[port2]}));
            }""")
            page.get_by_role('button', name='Скачать: fixture.txt').click()
            await_save()
            receipt = page.evaluate("window.androidSmoke")
            assert receipt['body'].encode() == data
            assert receipt['frames'] == [
                {'action':'begin','name':'fixture.txt','mime':'text/plain','size':len(data)},
                {'action':'chunk'}, {'action':'chunk'}, {'action':'save'},
            ], receipt['frames']
            assert 'synthetic-test-only' not in json.dumps(receipt)
            page.get_by_role('button', name='Скачать: fixture.txt').wait_for()
            page.evaluate("window.androidSmoke.received = ''; window.androidSmoke.nextState='cancelled'")
            page.get_by_role('button', name='Скачать: fixture.txt').click()
            await_save()
            page.get_by_role('button', name='Скачать: fixture.txt').wait_for()
            assert not page.get_by_role('button', name='Повторить скачивание: fixture.txt').count()
            page.get_by_role('link', name='К списку чатов').click()
            page.wait_for_url('https://' + expected + prefix)
            page.goto('https://' + expected + prefix[:-1], wait_until='domcontentloaded')
            page.wait_for_url('https://' + expected + prefix)
            page.get_by_role('heading', name='Чаты', exact=True).wait_for()
    assert not page_errors, page_errors
    print(json.dumps({'screens':[v[3] for v in views],'mocked_api':api,'page_errors':page_errors},indent=2,ensure_ascii=False))
