"""Loads each staged model and checks both directions before activation."""
from pathlib import Path
import sys

import ctranslate2
import sentencepiece

for folder in sorted(Path(sys.argv[1]).iterdir()):
    if not folder.is_dir():
        continue
    translator = ctranslate2.Translator(str(folder), device='cpu', compute_type='int8', intra_threads=1)
    source = sentencepiece.SentencePieceProcessor(model_file=str(folder / 'source.spm'))
    target = sentencepiece.SentencePieceProcessor(model_file=str(folder / 'target.spm'))
    text = 'Thank you for your message.' if folder.name.startswith('en-') else {
        'fr': 'Merci pour votre message.', 'de': 'Vielen Dank für Ihre Nachricht.',
        'it': 'Grazie per il tuo messaggio.', 'nl': 'Bedankt voor uw bericht.', 'sv': 'Tack för ditt meddelande.',
    }[folder.name.split('-')[0]]
    tokens = source.encode(text, out_type=str) + ['</s>']
    result = target.decode(translator.translate_batch([tokens], max_decoding_length=128)[0].hypotheses[0])
    if not result.strip() or result.strip().lower() == text.strip().lower():
        raise RuntimeError('Model did not translate: ' + folder.name)
    print(folder.name, result, flush=True)
    del translator, source, target
