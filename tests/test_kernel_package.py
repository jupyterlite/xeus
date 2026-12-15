"""Test generating kernel packages (e.g. jupyterlite-python-kernel) and serving them."""

import json
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

from jupyterlite_core.app import LiteStatusApp

from jupyterlite_xeus.add_on import XeusAddon
from jupyterlite_xeus.kernel_package import build_kernel_package, get_lock

ENV_NAME = "jupyterlite-test-kernel"
ENV_FILE = f"""\
name: {ENV_NAME}
channels:
  - https://prefix.dev/emscripten-forge-4x
  - https://prefix.dev/conda-forge
dependencies:
  - xeus-lua
"""


@pytest.fixture(scope="module")
def kernel_package(tmp_path_factory):
    """Generate the kernel package, and install it in a separate prefix."""
    tmp_path = tmp_path_factory.mktemp("kernel_package")
    env_file = tmp_path / "kernel" / "environment.yml"
    env_file.parent.mkdir()
    env_file.write_text(ENV_FILE)

    wheel = build_kernel_package(env_file, tmp_path / "dist", version="1.2.3")

    prefix = tmp_path / "prefix"
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "--no-deps", "--prefix", str(prefix), str(wheel)],
        check=True,
    )
    return dict(env_file=env_file, wheel=wheel, data_dir=prefix / "share" / "jupyter")


@pytest.fixture
def installed(kernel_package, monkeypatch):
    """Make the installed kernel package visible to jupyterlite-xeus."""
    monkeypatch.setenv("JUPYTER_PATH", str(kernel_package["data_dir"]))
    return kernel_package


def make_addon():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    return XeusAddon(app.lite_manager)


def test_lock(kernel_package):
    env_file = kernel_package["env_file"]
    lock_file = env_file.parent / "lock.json"
    assert lock_file.exists()

    lock = json.loads(lock_file.read_text())
    assert lock["specs"] == ["xeus-lua"]
    assert any(pkg["name"] == "xeus-lua" for pkg in lock["packages"].values())

    # The lock is reused as it is
    assert get_lock(env_file) == lock

    # Unless the environment file changed
    stale = env_file.parent.parent / "stale" / "environment.yml"
    stale.parent.mkdir()
    stale.write_text(ENV_FILE.replace("xeus-lua", "xeus-javascript"))
    (stale.parent / "lock.json").write_text(lock_file.read_text())
    with pytest.raises(RuntimeError, match="--update-lock"):
        get_lock(stale)


def test_wheel(kernel_package):
    wheel = kernel_package["wheel"]
    assert wheel.name == "jupyterlite_test_kernel-1.2.3-py3-none-any.whl"

    data = f"jupyterlite_test_kernel-1.2.3.data/data/share/jupyter/xeus/{ENV_NAME}"
    with zipfile.ZipFile(wheel) as zf:
        names = zf.namelist()
        manifest = json.loads(zf.read(f"{data}/manifest.json"))
        metadata = zf.read("jupyterlite_test_kernel-1.2.3.dist-info/METADATA").decode()

    assert manifest == {
        "format": 1,
        "name": ENV_NAME,
        "version": "1.2.3",
        "platform": "emscripten-wasm32",
        "kernels": ["xlua"],
    }
    assert f"{data}/prefix/share/jupyter/kernels/xlua/kernel.json" in names
    assert f"{data}/prefix/bin/xlua.wasm" in names
    assert any(name.startswith(f"{data}/packages/xeus-lua-") for name in names)
    assert any(name.startswith(f"{data}/licenses/xeus-lua-") for name in names)
    # Importable, for jupyter-releaser's checks
    assert "jupyterlite_test_kernel/__init__.py" in names
    assert "Requires-Dist: jupyterlite-xeus<2,>=1.2.3" in metadata


def test_serve_kernel_package(installed):
    addon = make_addon()

    steps = {step["name"]: step for step in addon.post_build(addon.manager)}

    target_path = Path(__file__).parent / "_output" / "xeus" / ENV_NAME
    action = steps[f"copy:{ENV_NAME}:xlua:binaries"]["actions"][1][1]
    assert action[1] == target_path / "bin" / "xlua.wasm"

    kernels_step = steps[f"copy:{Path(addon.cwd_name) / 'kernels.json'}"]
    kernels = json.loads(kernels_step["actions"][0][1][0].read_text())
    assert kernels == [dict(kernel="xlua", env_name=ENV_NAME, env_type="mambajs")]

    # Packages are served from the kernel package, as they are
    copies = [name for name in steps if name.startswith(f"xeus:{ENV_NAME}:copy:xeus-lua-")]
    assert len(copies) == 1
    source, dest = steps[copies[0]]["actions"][0][1]
    assert source.parent == installed["data_dir"] / "xeus" / ENV_NAME / "packages"
    assert dest.parent == target_path / "kernel_packages"

    env_meta_step = steps[f"xeus:{ENV_NAME}:copy:xeus_env.json"]
    env_meta = json.loads(env_meta_step["actions"][0][1][0].read_text())
    assert env_meta["package_download"] == "build"


def test_kernel_package_disabled(installed):
    addon = make_addon()
    addon.prebuilt_environments = []

    with pytest.raises(ValueError, match="kernel package"):
        for step in addon.post_build(addon.manager):
            pass


def test_kernel_package_not_installed(installed):
    addon = make_addon()
    addon.prebuilt_environments = ["jupyterlite-unknown-kernel"]

    with pytest.raises(ValueError, match="not found"):
        for step in addon.post_build(addon.manager):
            pass


def test_kernel_package_name_collision(installed, tmp_path):
    env_file = tmp_path / "environment.yml"
    env_file.write_text(ENV_FILE)

    addon = make_addon()
    addon.environment_file = [str(env_file)]

    with pytest.raises(ValueError, match="used more than once"):
        for step in addon.post_build(addon.manager):
            pass
