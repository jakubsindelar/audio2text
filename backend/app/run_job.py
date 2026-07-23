"""Vstupní bod job procesu: python -m app.run_job <record_id>."""
import logging
import sys

from . import transcribe

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s job %(message)s")
    transcribe.run_job(int(sys.argv[1]))
