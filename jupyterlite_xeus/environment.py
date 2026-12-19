"""Solve and install emscripten environments.

The solving is done by mambajs (``mambajs create-lock``), which produces a lock
file. Packages from that lock are installed in the browser by mambajs. At build
time, they are downloaded (with a local cache) only to extract the few files that
are needed: kernel specs and binaries, and JupyterLab extensions. Depending on
the `package_download` option, they are then served as they are.
"""

import bz2
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from functools import partial
from pathlib import Path

import requests
import yaml

from .constants import DEFAULT_CHANNELS

PLATFORMS = ["emscripten-wasm32", "emscripten-wasm64"]
DEFAULT_PLATFORM = "emscripten-wasm32"

# File extensions that cannot be installed from a locally built Python package,
# since they would be compiled for the host and not for the browser
BINARY_EXTENSIONS = [".so", ".a", ".dylib", ".lib", ".exe", ".dll", ".pyd"]

DOWNLOAD_WORKERS = 8
DOWNLOAD_CHUNK_SIZE = 1 << 20


# ---------------------------------------------------------------------------
# Solving with mambajs
# ---------------------------------------------------------------------------


def _mambajs_command():
    """Return the command for running the mambajs CLI."""
    try:
        from mambajs.cli import BIN

        if BIN.exists():
            return [str(BIN)]
    except ImportError:
        pass

    exe = shutil.which("mambajs")
    if exe:
        return [exe]

    raise RuntimeError(
        "mambajs is needed for solving the emscripten environment. "
        "Please install it with `pip install mambajs` or `conda install -c conda-forge mambajs`."
    )


def split_dependencies(env_file_content, env_file_location):
    """Split the environment file dependencies.

    Returns the conda specs, the pip specs to resolve from PyPI and the local pip
    packages (paths relative to the environment file, resolved).
    """
    specs = []
    pip_specs = []
    local_pip_packages = []

    for dependency in env_file_content.get("dependencies", []) or []:
        if isinstance(dependency, str):
            specs.append(dependency)
        elif isinstance(dependency, dict) and "pip" in dependency:
            for pip_dependency in dependency["pip"] or []:
                local_path = Path(env_file_location) / pip_dependency
                if local_path.exists():
                    local_pip_packages.append(local_path.resolve())
                else:
                    pip_specs.append(pip_dependency)

    return specs, pip_specs, local_pip_packages


def _mambajs_error_message(output):
    errors = [
        line.removeprefix("error:").strip()
        for line in output.splitlines()
        if line.startswith("error:")
    ]
    if errors:
        return "\n".join(errors)
    return "\n".join(output.strip().splitlines()[-20:])


def solve_environment(
    env_name, specs, pip_specs, channels, platform, workdir, log=None
):
    """Solve the environment with mambajs, returns the lock as a dict."""
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)

    dependencies = list(specs)
    if pip_specs:
        dependencies.append({"pip": list(pip_specs)})

    env_file = workdir / f"{env_name}-environment.yml"
    lock_file = workdir / f"{env_name}-lock.json"
    env_file.write_text(
        yaml.safe_dump(
            {"name": env_name, "channels": list(channels), "dependencies": dependencies}
        ),
        encoding="utf-8",
    )

    if log is not None:
        log.info(f"[xeus] Solving environment '{env_name}' with mambajs")

    result = subprocess.run(
        [
            *_mambajs_command(),
            "create-lock",
            str(env_file),
            str(lock_file),
            "--platform",
            platform,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )

    if result.returncode != 0 or not lock_file.exists():
        raise RuntimeError(
            f"Failed to solve the environment '{env_name}' with mambajs:\n"
            f"{_mambajs_error_message(result.stdout)}"
        )

    if log is not None:
        log.debug(result.stdout)

    return json.loads(lock_file.read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------
# Downloading
# ---------------------------------------------------------------------------


def default_cache_dir():
    if os.environ.get("JUPYTERLITE_XEUS_CACHE_DIR"):
        return Path(os.environ["JUPYTERLITE_XEUS_CACHE_DIR"])

    from platformdirs import user_cache_dir

    return Path(user_cache_dir("jupyterlite-xeus"))


def channel_urls(lock, channel):
    """The URLs (main one first, then mirrors) of a lock channel."""
    mirrors = lock.get("channelInfo", {}).get(channel)
    if mirrors:
        return [mirror["url"].rstrip("/") for mirror in mirrors]
    if re.match(r"^https?://", channel):
        return [channel.rstrip("/")]
    raise RuntimeError(
        f"Unknown channel '{channel}', known channels are {list(lock.get('channelInfo', {}))}"
    )


def package_urls(lock, filename, pkg):
    return [
        f"{url}/{pkg['subdir']}/{filename}" if pkg.get("subdir") else f"{url}/{filename}"
        for url in channel_urls(lock, pkg["channel"])
    ]


def _file_matches(path, pkg):
    if not path.is_file():
        return False

    expected = (pkg.get("hash") or {}).get("sha256")
    if not expected:
        return True

    sha256 = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(DOWNLOAD_CHUNK_SIZE), b""):
            sha256.update(chunk)
    return sha256.hexdigest() == expected


def _download(urls, dest, pkg, log=None):
    """Download a file to dest (if not already cached), checking its sha256."""
    dest = Path(dest)
    if _file_matches(dest, pkg):
        return dest

    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_dest = dest.with_name(f"{dest.name}.{os.getpid()}.part")

    errors = []
    for url in urls:
        try:
            if log is not None:
                log.debug(f"[xeus] Downloading {url}")
            with requests.get(url, stream=True, timeout=60) as response:
                response.raise_for_status()
                with open(tmp_dest, "wb") as f:
                    for chunk in response.iter_content(DOWNLOAD_CHUNK_SIZE):
                        f.write(chunk)
        except requests.RequestException as e:
            errors.append(f"{url}: {e}")
            continue

        if not _file_matches(tmp_dest, pkg):
            errors.append(f"{url}: checksum mismatch")
            tmp_dest.unlink(missing_ok=True)
            continue

        os.replace(tmp_dest, dest)
        return dest

    tmp_dest.unlink(missing_ok=True)
    raise RuntimeError(f"Failed to download {dest.name}:\n" + "\n".join(errors))


def download_packages(lock, cache_dir=None, log=None):
    """Download all the packages (conda packages and wheels) of a mambajs lock.

    Returns the downloaded files, as a dict {lock filename: local path}.
    """
    cache_dir = Path(cache_dir) if cache_dir is not None else default_cache_dir()
    pkgs_dir = cache_dir / "pkgs"
    wheels_dir = cache_dir / "wheels"

    packages = lock.get("packages", {})
    pip_packages = lock.get("pipPackages", {})

    def fetch_conda(item):
        filename, pkg = item
        urls = package_urls(lock, filename, pkg)
        return filename, _download(urls, pkgs_dir / filename, pkg, log)

    def fetch_wheel(item):
        filename, pkg = item
        return filename, _download([pkg["url"]], wheels_dir / filename, pkg, log)

    if log is not None:
        log.info(
            f"[xeus] Downloading {len(packages)} conda packages and {len(pip_packages)} pip packages"
        )

    with ThreadPoolExecutor(DOWNLOAD_WORKERS) as executor:
        files = dict(executor.map(fetch_conda, packages.items()))
        files.update(executor.map(fetch_wheel, pip_packages.items()))

    return files


# ---------------------------------------------------------------------------
# Build assets
# ---------------------------------------------------------------------------
# Packages are installed in the browser by mambajs. At build time, only a few of
# their files are needed: the kernel specs, the kernel binaries and shared libraries
# they reference, and the JupyterLab extensions.

KERNELS_DIR = "share/jupyter/kernels/"
LABEXTENSIONS_DIR = "share/jupyter/labextensions/"
# Shared library loaded by all xeus kernels
LIBXEUS = "lib/libxeus.so"


def _zstd_decompress(data):
    try:
        from compression import zstd  # Python >= 3.14

        return zstd.decompress(data)
    except ImportError:
        import zstandard

        return zstandard.ZstdDecompressor().decompressobj().decompress(data)


def _read_tar_member(tar, member):
    try:
        # Follows symlinks and hardlinks to files of the archive
        fobj = tar.extractfile(member)
    except KeyError:
        return None
    return fobj.read() if fobj is not None else None


@contextmanager
def _package_files(archive):
    """Files of a conda package or wheel, as a dict {path in the environment: read function}."""
    archive = Path(archive)

    if archive.name.endswith(".whl"):
        with zipfile.ZipFile(archive) as zf:
            files = {}
            for member in zf.namelist():
                parts = member.split("/", 2)
                # Only the "data" files of a wheel are installed outside of site-packages,
                # relative to the environment root
                if (
                    len(parts) == 3
                    and parts[0].endswith(".data")
                    and parts[1] == "data"
                    and not member.endswith("/")
                ):
                    files[parts[2]] = partial(zf.read, member)
            yield files
        return

    if archive.name.endswith(".tar.bz2"):
        data = bz2.decompress(archive.read_bytes())
    elif archive.name.endswith(".conda"):
        with zipfile.ZipFile(archive) as zf:
            members = [
                m for m in zf.namelist() if m.startswith("pkg-") and m.endswith(".tar.zst")
            ]
            data = _zstd_decompress(zf.read(members[0])) if members else None
    else:
        raise RuntimeError(f"Unsupported package format: {archive.name}")

    if data is None:
        yield {}
        return

    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
        yield {
            member.name: partial(_read_tar_member, tar, member)
            for member in tar.getmembers()
            if member.isfile() or member.issym() or member.islnk()
        }


def _write_file(dest_dir, path, data):
    dest = (Path(dest_dir) / path).resolve()
    if not dest.is_relative_to(Path(dest_dir).resolve()):
        raise RuntimeError(f"Refusing to extract {path} outside of {dest_dir}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)


def _extract_files(archive, dest_dir, wanted):
    """Extract the files of a package for which wanted(path) is True.

    Returns all the paths of the package.
    """
    with _package_files(archive) as files:
        for path, read in files.items():
            if wanted(path):
                data = read()
                if data is not None:
                    _write_file(dest_dir, path, data)
        return set(files)


def _kernel_files(dest_dir):
    """Files referenced by the kernel specs extracted in dest_dir."""
    needed = set()
    for kernel_json in (Path(dest_dir) / KERNELS_DIR).glob("*/kernel.json"):
        kernel_spec = json.loads(kernel_json.read_text(encoding="utf-8"))
        argv = kernel_spec.get("argv") or []
        if argv:
            # The path is not relocated, only its name matters
            binary = Path(argv[0]).name
            needed.update(f"bin/{binary}{ext}" for ext in (".js", ".wasm", ".data"))
        shared = (kernel_spec.get("metadata") or {}).get("shared") or {}
        needed.update(shared.values())
    return needed


def extract_build_assets(archives, dest_dir):
    """Extract the files needed at build time from packages (conda packages or wheels).

    dest_dir is laid out like an environment prefix, but only contains the kernel
    specs, the kernel binaries and shared libraries, and the JupyterLab extensions.
    """
    dest_dir = Path(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)

    def first_pass(archive):
        return archive, _extract_files(
            archive,
            dest_dir,
            lambda path: path.startswith((KERNELS_DIR, LABEXTENSIONS_DIR))
            or path == LIBXEUS,
        )

    with ThreadPoolExecutor(DOWNLOAD_WORKERS) as executor:
        contents = list(executor.map(first_pass, archives))

    # Now that we know the kernels, extract their binaries and shared libraries
    needed = _kernel_files(dest_dir)
    for archive, paths in contents:
        if paths & needed:
            _extract_files(archive, dest_dir, lambda path: path in needed)


LICENSES_DIR = "info/licenses/"


def extract_licenses(archive, dest_dir):
    """Extract the license files of a conda package (info/licenses) into dest_dir."""
    archive = Path(archive)

    if archive.name.endswith(".tar.bz2"):
        data = bz2.decompress(archive.read_bytes())
    elif archive.name.endswith(".conda"):
        # The metadata of .conda packages, including licenses, is in a separate archive
        with zipfile.ZipFile(archive) as zf:
            members = [
                m for m in zf.namelist() if m.startswith("info-") and m.endswith(".tar.zst")
            ]
            if not members:
                return
            data = _zstd_decompress(zf.read(members[0]))
    else:
        # Wheels keep their licenses in their dist-info
        return

    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
        for member in tar.getmembers():
            if member.name.startswith(LICENSES_DIR) and (member.isfile() or member.issym()):
                content = _read_tar_member(tar, member)
                if content is not None:
                    _write_file(dest_dir, member.name.removeprefix(LICENSES_DIR), content)


def check_pure_python_wheel(wheel):
    """Raise if a wheel contains compiled files."""
    with zipfile.ZipFile(wheel) as zf:
        for name in zf.namelist():
            if Path(name).suffix in BINARY_EXTENSIONS or ".so." in Path(name).name:
                raise RuntimeError(
                    f"Cannot install binary PyPI package {Path(wheel).name} ({name}), "
                    "only pure Python packages are supported"
                )


def build_local_wheels(paths, outdir, log=None):
    """Build wheels for local Python packages, returns the wheel paths."""
    if not paths:
        return []

    if log is not None:
        log.warning(
            "[xeus] Installing local pip packages. Note that you can only install "
            "pure-Python packages this way, and that their dependencies are not installed "
            "(add them to your environment file)."
        )

    outdir = Path(outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    before = set(outdir.glob("*.whl"))
    subprocess.run(
        [
            sys.executable,
            "-m",
            "pip",
            "wheel",
            *[str(path) for path in paths],
            "--no-deps",
            "--no-input",
            "--wheel-dir",
            str(outdir),
        ],
        check=True,
    )
    return sorted(set(outdir.glob("*.whl")) - before)


def local_wheel_lock_entry(wheel):
    """mambajs lock entry for a locally built wheel, its URL is the wheel filename
    (relative to the directory where it is served)."""
    wheel = Path(wheel)
    name, version = wheel.name.split("-")[:2]
    data = wheel.read_bytes()
    return {
        "name": name,
        "version": version,
        "url": wheel.name,
        "size": len(data),
        "registry": "PyPi",
        "hash": {
            "md5": hashlib.md5(data).hexdigest(),
            "sha256": hashlib.sha256(data).hexdigest(),
        },
    }


def pack_mount(host_path, mount_path, output):
    """Pack a file or a directory in a tar.gz archive, to be extracted under mount_path."""
    host_path = Path(host_path)
    # Paths in the archive are relative to the root of the emscripten file system
    mount_dir = Path(mount_path).as_posix().lstrip("/")

    with tarfile.open(output, "w:gz") as tar:
        if host_path.is_file():
            tar.add(host_path, arcname=f"{mount_dir}/{host_path.name}".lstrip("/"))
            return

        for root, _dirs, files in os.walk(host_path):
            for file in sorted(files):
                path = Path(root) / file
                rel_path = path.relative_to(host_path).as_posix()
                tar.add(path, arcname=f"{mount_dir}/{rel_path}".lstrip("/"))


def resolve_channels(env_file_content, default_channels):
    return list(
        env_file_content.get("channels") or default_channels or DEFAULT_CHANNELS
    )
