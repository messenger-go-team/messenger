"""Measure four title positions in the signed APK and check normal web is unchanged.

Arguments: baseline Android dist or APK, candidate APK, baseline web dist, candidate web
dist, android.zip, output directory. Set CHROMIUM_BIN for a local executable.
All auth/API and WS traffic is synthetic. No real device or emulator is involved.
"""
from argparse import ArgumentParser
from contextlib import ExitStack
from io import BytesIO
import json
import mimetypes
import os
from pathlib import Path
from urllib.parse import urlparse
from zipfile import ZipFile

from PIL import Image, ImageChops, ImageDraw
from playwright.sync_api import sync_playwright


SCREENS = (
    ('', 'Чаты', 'chat-list', 'Android chat not selected.png'),
    ('contacts', 'Контакты', 'contacts', 'Android  contact empty.png'),
    ('profile', 'Профиль', 'profile', 'Android  profile.png'),
    ('later', 'Требует внимания', 'later', 'Android  Important empty.png'),
)
VIEWPORTS = ((360, 752, 1), (580, 752, 1), (600, 1018, 1.5), (768, 400, 1), (1024, 600, 1), (1440, 752, 1))
ORIGIN = 'https://staging.tidingm.ru'
USER = {
    'id': '10000000-0000-4000-8000-000000000001',
    'username': 'Synthetic_user',
    'created_at': '2026-11-25T10:00:00Z',
}
REPLIES = {
    '/auth/refresh': {'token_type': 'Bearer', 'access_token': 'fixture-only', 'expires_in': 900},
    '/me': USER,
    '/contacts': {'contacts': []},
    '/chats': {'chats': []},
    '/later': {'server_time': '2026-11-26T14:00:00Z', 'entries': []},
}
POLICY = (
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "font-src 'self'; img-src 'self' blob: data:; connect-src 'self' wss://staging.tidingm.ru; "
    "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'"
)


def dark_bounds(image, left, right, top=13, bottom=119):
    image = image.convert('RGB')
    pixels = image.load()
    points = [
        (x, y)
        for y in range(top, bottom)
        for x in range(left, min(right, image.width))
        if max(pixels[x, y]) <= 110
    ]
    assert points, (left, right, top, bottom)
    return [min(p[0] for p in points), min(p[1] for p in points),
            max(p[0] for p in points), max(p[1] for p in points)]


def capture(browser, read, prefix, width, height, dpr, android):
    context = browser.new_context(
        viewport={'width': width, 'height': height},
        device_scale_factor=dpr, is_mobile=True, has_touch=True, service_workers='block',
    )

    def route_handler(route):
        url = urlparse(route.request.url)
        path = url.path
        if url.scheme != 'https' or url.hostname != 'staging.tidingm.ru':
            return route.abort()
        if path in REPLIES:
            return route.fulfill(json=REPLIES[path])
        if path != prefix[:-1] and not path.startswith(prefix):
            return route.fulfill(status=404, json={'code': 'not_found', 'message': 'No fixture'})
        relative = path.removeprefix(prefix)
        if relative.startswith('assets/'):
            mime = 'application/javascript' if relative.endswith('.js') else mimetypes.guess_type(relative)[0]
            return route.fulfill(body=read(relative), content_type=mime)
        headers = {'Content-Security-Policy': POLICY} if android else {}
        return route.fulfill(body=read('index.html'), content_type='text/html', headers=headers)

    context.route_web_socket('wss://staging.tidingm.ru/ws', lambda ws: None)
    context.route('**/*', route_handler)
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    result = {}
    for route, label, slug, _ in SCREENS:
        page.goto(ORIGIN + prefix + route, wait_until='domcontentloaded', timeout=15000)
        title = page.get_by_role('heading', name=label, exact=True)
        title.wait_for(timeout=15000)
        page.evaluate('document.fonts.ready')
        assert page.locator('html').evaluate('el => el.hasAttribute("data-android-pilot")') == android
        image = Image.open(BytesIO(page.screenshot(
            clip={'x': 0, 'y': 0, 'width': width, 'height': 144}, animations='disabled', scale='css',
        )))
        bounds = title.bounding_box()
        left = round(bounds['x']) + 1
        style = title.evaluate("""el => {
            const s = getComputedStyle(el);
            return [s.fontFamily, s.fontSize, s.fontWeight, s.lineHeight, s.letterSpacing];
        }""")
        geometry = title.evaluate("""el => {
            const panel = el.closest('aside, section, main');
            const panelBox = panel.getBoundingClientRect();
            const r = document.createRange();
            r.selectNodeContents(el);
            const line = r.getBoundingClientRect();
            const search = panel.querySelector('input[role=searchbox]');
            const action = panel.querySelector('button[aria-label="Новый чат"]');
            const subtitle = el.parentElement.querySelector('p');
            const layout = node => {
                if (!node) return null;
                const b = node.getBoundingClientRect();
                return [b.x - panelBox.x, b.y - panelBox.y, b.width, b.height];
            };
            const ruleNode = el.dataset.slot === 'android-profile-title' ? el :
                search ? search.closest('[data-slot=android-section-search]') : el.parentElement;
            const borderWidth = ruleNode ? parseFloat(getComputedStyle(ruleNode).borderBottomWidth) : 0;
            return {
                title: [line.x - panelBox.x, line.y - panelBox.y],
                panelX: panelBox.x,
                search: layout(search), action: layout(action), subtitle: layout(subtitle),
                rule: borderWidth ? [ruleNode.getBoundingClientRect().bottom - panelBox.top - borderWidth, borderWidth] : null,
            };
        }""")
        result[slug] = {
            'box': bounds,
            'ink': dark_bounds(image, left, left + 194),
            'style': style,
            'geometry': geometry,
            'image': image,
        }
    assert not errors, errors
    context.close()
    return result


def compare_sheet(out, references, before, after, width):
    band = 148
    sheet = Image.new('RGB', (1104, 25 + band * len(SCREENS)), '#f1f5f9')
    draw = ImageDraw.Draw(sheet)
    labels = ('Android mock (360 px)', f'Before: 0.1.2 ({width} px)', f'After: 0.1.3 ({width} px)')
    for i, label in enumerate(labels):
        draw.text((i * 372 + 16, 8), label, fill='#0f172a')
    for row, (_, _, slug, _) in enumerate(SCREENS):
        strip = [(references[slug], 0)] + [
            (items[slug]['image'], round(items[slug]['geometry']['panelX'])) for items in (before, after)
        ]
        for col, (image, left) in enumerate(strip):
            sheet.paste(image.crop((left, 0, left + 360, 140)), (col * 372, 25 + band * row))
        guide = 25 + band * row + 139
        for col in range(3):
            draw.line((col * 372 + 16, guide, col * 372 + 16, guide + 5), fill='#0891b2', width=1)
    sheet.save(out / f'Tiding-Android-insets-{width}.png')


def main():
    parser = ArgumentParser(description=__doc__)
    for name in ('baseline_android', 'candidate_apk', 'baseline_web', 'candidate_web', 'designs', 'out'):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    records = {}
    with ExitStack() as stack:
        apk = stack.enter_context(ZipFile(args.candidate_apk))
        reference_apk = stack.enter_context(ZipFile(args.baseline_android)) if args.baseline_android.is_file() else None
        before_android = (
            (lambda p: reference_apk.read('assets/tiding/' + p)) if reference_apk else
            (lambda p: (args.baseline_android / p).read_bytes())
        )
        designs = stack.enter_context(ZipFile(args.designs))
        pw = stack.enter_context(sync_playwright())
        browser = pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_BIN'), args=['--no-sandbox'])
        references = {}
        for _, _, slug, source in SCREENS:
            original = Image.open(BytesIO(designs.read(source))).convert('RGB')
            assert original.size == (360, 800)
            ref = original.crop((0, 24, 360, 168))
            assert dark_bounds(ref, 14, 204)[1] == 42
            if slug in ('chat-list', 'contacts'):
                assert ref.getpixel((180, 76)) == (226, 232, 240)
                assert ref.getpixel((180, 119)) == (226, 232, 240)
                assert ref.getpixel((180, 131)) == (240, 243, 247)
            else:
                assert ref.getpixel((180, 127)) == (240, 243, 247)
            # The export's mock camera/status chrome extends into the first 12px.
            ImageDraw.Draw(ref).rectangle((0, 0, 359, 11), fill='white')
            references[slug] = ref
        for width, height, dpr in VIEWPORTS:
            before = capture(browser, before_android, '/android-pilot/', width, height, dpr, True)
            after = capture(browser, lambda p: apk.read('assets/tiding/' + p), '/android-pilot/', width, height, dpr, True)
            ordinary_before = capture(browser, lambda p: (args.baseline_web / p).read_bytes(), '/app/', width, height, dpr, False)
            ordinary_after = capture(browser, lambda p: (args.candidate_web / p).read_bytes(), '/app/', width, height, dpr, False)
            key = f'{width}x{height}@{dpr}'
            records[key] = {}
            for _, _, slug, _ in SCREENS:
                a = after[slug]
                assert abs(a['ink'][1] - 42) <= (0 if dpr == 1 else 1), (key, slug, a['ink'])
                assert a['style'][1:] == ['18px', '550', '24px', 'normal'], (width, slug, a['style'])
                assert 'Inter Variable' in a['style'][0], (width, slug, a['style'])
                assert ordinary_before[slug]['box'] == ordinary_after[slug]['box']
                diff = ImageChops.difference(
                    ordinary_before[slug]['image'].convert('RGB'),
                    ordinary_after[slug]['image'].convert('RGB'),
                )
                assert diff.getbbox() is None, (width, slug, diff.getbbox())
                g = a['geometry']
                assert g['title'][0] == 16, (key, slug, g)
                assert g['title'][1] == after['chat-list']['geometry']['title'][1], (key, slug, g)
                if slug in ('chat-list', 'contacts'):
                    assert g['search'][:2] == [16, 76] and g['search'][3] == 44, (key, slug, g)
                    assert g['rule'] == [131, 1 if slug == 'chat-list' else 2], (key, slug, g)
                else:
                    assert g['rule'] == [127, 2 if slug == 'later' else 1], (key, slug, g)
                if slug == 'chat-list':
                    assert g['action'][1:] == [32, 32, 32], (key, slug, g)
                if slug == 'later':
                    assert g['subtitle'][:2] == [16, 76], (key, slug, g)
                records[key][slug] = {
                    'before_ink_bounds': before[slug]['ink'],
                    'after_ink_bounds': a['ink'],
                    'before': before[slug]['geometry'],
                    'after': g,
                    'web_header_identical': True,
                }
            if width in (360, 600, 768):
                compare_sheet(args.out, references, before, after, width)
        browser.close()
    print(json.dumps(records, indent=2, ensure_ascii=False))


if __name__ == '__main__':
    main()
