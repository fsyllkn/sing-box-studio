"""Use the release version by default, or an explicit candidate for preflight."""
import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RELEASE = json.loads((ROOT/'studio-version.json').read_text())
DEFAULT = ROOT.parent / f"SH-Singbox-Studio-{RELEASE['version']}-arm64-KSU.zip"
ARCHIVE = Path(os.environ.get('TEST_STUDIO_ZIP', DEFAULT)).resolve()
