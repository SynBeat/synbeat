#!/usr/bin/env python3
"""Install the supported Hermes runtime into an explicit, persistent venv."""
import argparse
import pathlib
import shutil
import subprocess
import sys
import venv

HERMES_VERSION = "0.19.0"
REQUIREMENT = f"hermes-agent[acp,anthropic]=={HERMES_VERSION}"


def has_pip(python: pathlib.Path) -> bool:
    result = subprocess.run(
        [str(python), "-I", "-c", "import pip"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    return result.returncode == 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--venv", required=True, type=pathlib.Path, help="Persistent runtime directory (not a temporary directory)")
    args = parser.parse_args()
    if not (3, 11) <= sys.version_info[:2] <= (3, 13):
        parser.error("Use Python 3.11–3.13 to create the Hermes environment")
    root = args.venv.expanduser().absolute()
    # Do not overwrite arbitrary directories or modify a global Python install.
    if root.exists() and not root.is_dir():
        parser.error("Destination must be a directory")
    if root.exists() and any(root.iterdir()) and not (root / "pyvenv.cfg").is_file():
        parser.error("Destination is not an existing virtual environment; choose an empty directory")
    uv = shutil.which("uv")
    if not (root / "pyvenv.cfg").is_file():
        try:
            venv.EnvBuilder(with_pip=True).create(root)
        except Exception:
            if not uv:
                raise
            subprocess.run([uv, "venv", "--python", sys.executable, str(root)], check=True)
    python = root / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    subprocess.run([str(python), "-I", "-c", "import sys; assert (3,11) <= sys.version_info[:2] <= (3,13), 'Hermes requires Python 3.11–3.13'"], check=True)
    if has_pip(python) or not uv:
        subprocess.run([str(python), "-I", "-m", "pip", "install", REQUIREMENT], check=True)
        subprocess.run([str(python), "-I", "-m", "pip", "check"], check=True)
    else:
        subprocess.run([uv, "pip", "install", "--python", str(python), REQUIREMENT], check=True)
        subprocess.run([uv, "pip", "check", "--python", str(python)], check=True)
    subprocess.run([str(python), "-I", "-c", f"import importlib.metadata; assert importlib.metadata.version('hermes-agent') == '{HERMES_VERSION}'; import acp, anthropic"], check=True)
    print(f"Hermes ready. Set this in the Hub service environment:\nSYNBEAT_HERMES_PYTHON={python}")


if __name__ == "__main__":
    main()
