"""Build step: download each model at its pinned revision and convert it to CTranslate2 int8."""
import os
import shutil
import subprocess

from huggingface_hub import snapshot_download

for item in os.environ["MODELS"].split():
    name, repo = item.split("=", 1)
    repo, _, revision = repo.partition("@")
    source = snapshot_download(repo, revision=revision or None)
    target = f"/models/{name}"
    subprocess.run(["ct2-transformers-converter", "--model", source, "--output_dir", target, "--quantization", "int8"], check=True)
    for spm in ("source.spm", "target.spm"):
        shutil.copy(os.path.join(source, spm), os.path.join(target, spm))
    print("converted", name, repo, revision or "(latest)", flush=True)
