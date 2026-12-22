"""Maintainer-only: build pinned, tested packages; never runs in the live service.

Run in the Dockerfile's tooling stage with /output mounted. Publish the archives
to translation-packages-v1, then commit /output/catalogue.json to translate/.
"""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import urllib.request

from huggingface_hub import snapshot_download
from packages import fingerprints

sources = json.loads(Path(__file__).with_name('package-sources.json').read_text())
output = Path('/output')
output.mkdir(exist_ok=True)
catalogue = {}
for code, entry in sources.items():
    archive = output / f'translation-{code}-v1.tar.gz'
    if archive.exists():
        raise FileExistsError(f'Refusing to reuse an existing archive: {archive}. Use an empty output directory.')
    stage = output / f'build-{code}'
    stage.mkdir(exist_ok=True)
    for pair, model in entry['models'].items():
        repo = f'Helsinki-NLP/opus-mt-{pair}'
        source = snapshot_download(repo, revision=model['revision'], allow_patterns=[
            '*.json', 'source.spm', 'target.spm', 'pytorch_model.bin', 'README.md', 'LICENSE*'])
        target = stage / pair
        subprocess.run(['ct2-transformers-converter', '--model', source, '--output_dir', str(target),
                        '--quantization', 'int8', '--force'], check=True)
        for name in ('source.spm', 'target.spm'):
            shutil.copy(Path(source) / name, target / name)
        (target / 'NOTICE.txt').write_text(f'{repo}\nhttps://huggingface.co/{repo}/tree/{model["revision"]}\n'
                                         f'University of Helsinki / OPUS-MT. License: {model["license"]}.\n'
                                         'Converted to CTranslate2 int8 by Respovia.\n')
        license_url = ('https://www.apache.org/licenses/LICENSE-2.0.txt' if model['license'] == 'apache-2.0'
                       else 'https://raw.githubusercontent.com/creativecommons/cc-legal-tools-data/main/docs/licenses/by/4.0/legalcode.txt')
        (target / 'LICENSE.txt').write_bytes(urllib.request.urlopen(license_url, timeout=30).read())
        shutil.copy(Path(source) / 'README.md', target / 'MODEL_CARD.md')
    subprocess.run([sys.executable, str(Path(__file__).with_name('check_package.py')), str(stage)], check=True)
    files = fingerprints(stage, code)
    temporary = archive.with_suffix('.tmp')
    with tarfile.open(temporary, 'w:gz') as tar:
        for pair in entry['models']:
            tar.add(stage / pair, arcname=pair)
    temporary.replace(archive)
    shutil.rmtree(stage)
    catalogue[code] = {'name': entry['name'], 'bytes': archive.stat().st_size, 'files': files,
                       'sha256': hashlib.file_digest(archive.open('rb'), 'sha256').hexdigest(),
                       'url': f'https://github.com/Art-of-Technology/maestro-desk/releases/download/translation-packages-v1/{archive.name}'}
    (output / 'catalogue.json').write_text(json.dumps(catalogue, indent=2) + '\n')
    print('Packaged', code, flush=True)
