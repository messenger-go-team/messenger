"""Refuse to sign outputs whose HTML cannot run on the bundled WebView route."""
import json
import re
import sys
from html.parser import HTMLParser
from pathlib import Path

root = Path(sys.argv[1])
expected = {"profile": "android", "base": "/android-pilot/", "api": "same-origin", "version": 1}
marker = root / "tiding-android-build.json"
if marker.is_symlink() or json.loads(marker.read_text()) != expected:
    raise SystemExit("Incorrect Android build profile")
if (root / "sw.js").exists() or (root / "mockServiceWorker.js").exists():
    raise SystemExit("Web service workers are not allowed in Android assets")
if (root / "index.html").is_symlink() or (root / "assets").is_symlink():
    raise SystemExit("Android index and assets must be local files")
pattern = re.compile(r"[A-Za-z0-9_.-]+\.(?:js|css|woff2|png|svg)")

class AssetLinks(HTMLParser):
    def __init__(self):
        super().__init__()
        self.script = False
        self.stylesheet = False

    def handle_starttag(self, tag, raw):
        attributes = dict(raw)
        if tag == "base":
            raise ValueError("Untrusted Android base element")
        if tag not in ("script", "link"):
            return
        path = attributes.get("src" if tag == "script" else "href") or ""
        prefix = expected["base"] + "assets/"
        if not path.startswith(prefix) or not pattern.fullmatch(path[len(prefix):]):
            raise ValueError("Android entry point references an unsupported asset")
        name = path[len(prefix):]
        if not (root / "assets" / name).is_file():
            raise ValueError("Missing linked Android asset")
        if tag == "script" and attributes.get("type") == "module" and name.endswith(".js"):
            self.script = True
        if tag == "link" and attributes.get("rel") == "stylesheet" and name.endswith(".css"):
            self.stylesheet = True

for asset in (root / "assets").iterdir():
    if asset.is_symlink() or not asset.is_file() or not pattern.fullmatch(asset.name):
        raise SystemExit("Unsupported Android asset or symlink")
html = AssetLinks()
html.feed((root / "index.html").read_text())
if not (html.script and html.stylesheet):
    raise SystemExit("Android JS/CSS entry points are required")
print("Validated Android bundle, /android-pilot/ links and assets")
