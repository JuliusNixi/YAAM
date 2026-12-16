"""Search projection of marked transcripts using the canonical grammar.

One JSON-lines process per search worker, started only for marked content.
No rendering, provider calls or file access; EOF ends the process.
"""
import json
import sys

from engine.transcript import parse_transcript


def searchable_chunks(source):
    return (
        chunk["text"] for chunk in parse_transcript(source)
        if chunk["type"] == "md"
    )


def searchable_transcript(source):
    return "\n\n".join(searchable_chunks(source))


def main():
    for line in sys.stdin:
        try:
            sources = json.loads(line)
            result = {"texts": [searchable_transcript(source) for source in sources]}
        except Exception as error:
            result = {"error": str(error)}
        sys.stdout.write(json.dumps(result, ensure_ascii=True) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
