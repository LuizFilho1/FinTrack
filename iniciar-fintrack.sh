#!/bin/bash

cd "$HOME/Documentos/FinTrack" || exit 1

export GOOGLE_APPLICATION_CREDENTIALS="$HOME/.config/fintrack/firebase-admin.json"
export GOOGLE_CLOUD_PROJECT="fintrack-33b65"

python3 server.py
