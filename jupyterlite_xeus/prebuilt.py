"""Prebuilt environments, shipped by kernel packages (e.g. jupyterlite-python-kernel).

A kernel package installs an environment that was solved and downloaded when the
package was generated (see `jupyterlite_xeus.kernel_package`), under
`<jupyter data dir>/xeus/<env name>/`:

- `manifest.json`: the environment name, its platform and the layout format version
- `lock.json`: the mambajs lock of the environment
- `packages/`: the packages of the lock, as they are downloaded from their channel
- `prefix/`: the files needed at build time (kernel specs, kernel binaries and shared
  libraries, JupyterLab extensions), laid out like an environment prefix
- `licenses/`: the license files of the packages

At build time, XeusAddon serves them like an environment created from an environment
file, without solving or downloading anything.
"""

import json
from pathlib import Path

from jupyter_core.paths import jupyter_path

# Folder of the prebuilt environments, in the jupyter data directories
PREBUILT_DIR = "xeus"
MANIFEST = "manifest.json"
LOCK = "lock.json"
PACKAGES_DIR = "packages"
PREFIX_DIR = "prefix"
LICENSES_DIR = "licenses"

# Version of the layout above, to bump on incompatible changes
FORMAT_VERSION = 1


def find_prebuilt_environments(log=None):
    """Find the installed prebuilt environments, returns a dict {env name: path}.

    The jupyter data directories are searched in order of precedence: an environment
    found in several of them is taken from the first one.
    """
    environments = {}
    for data_dir in jupyter_path(PREBUILT_DIR):
        for manifest_file in sorted(Path(data_dir).glob(f"*/{MANIFEST}")):
            manifest = load_manifest(manifest_file.parent)
            if manifest.get("format") != FORMAT_VERSION:
                if log is not None:
                    log.warning(
                        f"[xeus] Ignoring the prebuilt environment in {manifest_file.parent}: "
                        f"its format ({manifest.get('format')}) is not supported by this "
                        f"version of jupyterlite-xeus (format {FORMAT_VERSION})"
                    )
                continue
            environments.setdefault(manifest["name"], manifest_file.parent)
    return environments


def load_manifest(path):
    return json.loads((Path(path) / MANIFEST).read_text(encoding="utf-8"))


def load_prebuilt_environment(path):
    """Load a prebuilt environment, returns its manifest, prefix, lock and package files."""
    path = Path(path)
    manifest = load_manifest(path)
    lock = json.loads((path / LOCK).read_text(encoding="utf-8"))

    files = {}
    for filename in [*lock.get("packages", {}), *lock.get("pipPackages", {})]:
        file = path / PACKAGES_DIR / filename
        if not file.is_file():
            raise RuntimeError(
                f"The prebuilt environment '{manifest['name']}' ({path}) is missing {filename}"
            )
        files[filename] = file

    return dict(manifest=manifest, prefix=path / PREFIX_DIR, lock=lock, files=files)
