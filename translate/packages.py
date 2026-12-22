"""Install only the reviewed, immutable packages in catalogue.json."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.request

BUILT_IN = {'en': 'English', 'es': 'Spanish', 'fi': 'Finnish'}
FILES = {'model.bin', 'config.json', 'source.spm', 'target.spm', 'shared_vocabulary.json',
         'source_vocabulary.json', 'target_vocabulary.json', 'vocabulary.json', 'NOTICE.txt', 'LICENSE.txt', 'MODEL_CARD.md'}
ACTIVE = {'downloading', 'checking', 'installing'}


def validate(folder, code):
    pairs = {f'en-{code}', f'{code}-en'}
    if {path.name for path in folder.iterdir() if path.is_dir()} != pairs:
        raise ValueError('Incomplete package')
    for pair in pairs:
        if not all((folder / pair / name).is_file() for name in ('model.bin', 'config.json', 'source.spm', 'target.spm')):
            raise ValueError('Incomplete package')


def fingerprints(folder, code):
    validate(folder, code)
    result = {}
    for pair in (f'en-{code}', f'{code}-en'):
        if (folder / pair).is_symlink():
            raise ValueError('Invalid package directory')
        for path in sorted((folder / pair).iterdir()):
            if path.is_symlink() or not path.is_file() or path.name not in FILES:
                raise ValueError('Invalid package file')
            with path.open('rb') as source:
                result[f'{pair}/{path.name}'] = hashlib.file_digest(source, 'sha256').hexdigest()
    return result


def unpack(archive, destination, code):
    pairs = {f'en-{code}', f'{code}-en'}
    with tarfile.open(archive, 'r:gz') as tar:
        members = tar.getmembers()
        if len(members) > 40 or sum(m.size for m in members) > 2 * 1024**3:
            raise ValueError('Package is too large')
        seen = set()
        for member in members:
            parts = PurePosixPath(member.name).parts
            if (member.name in seen or not parts or parts[0] not in pairs or '\\' in member.name
                    or (member.isdir() and len(parts) != 1)
                    or (not member.isdir() and (not member.isfile() or len(parts) != 2 or parts[1] not in FILES))):
                raise ValueError('Invalid package contents')
            seen.add(member.name)
        for member in members:
            path = destination.joinpath(*PurePosixPath(member.name).parts)
            if member.isdir():
                path.mkdir(exist_ok=True)
            else:
                path.parent.mkdir(exist_ok=True)
                with tar.extractfile(member) as source, path.open('wb') as target:
                    shutil.copyfileobj(source, target)
        validate(destination, code)


class Installer:
    def __init__(self, engine, root, catalogue=None):
        self.engine, self.root = engine, Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.catalogue = catalogue if catalogue is not None else json.loads(Path(__file__).with_name('catalogue.json').read_text())
        # shortcut: one replica owns this volume; add process coordination before scaling.
        self.lock = threading.RLock()
        self.active = None
        self.states = {}
        try:
            saved = json.loads((self.root / 'status.json').read_text())
            if isinstance(saved, dict):
                for code, value in saved.items():
                    if code not in self.catalogue or not isinstance(value, dict):
                        continue
                    status, message = value.get('status'), value.get('message')
                    if not isinstance(status, str) or status not in ACTIVE | {'available', 'installed', 'failed'}:
                        continue
                    if message is not None and (not isinstance(message, str) or len(message) > 300):
                        continue
                    self.states[code] = {'status': status, 'message': message}
        except (OSError, ValueError):
            self.states = {}

    def state(self, code, status, message=None):
        with self.lock:
            updated = {**self.states, code: {'status': status, 'message': message}}
            temporary = self.root / 'status.tmp'
            temporary.write_text(json.dumps(updated))
            os.replace(temporary, self.root / 'status.json')
            self.states = updated

    def installed(self, code):
        return code == 'en' or ((code, 'en') in self.engine.pairs and ('en', code) in self.engine.pairs)

    def listing(self):
        with self.lock:
            names = {**BUILT_IN, **{code: entry['name'] for code, entry in self.catalogue.items()}}
            return {'languages': [
                {'code': code, 'name': name, 'bytes': self.catalogue.get(code, {}).get('bytes', 0),
                 **({'status': 'installed', 'message': None} if self.installed(code)
                    else self.states.get(code, {'status': 'available', 'message': None}))}
                for code, name in sorted(names.items(), key=lambda item: item[1])], 'active': self.active}

    def check(self, folder):
        subprocess.run([sys.executable, str(Path(__file__).with_name('check_package.py')), str(folder)],
                       check=True, timeout=180, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def activate(self, code, folder):
        # Replace the mapping in one step: readers see both directions or neither.
        self.engine.pairs = {**self.engine.pairs,
                             ('en', code): str(folder / f'en-{code}'), (code, 'en'): str(folder / f'{code}-en')}

    def restore(self):
        for code, entry in self.catalogue.items():
            folder = self.root / code
            try:
                if (folder / 'ready').read_text() != entry['sha256']:
                    raise ValueError('Package version changed')
                if fingerprints(folder, code) != entry['files']:
                    raise ValueError('Installed package integrity check failed')
                self.check(folder)
                self.activate(code, folder)
                # Recovery must work even when storage cannot accept status writes.
                self.states[code] = {'status': 'installed', 'message': None}
            except FileNotFoundError:
                if self.states.get(code, {}).get('status') in ACTIVE | {'installed'}:
                    self.states[code] = {'status': 'failed', 'message': 'Installation was interrupted. Choose Retry installation.'}
            except Exception:
                self.states[code] = {'status': 'failed', 'message': 'The installed package could not be checked. Choose Retry installation.'}
        for path in self.root.glob('.install-*'):
            if path.is_dir():
                shutil.rmtree(path, ignore_errors=True)

    def start(self, code):
        with self.lock:
            if code not in self.catalogue:
                raise ValueError('Choose a language from the catalogue.')
            if self.installed(code):
                return
            if self.active == code:
                return
            if self.active:
                raise RuntimeError('Another language is being installed. Wait for it to finish.')
            if shutil.disk_usage(self.root).free < self.catalogue[code]['bytes'] * 4 + 512 * 1024**2:
                raise RuntimeError('There is not enough server storage for this language.')
            self.state(code, 'downloading')
            self.active = code
            try:
                threading.Thread(target=self.install, args=(code,), daemon=True).start()
            except Exception:
                self.active = None
                self.state(code, 'failed', 'Installation could not start. Choose Retry installation.')
                raise

    def install(self, code):
        stage = None
        try:
            entry = self.catalogue[code]
            stage = Path(tempfile.mkdtemp(prefix='.install-', dir=self.root))
            archive = stage / 'package.tar.gz'
            digest, received, deadline = hashlib.sha256(), 0, time.monotonic() + 1800
            with urllib.request.urlopen(entry['url'], timeout=30) as response, archive.open('wb') as target:
                while True:
                    if time.monotonic() > deadline:
                        raise ValueError('Download limit exceeded')
                    chunk = response.read1(1024 * 1024)
                    if not chunk:
                        break
                    received += len(chunk)
                    if received > entry['bytes'] or time.monotonic() > deadline:
                        raise ValueError('Download limit exceeded')
                    digest.update(chunk)
                    target.write(chunk)
            if received != entry['bytes'] or digest.hexdigest() != entry['sha256']:
                raise ValueError('Package verification failed')
            self.state(code, 'checking')
            contents = stage / 'contents'
            contents.mkdir()
            unpack(archive, contents, code)
            if fingerprints(contents, code) != entry['files']:
                raise ValueError('Package contents do not match the catalogue')
            self.check(contents)
            self.state(code, 'installing')
            (contents / 'ready').write_text(entry['sha256'])
            destination = self.root / code
            # An installed package is never replaced while serving translations.
            if destination.exists():
                shutil.rmtree(destination)
            os.replace(contents, destination)
            self.activate(code, destination)
            self.state(code, 'installed')
        except Exception as error:
            print('language installation failed:', code, type(error).__name__, flush=True)
            try:
                self.state(code, 'failed', 'Installation failed. Existing languages are unchanged. Choose Retry installation.')
            except OSError:
                self.states[code] = {'status': 'failed', 'message': 'Server storage is unavailable. Try again later.'}
        finally:
            if stage is not None:
                shutil.rmtree(stage, ignore_errors=True)
            with self.lock:
                self.active = None
