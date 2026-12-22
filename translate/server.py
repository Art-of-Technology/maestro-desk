"""Respovia built-in translation service.

Runs the University of Helsinki Opus-MT models (CC-BY 4.0) with CTranslate2.
No third party is called: text sent here never leaves this container.

  GET  /health     -> {"ok": true}
  GET  /languages  -> [{"code": "en", "targets": ["es", "fi"]}, ...]
  POST /translate  {"q": ["..."], "source": "es", "target": "en", "keep": ["Brand"]}
                   -> {"translatedText": ["..."], "flagged": [false]}

"flagged" marks a text whose translation failed a safety check even after a
second attempt: a number was lost or added, a link, an email address, a name
or a "keep" phrase (a brand name) went missing, or the length is far off. The caller warns the reader, or
does not use the text.

TRANSLATE_API_KEY is required (callers send it as a Bearer token). Set
TRANSLATE_ALLOW_NO_KEY=1 to run without one on a developer machine.
"""
import hmac
import json
import os
import re
import sys
import threading
import time
import unicodedata
from collections import OrderedDict
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODELS_DIR = os.environ.get("MODELS_DIR", "/models")
API_KEY = os.environ.get("TRANSLATE_API_KEY", "")
MAX_ITEMS = 80
MAX_CHARS = 40000
MAX_SENTENCE_CHARS = 600
# Model limits, in tokens. Anything that reaches them is refused, never cut.
MAX_INPUT_TOKENS = 1024
MAX_OUTPUT_TOKENS = 512
MAX_KEEP = 20
# Translation is CPU work. A few requests run at once, a few more wait, and
# the rest are refused at once so the caller can fall back instead of queueing.
CONCURRENCY = max(1, int(os.environ.get("TRANSLATE_CONCURRENCY", "2")))
RUNNING = threading.BoundedSemaphore(CONCURRENCY)
WAITING = threading.BoundedSemaphore(int(os.environ.get("TRANSLATE_QUEUE", "8")))
WAIT_SECONDS = 10
PIVOT = "en"

SENTENCE_END = re.compile(r"(?<=[.!?…])\s+(?=\S)")
NUMBER = re.compile(r"\d+(?:[.,\s]\d+)*")
LINK = re.compile(r"https?://[^\s<>\"']+|www\.[^\s<>\"']+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
NAME = re.compile(r"(?<=[^\s.!?…¿¡]\s)[A-ZÀ-ÖØ-Þ][\w'’-]{2,}")


def load_terms(path):
    """terms.json -> {(source, target): [(compiled pattern, replacement)]}."""
    try:
        with open(path, encoding="utf-8") as handle:
            raw = json.load(handle)
    except FileNotFoundError:
        return {}
    terms = {}
    for name, rules in raw.items():
        if name.startswith("_") or "-" not in name:
            continue
        source, target = name.split("-", 1)
        terms[(source, target)] = [(re.compile(rule["find"], re.IGNORECASE), rule["use"]) for rule in rules]
    return terms


def apply_terms(rules, sentence):
    """Rewrite known ambiguous wording, keeping a leading capital."""
    for pattern, use in rules:
        def swap(match, use=use):
            out = match.expand(use)
            return out[:1].upper() + out[1:] if match.group(0)[:1].isupper() else out
        sentence = pattern.sub(swap, sentence)
    return sentence


def split_sentences(line):
    """Sentences of one line. The models are sentence models: given several
    sentences at once they sometimes drop one."""
    parts = []
    for part in SENTENCE_END.split(line):
        while len(part) > MAX_SENTENCE_CHARS:
            cut = part.rfind(" ", 0, MAX_SENTENCE_CHARS)
            cut = cut if cut > 0 else MAX_SENTENCE_CHARS
            parts.append(part[:cut])
            part = part[cut:].lstrip()
        if part:
            parts.append(part)
    return parts


def digits(text):
    return sorted(re.sub(r"\D", "", n) for n in NUMBER.findall(text))


def plain(text):
    return "".join(c for c in unicodedata.normalize("NFKD", text.lower()) if not unicodedata.combining(c))


def numbers_kept(source, result):
    """The same numbers, the same number of times: none lost and none added."""
    return digits(source) == digits(result)


def length_ok(source, result):
    if not result.strip():
        return False
    if len(source) < 20:
        return True
    return 0.3 <= len(result) / len(source) <= 3.5


# Capitalised in English but ordinary words, which a translation rightly changes.
NOT_NAMES = {plain(word) for word in (
    "Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April May June July "
    "August September October November December English Spanish Finnish").split()}


def names_kept(source, result):
    flat = plain(result)
    return all(plain(name) in flat for name in NAME.findall(source) if plain(name) not in NOT_NAMES)


def person_names_kept(source, result):
    """Stricter than names_kept, for the warning flag: only a capitalised word
    standing alone between ordinary words ("Thank you Maria for writing").
    Headings and titles ("Support Team", "Account Update") are capitalised
    throughout and are rightly translated, so they are not judged here."""
    words = source.split()
    capital = lambda word: word[:1].isupper()
    flat = plain(result)
    for i in range(1, len(words)):
        word = words[i].strip(".,;:!?…()\"'’")
        if (len(word) < 3 or not capital(word) or not word.isalpha() or plain(word) in NOT_NAMES
                or words[i - 1][-1:] in ".!?…:" or capital(words[i - 1])
                or not any(c.isalpha() for c in words[i - 1])  # after a bullet or a number: a sentence start
                or (i + 1 < len(words) and capital(words[i + 1]))):
            continue
        if plain(word) not in flat:
            return False
    return True


def links_kept(source, result):
    """Web and email addresses must come back exactly as written."""
    def addresses(text):
        return sorted(link.rstrip(".,;:!?)") for link in LINK.findall(text))
    return addresses(source) == addresses(result)


EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")


def repair(source, result):
    """The models have no "@": an address comes back as "name ⁇ example.com".
    Put each address from the source back as it was written."""
    for address in EMAIL.findall(source):
        local, domain = address.split("@", 1)
        broken = re.compile(re.escape(local) + r"\s*(?:⁇|\?\?|<unk>)\s*" + re.escape(domain), re.IGNORECASE)
        result = broken.sub(lambda _: address, result)
    return result


def phrases_kept(source, result, keep):
    """A "keep" phrase (a brand name) in the source must be in the result."""
    low_source, low_result = source.lower(), result.lower()
    return all(phrase.lower() in low_result for phrase in keep if phrase.lower() in low_source)


def safe(source, result, keep=()):
    return (numbers_kept(source, result) and length_ok(source, result)
            and links_kept(source, result) and phrases_kept(source, result, keep))


TRIM_UNAVAILABLE = False


def trim_memory():
    """Hand the memory of an unloaded model back to the system at once
    (glibc otherwise keeps it, and the next model is added on top)."""
    global TRIM_UNAVAILABLE
    import ctypes
    import gc

    gc.collect()
    if TRIM_UNAVAILABLE:
        return
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except (OSError, AttributeError) as error:  # not glibc: said once, then skipped
        TRIM_UNAVAILABLE = True
        print("memory trimming unavailable:", type(error).__name__, flush=True)


class Busy(Exception):
    """No model slot came free in time: the caller answers "busy"."""


LOADING = object()


class ModelPool:
    """Keeps at most `limit` models in memory, the most recently used ones,
    and lets go of any that has not been used for `idle` seconds. A model
    is about 250 MB; the translations are the same whether it was already
    loaded or not, the first request after a change just waits for the load.

    A model in use is never unloaded. A model is loaded outside the lock, so
    requests for the models already in memory carry on meanwhile. A request
    that cannot get a slot within `wait` seconds gets Busy."""

    def __init__(self, load, limit=2, idle=900, wait=10, clock=time.monotonic, freed=lambda: None):
        self.load, self.limit, self.idle, self.wait, self.clock, self.freed = load, max(1, limit), idle, wait, clock, freed
        self.models = OrderedDict()  # key -> [model or LOADING, users, last used]
        self.changed = threading.Condition()

    @contextmanager
    def use(self, key):
        mine = False
        with self.changed:
            deadline = time.monotonic() + self.wait
            while True:
                entry = self.models.get(key)
                if entry is not None and entry[0] is not LOADING:
                    break
                if entry is None and (len(self.models) < self.limit or self._drop_one()):
                    entry = self.models[key] = [LOADING, 0, self.clock()]
                    mine = True
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise Busy()
                self.changed.wait(remaining)
            entry[1] += 1
            self.models.move_to_end(key)
        try:
            if mine:
                try:
                    model = self.load(key)
                except BaseException:
                    with self.changed:
                        if self.models.get(key) is entry:
                            del self.models[key]
                        entry[1] -= 1
                        self.changed.notify_all()
                    mine = None
                    raise
                with self.changed:
                    entry[0] = model
                    self.changed.notify_all()
            yield entry[0]
        finally:
            if mine is not None:
                with self.changed:
                    entry[1] -= 1
                    entry[2] = self.clock()
                    self.changed.notify_all()

    def _drop_one(self):
        for key, entry in self.models.items():  # least recently used first
            if entry[1] == 0 and entry[0] is not LOADING:
                del self.models[key]
                entry[0] = None  # the model itself, before the next one is loaded
                self.freed()
                return True
        return False

    def drop_idle(self):
        """Unload models nobody has used for a while. Returns how many."""
        if not self.idle:
            return 0
        with self.changed:
            old = [key for key, entry in self.models.items()
                   if entry[1] == 0 and entry[0] is not LOADING and self.clock() - entry[2] >= self.idle]
            for key in old:
                self.models.pop(key)[0] = None
            if old:
                self.freed()
                self.changed.notify_all()
            return len(old)

    def loaded(self):
        with self.changed:
            return list(self.models)


class Engine:
    def __init__(self):
        self.pairs = {}
        self.terms = load_terms(os.environ.get("TERMS_FILE", os.path.join(os.path.dirname(os.path.abspath(__file__)), "terms.json")))
        threads = int(os.environ.get("TRANSLATE_THREADS", "0"))
        for name in sorted(os.listdir(MODELS_DIR)):
            path = os.path.join(MODELS_DIR, name)
            if "-" not in name or not os.path.isfile(os.path.join(path, "model.bin")):
                continue
            source, target = name.split("-", 1)
            self.pairs[(source, target)] = path

        def load(pair):
            import ctranslate2
            import sentencepiece
            folder = self.pairs[pair]
            return (
                # One worker per model. A second worker was measured to add
                # about 100 MB per loaded model, and it buys little: a batch
                # already uses every core, so two requests for the same
                # direction finish in about the same total time one after
                # the other.
                ctranslate2.Translator(folder, device="cpu", compute_type="int8", inter_threads=1, intra_threads=threads),
                sentencepiece.SentencePieceProcessor(model_file=os.path.join(folder, "source.spm")),
                sentencepiece.SentencePieceProcessor(model_file=os.path.join(folder, "target.spm")),
            )

        self.pool = ModelPool(load, limit=int(os.environ.get("TRANSLATE_MAX_MODELS", "2")),
                              idle=int(os.environ.get("TRANSLATE_IDLE_SECONDS", "900")), wait=WAIT_SECONDS, freed=trim_memory)

    def check_models(self):
        """Load every model once, one at a time, before the service reports
        healthy: a broken image must fail its deploy, not answer errors later."""
        for pair in self.pairs:
            with self.pool.use(pair) as (translator, encode, decode):
                tokens = encode.encode("OK", out_type=str) + ["</s>"]
                if not decode.decode(translator.translate_batch([tokens], max_decoding_length=16)[0].hypotheses[0]).strip():
                    raise RuntimeError("model %s-%s gave no output" % pair)
            # "with" keeps these names bound: drop them, so the model can be
            # freed before the next one is loaded.
            del translator, encode, decode

    def languages(self):
        codes = sorted({code for pair in self.pairs for code in pair})
        return [{"code": code, "targets": sorted(t for t in codes if t != code and self.route(code, t))} for code in codes]

    def route(self, source, target):
        if (source, target) in self.pairs:
            return [(source, target)]
        if (source, PIVOT) in self.pairs and (PIVOT, target) in self.pairs:
            return [(source, PIVOT), (PIVOT, target)]
        return None

    @contextmanager
    def model(self, pair):
        with self.pool.use(pair) as loaded:
            yield loaded

    def raw(self, pair, sentences, model):
        rules = self.terms.get(pair, [])
        translator, encode, decode = model
        tokens = [encode.encode(apply_terms(rules, s), out_type=str) + ["</s>"] for s in sentences]
        if any(len(sentence) > MAX_INPUT_TOKENS for sentence in tokens):
            raise ValueError("input exceeds the model's token limit")
        results = translator.translate_batch(tokens, beam_size=4, max_input_length=MAX_INPUT_TOKENS,
                                             max_decoding_length=MAX_OUTPUT_TOKENS, repetition_penalty=1.1, max_batch_size=32)
        if any(len(r.hypotheses[0]) >= MAX_OUTPUT_TOKENS for r in results):
            raise ValueError("output reached the model's token limit")
        return [decode.decode(r.hypotheses[0]) for r in results]

    def step(self, pair, texts, keep=()):
        """Translate texts one direction. Every sentence of every text goes to
        the model in one batch; lines and blank lines are put back as they were.
        The model is held for the whole step, so it cannot be unloaded between
        the first attempt and the retry."""
        with self.model(pair) as model:
            return self._step(pair, texts, keep, model)

    def _step(self, pair, texts, keep, model):
        plan, flat = [], []
        for text in texts:
            lines = []
            for line in text.split("\n"):
                core = line.strip()
                sentences = split_sentences(core)
                lines.append((line, core, len(flat), len(sentences)))
                flat.extend(sentences)
            plan.append(lines)
        done = [repair(s, r) for s, r in zip(flat, self.raw(pair, flat, model))] if flat else []
        # Second attempt for a line that failed a check: the whole line at once,
        # where the model has more context.
        retry = []
        for lines in plan:
            for line, core, start, count in lines:
                pairs = list(zip(flat[start:start + count], done[start:start + count]))
                if count and len(core) <= MAX_SENTENCE_CHARS and not all(safe(s, r, keep) and names_kept(s, r) for s, r in pairs):
                    retry.append(core)
        whole = {s: repair(s, r) for s, r in zip(retry, self.raw(pair, retry, model))} if retry else {}
        out, flags = [], []
        for lines in plan:
            result, flagged = [], False
            for line, core, start, count in lines:
                if not count:
                    result.append(line)
                    continue
                sentences, translated = flat[start:start + count], done[start:start + count]
                joined = " ".join(translated)
                second = whole.get(core)
                first_ok = all(safe(s, r, keep) for s, r in zip(sentences, translated))
                first_names = all(names_kept(s, r) for s, r in zip(sentences, translated))
                if second is not None and safe(core, second, keep) and (names_kept(core, second) or not first_ok or not first_names):
                    joined = second
                    if not person_names_kept(core, second):
                        flagged = True
                elif not first_ok or not all(person_names_kept(s, r) for s, r in zip(sentences, translated)):
                    flagged = True
                lead = line[: len(line) - len(line.lstrip())]
                result.append(lead + joined + line[len(line.rstrip()):])
            out.append("\n".join(result))
            flags.append(flagged)
        return out, flags

    def translate(self, texts, source, target, keep=()):
        route = self.route(source, target)
        if not route:
            raise LookupError("unsupported language pair")
        flags = [False] * len(texts)
        for pair in route:
            texts, step_flags = self.step(pair, texts, keep)
            flags = [a or b for a, b in zip(flags, step_flags)]
        return texts, flags


ENGINE = None
INSTALLER = None
READY = threading.Event()


def load():
    global ENGINE, INSTALLER
    ENGINE = Engine()
    try:
        ENGINE.check_models()
    except BaseException as error:  # stay unhealthy: the deploy's health check fails
        print("model check failed:", type(error).__name__, error, flush=True)
        return
    try:
        from packages import Installer
        INSTALLER = Installer(ENGINE, os.environ.get('PACKAGES_DIR', '/data/packages'))
        INSTALLER.restore()
    except Exception as error:
        INSTALLER = None
        print('optional package storage unavailable:', type(error).__name__, flush=True)
    READY.set()
    while True:  # let go of models nobody has used for a while
        time.sleep(30)
        ENGINE.pool.drop_idle()
        trim_memory()  # also the working memory of finished translations


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # never log request content
        pass

    def reply(self, status, body):
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def allowed(self):
        if not API_KEY:
            return True
        given = (self.headers.get("Authorization") or "").encode("utf-8")
        return hmac.compare_digest(given, ("Bearer " + API_KEY).encode("utf-8"))

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200 if READY.is_set() else 503, {"ok": READY.is_set()})
        if self.path in ("/languages", "/admin/languages"):
            if not self.allowed():
                return self.reply(401, {"error": "Unauthorized"})
            if not READY.is_set():
                return self.reply(503, {"error": "Loading"})
            if self.path == '/admin/languages' and INSTALLER is None:
                return self.reply(503, {'error': 'Package storage is unavailable. Contact the platform operator.'})
            return self.reply(200, INSTALLER.listing() if self.path == '/admin/languages' else ENGINE.languages())
        self.reply(404, {"error": "Not found"})

    def do_POST(self):
        if self.path == '/admin/languages/install':
            if not self.allowed():
                return self.reply(401, {'error': 'Unauthorized'})
            if not READY.is_set():
                return self.reply(503, {'error': 'Loading'})
            if INSTALLER is None:
                return self.reply(503, {'error': 'Package storage is unavailable. Contact the platform operator.'})
            try:
                length = int(self.headers.get('Content-Length') or 0)
                if not 0 < length <= 256:
                    return self.reply(400, {'error': 'Invalid request'})
                body = json.loads(self.rfile.read(length))
                if not isinstance(body, dict) or set(body) != {'code'} or not isinstance(body['code'], str):
                    return self.reply(400, {'error': 'Invalid request'})
                INSTALLER.start(body['code'])
                return self.reply(202, INSTALLER.listing())
            except (ValueError, UnicodeDecodeError):
                return self.reply(400, {'error': 'Choose a language from the catalogue.'})
            except RuntimeError as error:
                return self.reply(409, {'error': str(error)})
            except Exception:
                return self.reply(503, {'error': 'Installation could not start. Try again later.'})
        if self.path != "/translate":
            return self.reply(404, {"error": "Not found"})
        if not self.allowed():
            return self.reply(401, {"error": "Unauthorized"})
        if not READY.is_set():
            return self.reply(503, {"error": "Loading"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_CHARS * 4 + 4096:
                return self.reply(413, {"error": "Request too large"})
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            texts, source, target = body.get("q"), body.get("source"), body.get("target")
            keep = body.get("keep") or []
            if (not isinstance(texts, list) or not texts or len(texts) > MAX_ITEMS
                    or not all(isinstance(t, str) for t in texts)
                    or sum(len(t) for t in texts) > MAX_CHARS
                    or not isinstance(source, str) or not isinstance(target, str)
                    or not isinstance(keep, list) or len(keep) > MAX_KEEP
                    or not all(isinstance(k, str) and 2 <= len(k.strip()) <= 100 for k in keep)):
                return self.reply(400, {"error": "Invalid request"})
        except (ValueError, UnicodeDecodeError, AttributeError):
            return self.reply(400, {"error": "Invalid request"})
        if source == target:
            return self.reply(200, {"translatedText": texts, "flagged": [False] * len(texts)})
        if not ENGINE.route(source, target):
            return self.reply(422, {"error": "Unsupported language pair"})
        if not WAITING.acquire(blocking=False):
            return self.reply(503, {"error": "Busy"})
        try:
            running = RUNNING.acquire(timeout=WAIT_SECONDS)
        finally:
            WAITING.release()
        if not running:
            return self.reply(503, {"error": "Busy"})
        try:
            translated, flagged = ENGINE.translate(texts, source, target, [k.strip() for k in keep])
            self.reply(200, {"translatedText": translated, "flagged": flagged})
        except LookupError:
            self.reply(422, {"error": "Unsupported language pair"})
        except Busy:
            self.reply(503, {"error": "Busy"})
        except Exception as error:  # the text itself is never logged
            print("translate failed:", type(error).__name__, flush=True)
            self.reply(500, {"error": "Translation failed"})
        finally:
            RUNNING.release()


if __name__ == "__main__":
    if not API_KEY and os.environ.get("TRANSLATE_ALLOW_NO_KEY") != "1":
        sys.exit("TRANSLATE_API_KEY is not set. Set it, or TRANSLATE_ALLOW_NO_KEY=1 on a developer machine.")
    threading.Thread(target=load, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "5000"))), Handler).serve_forever()
