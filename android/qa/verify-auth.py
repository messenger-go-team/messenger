"""Verifies the auth UI using the actual APK's HTML/JS/CSS in a mobile Chromium viewport.
Network is intercepted; no test or real credentials leave the browser. Not a WebView/emulator run.
"""
import json
import mimetypes
import sys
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
    writes = []
    def route_handler(route):
        req = route.request
        url = urlparse(req.url)
        path = url.path
        if url.hostname != expected or url.scheme != 'https':
            return route.abort()
        if path.startswith('/auth/'):
            writes.append((req.method, path))
            return route.fulfill(status=401, json={'code':'unauthorized', 'message':'No test session'})
        if not path.startswith(prefix):
            return route.abort()
        relative = path.removeprefix(prefix)
        if not relative.startswith('assets/'):
            return route.fulfill(
                content_type='text/html', body=assets.read('assets/tiding/index.html'),
                headers={'Content-Security-Policy':policy,'X-Content-Type-Options':'nosniff'},
            )
        mime = mimetypes.guess_type(relative)[0]
        if relative.endswith('.js'):
            mime = 'application/javascript'
        return route.fulfill(content_type=mime, body=assets.read('assets/tiding/' + relative))
    context.route('**/*', route_handler)
    page = context.new_page()
    page_errors = []
    page.on('pageerror', lambda e: page_errors.append(str(e)))
    metrics = {}
    view = [
        ('login', 'Вход', 'Android OAuth.png', ['username','password']),
        ('register', 'Регистрация', 'Android registration.png', ['username','password','passwordConfirm'])
    ]
    page.goto('https://' + expected + prefix, wait_until='domcontentloaded')
    for key, title, screen, expected_inputs in view:
        if key == 'register':
            page.get_by_role('link', name='Зарегистрироваться').click()
        page.get_by_role('heading', name=title, exact=True).wait_for(timeout=15000)
        page.evaluate("document.fonts.ready")
        assert page.locator('input').evaluate_all('(e) => e.filter(i => i.type !== "checkbox").map(i => i.name)') == expected_inputs
        bounds = page.locator('[data-slot="auth-card"],[data-slot="auth-card"] input,[data-slot="auth-card"] button[type="submit"],[data-slot="auth-card"] a.inline-flex').evaluate_all(
            '(a)=>a.map(e=>{let b=e.getBoundingClientRect();return [e.tagName,e.name||e.innerText, Math.round(b.x),Math.round(b.y),Math.round(b.width),Math.round(b.height)]})'
        )
        assert all(w == 288 and h == 44 for tag,name,x,y,w,h in bounds if tag != 'SECTION' and w > 1), bounds
        actions = page.locator('[data-slot="auth-card"] button[type="submit"],[data-slot="android-login-actions"] > a').evaluate_all(
            '(e)=>e.map(el=>{ const s=getComputedStyle(el); return [s.borderTopLeftRadius,s.fontWeight]; })'
        )
        assert all(r == '8px' and w == '400' for r,w in actions), actions
        metrics[key] = {'bounds': bounds, 'actions_radius_weight': actions}
        page.screenshot(path=str(out / f'candidate-{key}.png'))
        design = Image.open(BytesIO(designs.read(screen))).convert('RGB').crop((0,24,360,776))
        # The reference's camera cutout touches its first 12 content rows.
        ImageDraw.Draw(design).rectangle((0,0,359,11),fill=(248,250,252))
        candidate = Image.open(out / f'candidate-{key}.png').convert('RGB')
        im = Image.new('RGB',(740,787),'white')
        im.paste(design, (0,35)); im.paste(candidate,(380,35))
        d = ImageDraw.Draw(im); d.text((12,10),'Android design (content)',fill='black')
        d.text((392,10),'APK assets / mobile Chromium',fill='black')
        im.save(out/f'comparison-{key}.png')
    assert all(path=='/auth/refresh' for method,path in writes), writes
    assert not page_errors, page_errors
    print(json.dumps({'screens':metrics,'mocked_requests':writes,'page_errors':page_errors},indent=2,ensure_ascii=False))
