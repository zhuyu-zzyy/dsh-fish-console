"""Probe the configured gateway with synthetic public inputs and save only capability evidence."""

import argparse
import json
import os
from pathlib import Path

from app.core.config import Settings
from app.stores.gateway_probe import probe
from app.stores.kimi import Kimi


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--record", action="store_true", help="Persist the result for this gateway configuration")
    args = parser.parse_args()
    settings = Settings.load()
    gateway = Kimi(settings.base_url, settings.api_key, settings.model)
    try:
        result = probe(gateway.client, gateway.model)
        result["profile_key"] = gateway.profile_key
        if args.record:
            from app.core.db import connect
            from app.crud.runtime import save_capabilities

            engine, sessions = connect(settings.database_url)
            try:
                with sessions.begin() as db:
                    save_capabilities(db, gateway.profile_key, result)
            finally:
                engine.dispose()
        if args.output:
            os.umask(0o077)
            args.output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            args.output.write_text(json.dumps(result, indent=2) + "\n")
        print(json.dumps(result))
    finally:
        gateway.close()


if __name__ == "__main__":
    main()
