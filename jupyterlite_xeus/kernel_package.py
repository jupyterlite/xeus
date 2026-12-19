"""Generate a Python package (a wheel) shipping a prebuilt xeus environment.

The input is an environment file, whose name is the name of the generated package:

    name: jupyterlite-python-kernel
    channels:
      - https://prefix.dev/emscripten-forge-4x
      - https://prefix.dev/conda-forge
    dependencies:
      - xeus-python

The environment is solved with mambajs, and the lock is written next to the
environment file (`lock.json`). When the lock exists, it is used as it is so that
the generated package is reproducible: pass `--update-lock` to solve again.

Once installed with pip, jupyterlite-xeus serves the environment without solving or
downloading anything (see `jupyterlite_xeus.prebuilt`).

Usage:

    python -m jupyterlite_xeus.kernel_package kernels/jupyterlite-python-kernel/environment.yml --out-dir dist
"""

import argparse
import json
import logging
import re
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import yaml

from . import __version__
from .environment import (
    DEFAULT_PLATFORM,
    PLATFORMS,
    extract_build_assets,
    extract_licenses,
    download_packages,
    resolve_channels,
    solve_environment,
    split_dependencies,
)
from .prebuilt import (
    FORMAT_VERSION,
    LICENSES_DIR,
    LOCK,
    MANIFEST,
    PACKAGES_DIR,
    PREBUILT_DIR,
    PREFIX_DIR,
)

KERNELS_DIR = Path("share") / "jupyter" / "kernels"

# https://packaging.python.org/en/latest/specifications/name-normalization/
PACKAGE_NAME_RE = re.compile(r"^([A-Z0-9]|[A-Z0-9][A-Z0-9._-]*[A-Z0-9])$", re.IGNORECASE)

PYPROJECT = """\
[build-system]
requires = ["hatchling>=1.5.0"]
build-backend = "hatchling.build"

[project]
name = "{name}"
version = "{version}"
description = "{description}"
readme = "README.md"
requires-python = ">=3.10"
dependencies = ["{dependency}"]
classifiers = [
    "Framework :: Jupyter",
    "Programming Language :: Python :: 3",
]

[tool.hatch.build.targets.wheel]
packages = ["{module}"]

[tool.hatch.build.targets.wheel.shared-data]
"data" = "share/jupyter/{prebuilt_dir}/{name}"
"""

MODULE = '''\
"""{description}"""

from pathlib import Path

from jupyter_core.paths import jupyter_path

__version__ = "{version}"

ENV_NAME = "{name}"


def environment_path():
    """Path of the prebuilt environment installed by this package."""
    for data_dir in jupyter_path("{prebuilt_dir}"):
        path = Path(data_dir) / ENV_NAME
        if path.is_dir():
            return path
    return None
'''

README = """\
# {name}

{description}

This package ships a prebuilt environment for [jupyterlite-xeus](https://github.com/jupyterlite/xeus),
containing the following kernels: {kernels}.

```bash
pip install jupyterlite-core {name}
jupyter lite build
```

The kernel packages are included in this package, nothing is solved or downloaded
when building your JupyterLite deployment.

## Environment

{packages}

The license files of these packages are installed with them, in
`share/jupyter/{prebuilt_dir}/{name}/{licenses_dir}`.
"""


def read_environment_file(env_file):
    env_file = Path(env_file)
    content = yaml.safe_load(env_file.read_text(encoding="utf-8"))
    name = content.get("name")
    if not name or not PACKAGE_NAME_RE.match(name):
        raise ValueError(
            f"The environment name in {env_file} must be a valid Python package name, got {name!r}"
        )
    return content


def get_lock(env_file, update_lock=False, platform=DEFAULT_PLATFORM, log=None):
    """Return the lock of an environment file, solving the environment if needed.

    The lock is stored next to the environment file.
    """
    env_file = Path(env_file)
    content = read_environment_file(env_file)
    lock_file = env_file.parent / LOCK
    specs, pip_specs, local_pip_packages = split_dependencies(content, env_file.parent)

    if local_pip_packages:
        raise ValueError(
            f"Local pip packages are not supported in kernel packages ({env_file})"
        )

    if lock_file.exists() and not update_lock:
        lock = json.loads(lock_file.read_text(encoding="utf-8"))
        if sorted(lock.get("specs", [])) != sorted(specs) or lock.get("platform") != platform:
            raise RuntimeError(
                f"{lock_file} does not match {env_file} (specs or platform changed), "
                "run with --update-lock to solve the environment again"
            )
        return lock

    with TemporaryDirectory() as workdir:
        lock = solve_environment(
            content["name"],
            specs,
            pip_specs,
            resolve_channels(content, []),
            platform,
            workdir,
            log=log,
        )
    lock_file.write_text(json.dumps(lock, indent=2) + "\n", encoding="utf-8")
    return lock


def dependency_spec(version):
    """The jupyterlite-xeus versions that can serve the generated package."""
    major = version.split(".")[0]
    if not major.isdigit():
        return "jupyterlite-xeus"
    return f"jupyterlite-xeus>={version},<{int(major) + 1}"


def build_kernel_package(
    env_file,
    out_dir,
    version=__version__,
    update_lock=False,
    platform=DEFAULT_PLATFORM,
    cache_dir=None,
    log=None,
):
    """Generate the wheel of a kernel package from an environment file, returns its path."""
    env_file = Path(env_file)
    out_dir = Path(out_dir)
    name = read_environment_file(env_file)["name"]
    module = re.sub(r"[-.]+", "_", name).lower()
    lock = get_lock(env_file, update_lock=update_lock, platform=platform, log=log)
    files = download_packages(lock, cache_dir=cache_dir, log=log)

    with TemporaryDirectory() as tmp:
        project = Path(tmp) / name
        data = project / "data"

        extract_build_assets(files.values(), data / PREFIX_DIR)
        kernels = sorted(
            path.parent.name for path in (data / PREFIX_DIR / KERNELS_DIR).glob("*/kernel.json")
        )
        if not kernels:
            raise RuntimeError(f"The environment {env_file} does not contain any kernel")

        packages_dir = data / PACKAGES_DIR
        packages_dir.mkdir(parents=True)
        for filename, path in files.items():
            shutil.copyfile(path, packages_dir / filename)
            package = re.sub(r"\.(tar\.bz2|conda|whl)$", "", filename)
            extract_licenses(path, data / LICENSES_DIR / package)

        (data / LOCK).write_text(json.dumps(lock, indent=2), encoding="utf-8")
        manifest = {
            "format": FORMAT_VERSION,
            "name": name,
            "version": version,
            "platform": lock["platform"],
            "kernels": kernels,
        }
        (data / MANIFEST).write_text(json.dumps(manifest, indent=2), encoding="utf-8")

        description = f"Prebuilt {', '.join(kernels)} kernel environment for JupyterLite"
        fmt = dict(
            name=name,
            module=module,
            version=version,
            description=description,
            dependency=dependency_spec(version),
            prebuilt_dir=PREBUILT_DIR,
            licenses_dir=LICENSES_DIR,
            kernels=", ".join(f"`{kernel}`" for kernel in kernels),
            packages="\n".join(
                f"- {pkg['name']} {pkg['version']}"
                for pkg in sorted(
                    [*lock.get("packages", {}).values(), *lock.get("pipPackages", {}).values()],
                    key=lambda pkg: pkg["name"],
                )
            ),
        )
        (project / "pyproject.toml").write_text(PYPROJECT.format(**fmt), encoding="utf-8")
        (project / "README.md").write_text(README.format(**fmt), encoding="utf-8")
        (project / module).mkdir()
        (project / module / "__init__.py").write_text(MODULE.format(**fmt), encoding="utf-8")

        if log is not None:
            log.info(f"[xeus] Building the {name} wheel")

        out_dir.mkdir(parents=True, exist_ok=True)
        before = set(out_dir.glob("*.whl"))
        subprocess.run(
            [
                sys.executable,
                "-m",
                "pip",
                "wheel",
                str(project),
                "--no-deps",
                "--no-input",
                "--wheel-dir",
                str(out_dir),
            ],
            check=True,
        )

    wheels = sorted(set(out_dir.glob(f"{module}-{version}-*.whl")) - before)
    if len(wheels) != 1:
        raise RuntimeError(f"Expected one {name} wheel in {out_dir}, found {wheels}")
    return wheels[0]


def find_environment_files(paths):
    """Environment files from the given paths: a file, or a directory containing
    one sub-directory per kernel package (with an environment.yml file)."""
    env_files = []
    for path in map(Path, paths):
        if path.is_dir():
            env_files.extend(sorted(path.glob("*/environment.yml")))
        else:
            env_files.append(path)
    return env_files


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="python -m jupyterlite_xeus.kernel_package",
        description="Generate Python packages shipping prebuilt xeus kernel environments.",
    )
    parser.add_argument(
        "paths",
        nargs="+",
        help="Environment files, or directories with one environment.yml per sub-directory",
    )
    parser.add_argument("--out-dir", default="dist", help="Where to write the wheels")
    parser.add_argument(
        "--version", default=__version__, help="Version of the packages (default: %(default)s)"
    )
    parser.add_argument(
        "--update-lock", action="store_true", help="Solve the environments again"
    )
    parser.add_argument(
        "--lock-only",
        action="store_true",
        help="Only solve the environments and write their locks, without building the wheels",
    )
    parser.add_argument("--platform", default=DEFAULT_PLATFORM, choices=PLATFORMS)
    parser.add_argument("--cache-dir", default=None, help="Package cache directory")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    log = logging.getLogger("jupyterlite_xeus.kernel_package")

    env_files = find_environment_files(args.paths)
    if not env_files:
        parser.error(f"No environment file found in {args.paths}")

    for env_file in env_files:
        if args.lock_only:
            get_lock(env_file, update_lock=args.update_lock, platform=args.platform, log=log)
            log.info(f"[xeus] Wrote {env_file.parent / LOCK}")
            continue

        wheel = build_kernel_package(
            env_file,
            args.out_dir,
            version=args.version,
            update_lock=args.update_lock,
            platform=args.platform,
            cache_dir=args.cache_dir,
            log=log,
        )
        log.info(f"[xeus] Wrote {wheel} ({wheel.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
