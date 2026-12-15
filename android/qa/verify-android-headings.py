"""Measure four title positions in the signed APK and check normal web is unchanged.

Arguments: baseline Android dist, candidate APK, baseline web dist, candidate web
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
WIDTHS = (360, 580, 768, 1024, 1440)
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


def capture(browser, read, prefix, width, android):
    context = browser.new_context(
        viewport={'width': width, 'height': 752},
        device_scale_factor=1, is_mobile=True, has_touch=True, service_workers='block',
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
            clip={'x': 0, 'y': 0, 'width': width, 'height': 129}, animations='disabled',
        )))
        bounds = title.bounding_box()
        left = round(bounds['x']) + 1
        style = title.evaluate("""el => {
            const s = getComputedStyle(el);
            return [s.fontFamily, s.fontSize, s.fontWeight, s.lineHeight, s.letterSpacing];
        }""")
        result[slug] = {
            'box': bounds,
            'ink': dark_bounds(image, left, left + 194),
            'style': style,
            'image': image,
        }
    assert not errors, errors
    context.close()
    return result


def compare_sheet(out, references, before, after):
    band = 111
    sheet = Image.new('RGB', (1104, 25 + band * len(SCREENS)), '#f1f5f9')
    draw = ImageDraw.Draw(sheet)
    for i, label in enumerate(('Android mock', 'Before (APK 0.1.1)', 'After (APK 0.1.2)')):
        draw.text((i * 372 + 16, 8), label, fill='#0f172a')
    for row, (_, _, slug, _) in enumerate(SCREENS):
        strip = (references[slug], before[slug]['image'], after[slug]['image'])
        for col, image in enumerate(strip):
            sheet.paste(image.crop((0, 0, 360, 105)), (col * 372, 25 + band * row))
    sheet.save(out / 'Tiding-Android-heading-comparison.png')


def main():
    parser = ArgumentParser(description=__doc__)
    for name in ('baseline_android', 'candidate_apk', 'baseline_web', 'candidate_web', 'designs', 'out'):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    records = {}
    with ExitStack() as stack:
        apk = stack.enter_context(ZipFile(args.candidate_apk))
        designs = stack.enter_context(ZipFile(args.designs))
        pw = stack.enter_context(sync_playwright())
        browser = pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_BIN'), args=['--no-sandbox'])
        references = {}
        for _, _, slug, source in SCREENS:
            original = Image.open(BytesIO(designs.read(source))).convert('RGB')
            assert original.size == (360, 800)
            ref = original.crop((0, 24, 360, 153))
            assert dark_bounds(ref, 14, 204)[1] == 42
            # The export's mock camera/status chrome extends into the first 12px.
            ImageDraw.Draw(ref).rectangle((0, 0, 359, 11), fill='white')
            references[slug] = ref
        for width in WIDTHS:
            before = capture(browser, lambda p: (args.baseline_android / p).read_bytes(), '/android-pilot/', width, True)
            after = capture(browser, lambda p: apk.read('assets/tiding/' + p), '/android-pilot/', width, True)
            ordinary_before = capture(browser, lambda p: (args.baseline_web / p).read_bytes(), '/app/', width, False)
            ordinary_after = capture(browser, lambda p: (args.candidate_web / p).read_bytes(), '/app/', width, False)
            records[width] = {}
            for _, _, slug, _ in SCREENS:
                a = after[slug]
                assert a['ink'][1] == 42, (width, slug, a['ink'])
                assert a['style'][1:] == ['18px', '550', '24px', 'normal'], (width, slug, a['style'])
                assert 'Inter Variable' in a['style'][0], (width, slug, a['style'])
                assert ordinary_before[slug]['box'] == ordinary_after[slug]['box']
                diff = ImageChops.difference(
                    ordinary_before[slug]['image'].convert('RGB'),
                    ordinary_after[slug]['image'].convert('RGB'),
                )
                assert diff.getbbox() is None, (width, slug, diff.getbbox())
                records[width][slug] = {
                    'before_ink_bounds': before[slug]['ink'],
                    'after_ink_bounds': a['ink'],
                    'web_header_identical': True,
                }
            if width == 360:
                compare_sheet(args.out, references, before, after)
        browser.close()
    print(json.dumps(records, indent=2, ensure_ascii=False))


if __name__ == '__main__':
    main()
