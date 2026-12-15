"""Solve and install emscripten environments.

The solving is done by mambajs (``mambajs create-lock``), which produces a lock
file. Packages from that lock are then downloaded (with a local cache) and
installed in a local prefix, from which the kernels and JupyterLab extensions
are taken. The packages themselves are served as they are, and installed in the
browser by mambajs.
"""

import base64
import csv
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
from pathlib import Path
from tempfile import mkdtemp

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


# ---------------------------------------------------------------------------
# Conda packages
# ---------------------------------------------------------------------------


def _safe_extractall(tar, dest):
    # The "tar" filter keeps symlinks and permissions, but refuses members
    # that would end-up outside of dest
    if hasattr(tarfile, "tar_filter"):
        tar.extractall(dest, filter="tar")
    else:  # pragma: no cover
        tar.extractall(dest)


def _zstd_decompress(data):
    try:
        from compression import zstd  # Python >= 3.14

        return zstd.decompress(data)
    except ImportError:
        import zstandard

        return zstandard.ZstdDecompressor().decompressobj().decompress(data)


def extract_conda_package(archive, dest):
    """Extract a .conda or .tar.bz2 package to dest."""
    archive = Path(archive)
    dest = Path(dest)
    dest.mkdir(parents=True, exist_ok=True)

    if archive.name.endswith(".tar.bz2"):
        with tarfile.open(archive, "r:bz2") as tar:
            _safe_extractall(tar, dest)
    elif archive.name.endswith(".conda"):
        with zipfile.ZipFile(archive) as zf:
            for member in zf.namelist():
                if member.endswith(".tar.zst"):
                    data = _zstd_decompress(zf.read(member))
                    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
                        _safe_extractall(tar, dest)
    else:
        raise RuntimeError(f"Unsupported package format: {archive.name}")


def _extracted_package(archive, cache_dir):
    """Extract the package in the cache (if not done already), returns the extracted dir."""
    stem = archive.name.removesuffix(".tar.bz2").removesuffix(".conda")
    extracted = Path(cache_dir) / stem
    if (extracted / "info" / "index.json").is_file():
        return extracted

    tmp = Path(mkdtemp(prefix=f".{stem}-", dir=cache_dir))
    try:
        extract_conda_package(archive, tmp)
        shutil.rmtree(extracted, ignore_errors=True)
        os.replace(tmp, extracted)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    return extracted


def _replace_prefix(data, placeholder, new_prefix, file_mode):
    placeholder = placeholder.encode("utf-8")
    new_prefix = new_prefix.encode("utf-8")

    if file_mode == "binary":
        # Null-terminated strings, keep the same length by padding with null bytes
        padding = len(placeholder) - len(new_prefix)
        if padding < 0:
            return data

        def replace(match):
            return new_prefix + match.group(1) + b"\0" * padding + b"\0"

        return re.sub(re.escape(placeholder) + rb"([^\0]*?)\0", replace, data)

    return data.replace(placeholder, new_prefix)


def _read_paths(extracted):
    paths_json = extracted / "info" / "paths.json"
    if paths_json.is_file():
        return json.loads(paths_json.read_text(encoding="utf-8"))["paths"]

    files = extracted / "info" / "files"
    if files.is_file():
        return [
            {"_path": line.strip()}
            for line in files.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    return []


def _is_noarch_python(extracted, index):
    noarch = index.get("noarch")
    if noarch == "python":
        return True

    link_json = extracted / "info" / "link.json"
    if link_json.is_file():
        link = json.loads(link_json.read_text(encoding="utf-8"))
        return (link.get("noarch") or {}).get("type") == "python"

    return False


def link_conda_package(
    extracted, prefix, filename, pkg, url, channel_url, python_version
):
    """Install an extracted conda package in the prefix, and write its conda-meta record."""
    extracted = Path(extracted)
    prefix = Path(prefix)

    index = json.loads((extracted / "info" / "index.json").read_text(encoding="utf-8"))
    noarch_python = _is_noarch_python(extracted, index)

    if noarch_python and python_version is None:
        raise RuntimeError(
            f"Cannot install the noarch Python package {filename} without Python in the environment"
        )

    files = []
    for entry in _read_paths(extracted):
        path = entry["_path"]
        if entry.get("path_type") == "directory":
            continue

        target = path
        if noarch_python:
            if path.startswith("site-packages/"):
                target = f"lib/python{python_version}/{path}"
            elif path.startswith("python-scripts/"):
                target = f"bin/{path.removeprefix('python-scripts/')}"

        src = extracted / path
        dest = prefix / target
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.is_symlink() or dest.exists():
            dest.unlink()

        if src.is_symlink():
            os.symlink(os.readlink(src), dest)
        elif not src.exists():
            continue
        elif entry.get("prefix_placeholder"):
            # Relocate to the actual prefix (like conda/micromamba): the kernel.json
            # files point to the kernel binaries in the prefix
            data = _replace_prefix(
                src.read_bytes(),
                entry["prefix_placeholder"],
                str(prefix.resolve()),
                entry.get("file_mode", "text"),
            )
            dest.write_bytes(data)
            shutil.copymode(src, dest)
        else:
            shutil.copy2(src, dest)

        files.append(target)

    record = dict(index)
    record.update(
        fn=filename,
        url=url,
        channel=channel_url,
        files=files,
        subdir=pkg.get("subdir", index.get("subdir", "")),
        md5=(pkg.get("hash") or {}).get("md5", ""),
        sha256=(pkg.get("hash") or {}).get("sha256", ""),
        size=pkg.get("size", 0),
    )
    record.setdefault("depends", [])

    conda_meta = prefix / "conda-meta"
    conda_meta.mkdir(parents=True, exist_ok=True)
    meta_name = f"{index['name']}-{index['version']}-{index['build']}.json"
    (conda_meta / meta_name).write_text(json.dumps(record, indent=2), encoding="utf-8")


# ---------------------------------------------------------------------------
# Wheels
# ---------------------------------------------------------------------------


def _record_hash(data):
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=")
    return f"sha256={digest.decode('ascii')}"


def install_wheel(wheel, prefix, python_version, allow_binary=True):
    """Install a wheel in the prefix.

    The wheel is installed "manually" (rather than using pip) since pip refuses to
    install wheels for another platform/Python than the host one.
    """
    prefix = Path(prefix)
    site_packages = prefix / "lib" / f"python{python_version}" / "site-packages"

    with zipfile.ZipFile(wheel) as zf:
        names = [name for name in zf.namelist() if not name.endswith("/")]
        dist_infos = {
            name.split("/", 1)[0]
            for name in names
            if name.split("/", 1)[0].endswith(".dist-info")
        }
        if len(dist_infos) != 1:
            raise RuntimeError(f"Invalid wheel {Path(wheel).name}: cannot find its .dist-info")
        dist_info = dist_infos.pop()
        data_dir = dist_info.removesuffix(".dist-info") + ".data"
        dist_name = dist_info.removesuffix(".dist-info").split("-")[0]

        scheme_dirs = {
            "purelib": site_packages,
            "platlib": site_packages,
            "scripts": prefix / "bin",
            "data": prefix,
            "headers": prefix / "include" / f"python{python_version}" / dist_name,
        }

        if not allow_binary:
            for name in names:
                if Path(name).suffix in BINARY_EXTENSIONS or ".so." in Path(name).name:
                    raise RuntimeError(
                        f"Cannot install binary PyPI package {Path(wheel).name} ({name}), "
                        "only pure Python packages are supported"
                    )

        record = []
        for name in names:
            if name in (f"{dist_info}/RECORD", f"{dist_info}/INSTALLER"):
                continue

            if name.startswith(f"{data_dir}/"):
                _, scheme, rest = name.split("/", 2)
                if scheme not in scheme_dirs:
                    raise RuntimeError(f"Unknown wheel data scheme '{scheme}' in {Path(wheel).name}")
                dest = scheme_dirs[scheme] / rest
            else:
                dest = site_packages / name

            data = zf.read(name)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)

            record.append(
                (
                    Path(os.path.relpath(dest, site_packages)).as_posix(),
                    _record_hash(data),
                    str(len(data)),
                )
            )

    # Mark the package as installed by pip (empack relies on it when packing a prefix)
    installer = site_packages / dist_info / "INSTALLER"
    installer.write_text("pip\n", encoding="utf-8")
    record.append((f"{dist_info}/INSTALLER", "", ""))
    record.append((f"{dist_info}/RECORD", "", ""))

    with open(site_packages / dist_info / "RECORD", "w", newline="", encoding="utf-8") as f:
        csv.writer(f).writerows(record)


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


# ---------------------------------------------------------------------------
# Lock installation
# ---------------------------------------------------------------------------


def lock_python_version(lock):
    for pkg in lock.get("packages", {}).values():
        if pkg["name"] == "python":
            major, minor = pkg["version"].split(".")[:2]
            return f"{major}.{minor}"
    return None


def install_lock(lock, prefix, cache_dir=None, log=None):
    """Download and install all the packages from a mambajs lock into prefix.

    Returns the Python version of the environment (if any) and the downloaded
    files, as a dict {lock filename: local path}.
    """
    prefix = Path(prefix)
    prefix.mkdir(parents=True, exist_ok=True)

    cache_dir = Path(cache_dir) if cache_dir is not None else default_cache_dir()
    pkgs_dir = cache_dir / "pkgs"
    wheels_dir = cache_dir / "wheels"
    pkgs_dir.mkdir(parents=True, exist_ok=True)
    wheels_dir.mkdir(parents=True, exist_ok=True)

    python_version = lock_python_version(lock)
    packages = lock.get("packages", {})
    pip_packages = lock.get("pipPackages", {})

    if pip_packages and python_version is None:
        raise RuntimeError("Python needs to be installed for installing pip dependencies")

    def fetch_conda(item):
        filename, pkg = item
        urls = package_urls(lock, filename, pkg)
        archive = _download(urls, pkgs_dir / filename, pkg, log)
        return filename, pkg, urls[0], _extracted_package(archive, pkgs_dir)

    def fetch_wheel(item):
        filename, pkg = item
        return _download([pkg["url"]], wheels_dir / filename, pkg, log)

    if log is not None:
        log.info(
            f"[xeus] Downloading {len(packages)} conda packages and {len(pip_packages)} pip packages"
        )

    with ThreadPoolExecutor(DOWNLOAD_WORKERS) as executor:
        extracted = list(executor.map(fetch_conda, packages.items()))
        wheels = list(executor.map(fetch_wheel, pip_packages.items()))

    for filename, pkg, url, extracted_dir in extracted:
        channel_url = channel_urls(lock, pkg["channel"])[0]
        link_conda_package(
            extracted_dir, prefix, filename, pkg, url, channel_url, python_version
        )

    for wheel in wheels:
        install_wheel(wheel, prefix, python_version)

    files = {filename: pkgs_dir / filename for filename in packages}
    files.update({wheel.name: wheel for wheel in wheels})

    return python_version, files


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
