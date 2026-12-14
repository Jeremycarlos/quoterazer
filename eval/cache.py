"""Content-addressed JSON cache. A reader only sees completed writes."""
import hashlib
import json
import re
from pathlib import Path
from tempfile import NamedTemporaryFile

CACHE_DIR = Path(__file__).resolve().parent / ".cache"


def cache_path(model_pair, prompt_version, kb_version, case_id, payload, *, cache_dir=None):
    def digest(value):
        data = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
        return hashlib.sha256(data.encode()).hexdigest()

    key = digest([model_pair, prompt_version, kb_version, case_id, digest(payload)])
    prefix = "_".join(re.sub(r"[^a-zA-Z0-9.-]+", "-", s)[:56]
                      for s in (model_pair, prompt_version, case_id))
    return (cache_dir or CACHE_DIR) / f"{prefix}_{key}.json"


def read_cache(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def write_cache(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile("w", dir=path.parent, encoding="utf-8", delete=False) as tmp:
        temp = Path(tmp.name)
        try:
            json.dump(value, tmp, ensure_ascii=False, allow_nan=False)
            tmp.close()
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)
