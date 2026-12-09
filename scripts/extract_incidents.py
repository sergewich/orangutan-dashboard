#!/usr/bin/env python3
"""
extract_incidents.py — run scraped raw article text through the local
orangutan-dashboard-engineer Ollama model to draft structured incident
records (trade, translocation/rescue, killing, habitat/conservation action, or not relevant).

THIS SCRIPT ONLY PRODUCES DRAFTS. Every record is written with
reviewed=False and decision=None. Nothing here is fit to publish — an LLM
classification of a scraped news article is not a verified fact. The
review_server.py step (human approval, one record at a time) is mandatory
before anything reaches a public-facing data file. This is a firm project
rule, not a suggestion — see MEMORY.md / project notes if unclear on why.

Runs entirely on the local Ollama instance (http://127.0.0.1:11434) — no
cloud API calls, no cost. scrape_social.py stores links only (no article
text in the public repo), so this script fetches each new article itself.
Articles classified not relevant are remembered in
data/social/not_relevant_ids.json so they aren't re-checked every run.

Usage:
    python scripts/extract_incidents.py
    python scripts/extract_incidents.py --raw-file data/social/raw/articles.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path

try:
    import requests
except ImportError:
    sys.exit(
        "This script needs the 'requests' library.\n"
        "Install it with:  pip install requests"
    )

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
sys.path.insert(0, str(SCRIPT_DIR))
from scrape_social import extract_text, fetch  # noqa: E402
DEFAULT_RAW_FILE = REPO_ROOT / "data" / "social" / "raw" / "articles.json"
DEFAULT_DRAFTS_FILE = REPO_ROOT / "data" / "social" / "drafts.json"

OLLAMA_URL = "http://127.0.0.1:11434/api/generate"
MODEL = "orangutan-dashboard-engineer"

CATEGORIES = ["trade", "translocation_rescue", "killing", "habitat_conservation", "other_not_relevant"]

SCHEMA = {
    "type": "object",
    "properties": {
        "category": {"type": "string", "enum": CATEGORIES},
        "summary": {"type": "string"},
        "date": {"type": "string"},
        "location": {"type": "string"},
        "species_mentioned": {"type": "string"},
        "confidence": {"type": "string", "enum": ["low", "medium", "high"]},
    },
    "required": ["category", "summary", "confidence"],
}

PROMPT_TEMPLATE = """You are drafting a candidate record for a human reviewer — you are \
NOT publishing anything, and the reviewer will discard anything wrong or unclear. Be \
conservative: if the article isn't really about orangutan trade/trafficking, a \
translocation or rescue/rehabilitation, an orangutan being killed, or a concrete \
habitat/conservation action, classify it as "other_not_relevant" rather than stretching to \
fit a category.

Categories:
- trade: poaching, trafficking, illegal pet trade, seizures/confiscations of orangutans
- translocation_rescue: an orangutan being rescued, translocated, released, or rehabilitated
- killing: an orangutan being killed or found dead due to human causes
- habitat_conservation: a specific, concrete action for orangutan habitat or protection \
  — e.g. an ecological corridor, canopy bridges, habitat restoration/replanting, a new or \
  expanded protected area, a named conservation programme being launched
- other_not_relevant: anything else (general commentary, deforestation stories with no \
  specific conservation action, unrelated topics)

The article may be in Indonesian or another language; always write the summary, \
location and other fields in English.

Article title: {title}
Article text (may include site navigation noise — ignore that):
{text}

Extract: category, a one-two sentence neutral summary of the specific incident (empty \
string if other_not_relevant), the date if stated in the text (any format you find it \
in), the location if stated, the orangutan species if named, and your confidence."""

# Some sites (Mongabay in particular) block a scripted fetch with a 403 even
# though the article itself is an ordinary public page — a human clicking the
# same link gets it fine. Rather than silently dropping these, classify from
# the headline alone so a linked draft still reaches the reviewer, who can
# read the real article themselves before approving. Confidence is forced to
# "low" afterwards regardless of what the model reports here (see
# extract_one) — a title is a much weaker signal than the real text.
TITLE_ONLY_PROMPT_TEMPLATE = """You are drafting a candidate record for a human reviewer — you \
are NOT publishing anything, and the reviewer will discard anything wrong or unclear. The \
article's full text could not be fetched, so you only have its title — be extra conservative: \
if the title doesn't clearly indicate orangutan trade/trafficking, a translocation or \
rescue/rehabilitation, an orangutan being killed, or a concrete habitat/conservation action, \
classify it as "other_not_relevant" rather than guessing.

Categories:
- trade: poaching, trafficking, illegal pet trade, seizures/confiscations of orangutans
- translocation_rescue: an orangutan being rescued, translocated, released, or rehabilitated
- killing: an orangutan being killed or found dead due to human causes
- habitat_conservation: a specific, concrete action for orangutan habitat or protection \
  — e.g. an ecological corridor, canopy bridges, habitat restoration/replanting, a new or \
  expanded protected area, a named conservation programme being launched
- other_not_relevant: anything else (general commentary, deforestation stories with no \
  specific conservation action, unrelated topics)

The title may be in Indonesian or another language; always write the summary, location and \
other fields in English.

Article title: {title}

Extract: category, a one-two sentence neutral summary if the title itself describes a \
specific incident (empty string if other_not_relevant or if the title is too vague to \
summarize), the date if stated in the title, the location if stated, the orangutan species \
if named, and your confidence (this will be overridden to "low" regardless, since a title \
alone is weak evidence)."""


def draft_id(url: str) -> str:
    return hashlib.sha256(url.encode("utf-8")).hexdigest()[:16]


def extract_one(article: dict) -> dict | None:
    text = article.get("text")
    if not text:
        html = fetch(article["url"])
        text = extract_text(html, article["url"])["text"] if html else ""
    text = text[:3500]
    title_only = not text
    if title_only:
        prompt = TITLE_ONLY_PROMPT_TEMPLATE.format(title=article.get("title", "Untitled"))
    else:
        prompt = PROMPT_TEMPLATE.format(title=article.get("title", "Untitled"), text=text)
    try:
        resp = requests.post(
            OLLAMA_URL,
            # think: false matters here, not just for speed — a thinking model
            # (current base: qwen3.6) puts the schema-constrained JSON in the
            # "thinking" field instead of "response" when thinking is left on,
            # so `response` comes back empty and json.loads() below fails on
            # every single article. Found 2026-11-25 right after a model
            # switch broke this silently (see CLAUDE.md's local model policy).
            json={"model": MODEL, "prompt": prompt, "stream": False, "format": SCHEMA, "think": False},
            timeout=180,
        )
        resp.raise_for_status()
        raw = resp.json().get("response", "")
        parsed = json.loads(raw)
    except (requests.RequestException, ValueError, json.JSONDecodeError) as exc:
        print(f"    WARNING: extraction failed for {article.get('url')}: {exc}", file=sys.stderr)
        return None

    if parsed.get("category") not in CATEGORIES:
        return None

    summary = parsed.get("summary", "")
    confidence = parsed.get("confidence", "low")
    if title_only:
        confidence = "low"
        note = "(article text could not be fetched automatically — verify via the link before approving.)"
        summary = f"{summary} {note}".strip() if summary else note

    return {
        "id": draft_id(article["url"]),
        "org": article.get("org"),
        "source_kind": article.get("source_kind"),
        "url": article["url"],
        "title": article.get("title"),
        "date_hint": article.get("date_hint"),
        "category": parsed["category"],
        "summary": summary,
        "date": parsed.get("date") or article.get("date_hint"),
        "location": parsed.get("location") or None,
        "species_mentioned": parsed.get("species_mentioned") or None,
        "confidence": confidence,
        "reviewed": False,
        "decision": None,
    }


def save(drafts_file: Path, drafts: dict, not_relevant_file: Path, not_relevant: set) -> None:
    drafts_file.parent.mkdir(parents=True, exist_ok=True)
    # The review page may have approved/rejected records since we loaded the
    # file: the copy on disk wins for every record it has; we only add new ones.
    for attempt in range(5):  # the review server may be mid-write
        try:
            if drafts_file.exists():
                drafts.update({d["id"]: d for d in json.loads(drafts_file.read_text(encoding="utf-8"))})
            break
        except ValueError:
            time.sleep(0.5)
    # Write-then-rename, so the review page never reads a half-written file.
    tmp = drafts_file.with_suffix(".tmp")
    tmp.write_text(json.dumps(list(drafts.values()), ensure_ascii=False, indent=None), encoding="utf-8")
    tmp.replace(drafts_file)
    not_relevant_file.write_text(json.dumps(sorted(not_relevant)))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__,
                                      formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--raw-file", type=Path, default=DEFAULT_RAW_FILE)
    parser.add_argument("--drafts-file", type=Path, default=DEFAULT_DRAFTS_FILE)
    parser.add_argument("--skip-not-relevant", action="store_true", default=True,
                        help="Drop other_not_relevant drafts instead of keeping them "
                             "for review (default: on, since they add review-queue noise).")
    parser.add_argument("--keep-not-relevant", dest="skip_not_relevant", action="store_false")
    args = parser.parse_args()

    if not args.raw_file.exists():
        sys.exit(f"{args.raw_file} not found — run scripts/scrape_social.py first.")
    articles = json.loads(args.raw_file.read_text(encoding="utf-8"))

    not_relevant_file = args.drafts_file.parent / "not_relevant_ids.json"
    not_relevant = set(json.loads(not_relevant_file.read_text())) if not_relevant_file.exists() else set()
    existing: dict[str, dict] = {}
    if args.drafts_file.exists():
        for d in json.loads(args.drafts_file.read_text(encoding="utf-8")):
            existing[d["id"]] = d

    print(f"Extracting from {len(articles)} article(s) via local model ({MODEL})...")
    new_count = 0
    skipped_existing = 0
    for i, article in enumerate(articles, 1):
        did = draft_id(article["url"])
        if did in existing or did in not_relevant:
            skipped_existing += 1
            continue
        print(f"  [{i}/{len(articles)}] {article.get('org')}: {article.get('title', '')[:60]}")
        draft = extract_one(article)
        if draft is None:
            continue
        if args.skip_not_relevant and draft["category"] == "other_not_relevant":
            not_relevant.add(did)
            continue
        existing[draft["id"]] = draft
        new_count += 1
        save(args.drafts_file, existing, not_relevant_file, not_relevant)  # reviewable as they come

    save(args.drafts_file, existing, not_relevant_file, not_relevant)
    all_drafts = list(existing.values())

    print(f"\n{new_count} new draft(s), {skipped_existing} already extracted, "
          f"{len(all_drafts)} total in {args.drafts_file}")
    by_cat: dict[str, int] = {}
    for d in all_drafts:
        by_cat[d["category"]] = by_cat.get(d["category"], 0) + 1
    for cat, n in sorted(by_cat.items()):
        print(f"  {cat}: {n}")
    print("\nAll drafts are unreviewed. Run scripts/review_server.py to approve/reject "
          "before anything is published.")


if __name__ == "__main__":
    main()
