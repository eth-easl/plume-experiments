#!/bin/bash
set -euo pipefail

readonly venv_path="$HOME/duckdb_venv"

if [ ! -f "$venv_path/bin/activate" ]; then
  if [ -d "$venv_path" ]; then
    echo "Did not find venv activate but venv path '$venv_path' is already present"
    exit -1
  fi

  sudo apt update
  sudo apt install -y python3 python3-pip python3-venv

  python3 -m venv "$venv_path"
  source "$venv_path/bin/activate"
  pip install duckdb

  echo "venv is setup. Activate using 'source \"$venv_path/bin/activate\"'"
else
  echo "venv is already setup. Activate using 'source \"$venv_path/bin/activate\"'"
fi

