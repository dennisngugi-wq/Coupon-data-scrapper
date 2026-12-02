#!/usr/bin/env bash
# Start the local Costco coupon scraper used by the Chrome extension.
cd "$(dirname "$0")" && exec .venv/bin/python server.py
