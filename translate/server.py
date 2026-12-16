"""Respovia built-in translation service.

Runs the University of Helsinki Opus-MT models (CC-BY 4.0) with CTranslate2.
No third party is called: text sent here never leaves this container.

  GET  /health     -> {"ok": true}
  GET  /languages  -> [{"code": "en", "targets": ["es", "fi"]}, ...]
  POST /translate  {"q": ["..."], "source": "es", "target": "en"}
                   -> {"translatedText": ["..."], "flagged": [false]}

"flagged" marks a text whose translation failed a safety check (a number went
missing, or the length is far off) even after a second attempt. The caller
shows a warning for those.
"""
import json
import os
import re
import threading
import unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODELS_DIR = os.environ.get("MODELS_DIR", "/models")
API_KEY = os.environ.get("TRANSLATE_API_KEY", "")
MAX_ITEMS = 80
MAX_CHARS = 40000
MAX_SENTENCE_CHARS = 1500
PIVOT = "en"

SENTENCE_END = re.compile(r"(?<=[.!?…])\s+(?=\S)")
NUMBER = re.compile(r"\d+(?:[.,\s]\d+)*")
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
    wanted, got = digits(source), digits(result)
    for number in wanted:
        if number in got:
            got.remove(number)
        else:
            return False
    return True


def length_ok(source, result):
    if not result.strip():
        return False
    if len(source) < 20:
        return True
    return 0.3 <= len(result) / len(source) <= 3.5


def names_kept(source, result):
    flat = plain(result)
    return all(plain(name) in flat for name in NAME.findall(source))


def safe(source, result):
    return numbers_kept(source, result) and length_ok(source, result)


class Engine:
    def __init__(self):
        import ctranslate2
        import sentencepiece

        self.pairs = {}
        self.terms = load_terms(os.environ.get("TERMS_FILE", os.path.join(os.path.dirname(os.path.abspath(__file__)), "terms.json")))
        threads = int(os.environ.get("TRANSLATE_THREADS", "0"))
        for name in sorted(os.listdir(MODELS_DIR)):
            path = os.path.join(MODELS_DIR, name)
            if "-" not in name or not os.path.isfile(os.path.join(path, "model.bin")):
                continue
            source, target = name.split("-", 1)
            self.pairs[(source, target)] = (
                ctranslate2.Translator(path, device="cpu", compute_type="int8", inter_threads=2, intra_threads=threads),
                sentencepiece.SentencePieceProcessor(model_file=os.path.join(path, "source.spm")),
                sentencepiece.SentencePieceProcessor(model_file=os.path.join(path, "target.spm")),
            )

    def languages(self):
        codes = sorted({code for pair in self.pairs for code in pair})
        return [{"code": code, "targets": sorted(t for t in codes if t != code and self.route(code, t))} for code in codes]

    def route(self, source, target):
        if (source, target) in self.pairs:
            return [(source, target)]
        if (source, PIVOT) in self.pairs and (PIVOT, target) in self.pairs:
            return [(source, PIVOT), (PIVOT, target)]
        return None

    def raw(self, pair, sentences):
        translator, encode, decode = self.pairs[pair]
        rules = self.terms.get(pair, [])
        tokens = [encode.encode(apply_terms(rules, s), out_type=str) + ["</s>"] for s in sentences]
        results = translator.translate_batch(tokens, beam_size=4, max_decoding_length=512, repetition_penalty=1.1, max_batch_size=32)
        return [decode.decode(r.hypotheses[0]) for r in results]

    def step(self, pair, texts):
        """Translate texts one direction. Every sentence of every text goes to
        the model in one batch; lines and blank lines are put back as they were."""
        plan, flat = [], []
        for text in texts:
            lines = []
            for line in text.split("\n"):
                core = line.strip()
                sentences = split_sentences(core)
                lines.append((line, core, len(flat), len(sentences)))
                flat.extend(sentences)
            plan.append(lines)
        done = self.raw(pair, flat) if flat else []
        # Second attempt for a line that failed a check: the whole line at once,
        # where the model has more context.
        retry = []
        for lines in plan:
            for line, core, start, count in lines:
                pairs = list(zip(flat[start:start + count], done[start:start + count]))
                if count and len(core) <= MAX_SENTENCE_CHARS and not all(safe(s, r) and names_kept(s, r) for s, r in pairs):
                    retry.append(core)
        whole = dict(zip(retry, self.raw(pair, retry))) if retry else {}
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
                if second is not None and safe(core, second) and (names_kept(core, second) or not names_kept(core, joined)):
                    joined = second
                elif not all(safe(s, r) for s, r in zip(sentences, translated)):
                    flagged = True
                lead = line[: len(line) - len(line.lstrip())]
                result.append(lead + joined + line[len(line.rstrip()):])
            out.append("\n".join(result))
            flags.append(flagged)
        return out, flags

    def translate(self, texts, source, target):
        route = self.route(source, target)
        if not route:
            raise LookupError("unsupported language pair")
        flags = [False] * len(texts)
        for pair in route:
            texts, step_flags = self.step(pair, texts)
            flags = [a or b for a, b in zip(flags, step_flags)]
        return texts, flags


ENGINE = None
READY = threading.Event()


def load():
    global ENGINE
    ENGINE = Engine()
    READY.set()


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
        return not API_KEY or self.headers.get("Authorization") == "Bearer " + API_KEY

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200 if READY.is_set() else 503, {"ok": READY.is_set()})
        if self.path == "/languages":
            if not self.allowed():
                return self.reply(401, {"error": "Unauthorized"})
            if not READY.is_set():
                return self.reply(503, {"error": "Loading"})
            return self.reply(200, ENGINE.languages())
        self.reply(404, {"error": "Not found"})

    def do_POST(self):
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
            if (not isinstance(texts, list) or not texts or len(texts) > MAX_ITEMS
                    or not all(isinstance(t, str) for t in texts)
                    or sum(len(t) for t in texts) > MAX_CHARS
                    or not isinstance(source, str) or not isinstance(target, str)):
                return self.reply(400, {"error": "Invalid request"})
        except (ValueError, UnicodeDecodeError):
            return self.reply(400, {"error": "Invalid request"})
        try:
            if source == target:
                return self.reply(200, {"translatedText": texts, "flagged": [False] * len(texts)})
            translated, flagged = ENGINE.translate(texts, source, target)
            self.reply(200, {"translatedText": translated, "flagged": flagged})
        except LookupError:
            self.reply(422, {"error": "Unsupported language pair"})
        except Exception as error:  # the text itself is never logged
            print("translate failed:", type(error).__name__, flush=True)
            self.reply(500, {"error": "Translation failed"})


if __name__ == "__main__":
    threading.Thread(target=load, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "5000"))), Handler).serve_forever()
