"""Test creating Python envs for jupyterlite-xeus-python."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile

import pytest

from jupyterlite_core.app import LiteStatusApp
from traitlets import TraitError

from jupyterlite_xeus.add_on import XeusAddon


def test_python_env_from_file_1():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = "environment-1.yml"

    for step in addon.post_build(manager):
        pass

    # Check env
    env_name = "xeus-python-kernel-1"
    assert env_name in addon.prefixes
    env_path = Path(addon.prefixes[env_name])
    assert env_path.is_dir()

    assert os.path.isfile(env_path / "bin/xpython.js")
    assert os.path.isfile(env_path / "bin/xpython.wasm")

    assert os.path.isfile(env_path / "bin/xlua.js")
    assert os.path.isfile(env_path / "bin/xlua.wasm")

    # Only the files needed at build time are extracted, packages are installed by mambajs
    assert not (env_path / "lib/python3.14").exists()

    # Checking pip packages, they are resolved by mambajs with their dependencies
    lock = addon.mambajs_envs[env_name]["lock"]
    assert {pkg["name"] for pkg in lock["pipPackages"].values()} == {"ipycanvas", "py2vega", "gast"}
    assert any(pkg["name"] == "ipywidgets" for pkg in lock["packages"].values())

    # Checking labextensions, from conda packages and from wheels
    assert os.path.isdir(
        env_path
        / "share/jupyter/labextensions/@jupyter-widgets/jupyterlab-manager"
    )
    assert os.path.isfile(env_path / "share/jupyter/labextensions/ipycanvas/package.json")


def test_python_env_from_file_3():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = "test_package/environment-3.yml"

    for step in addon.post_build(manager):
        pass

    # Test
    env_name = "xeus-python-kernel-3"
    assert env_name in addon.prefixes
    env_path = Path(addon.prefixes[env_name])
    assert env_path.is_dir()

    local_wheels = addon.mambajs_envs[env_name]["local_wheels"]
    assert [wheel.name for wheel in local_wheels] == ["test_package-0.1.0-py3-none-any.whl"]


def test_python_env_from_file_2():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = "environment-2.yml"

    # mambajs refuses to install packages from PyPI that are not compiled for WASM
    with pytest.raises(RuntimeError, match="Cannot install 'numpy' from PyPI"):
        for step in addon.post_build(manager):
            pass

def test_no_kernel_no_failure():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = "environment-4.yml"

    for step in addon.post_build(manager):
        pass

    # Test
    env_name = "xeus-empty"
    assert env_name in addon.prefixes
    env_path = Path(addon.prefixes[env_name])
    assert env_path.is_dir()


def test_mount_point():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = "environment-1.yml"
    addon.mounts = [
        f"{(Path(__file__).parent / 'environment-1.yml').resolve()}:/share",
        f"{(Path(__file__).parent / 'test_package').resolve()}:/share/test_package",
    ]

    for step in addon.post_build(manager):
        pass

    env_name = "xeus-python-kernel-1"
    assert env_name in addon.prefixes

    outpath = Path(addon.cwd_name) / "mambajs_env" / env_name

    with tarfile.open(outpath / "mount_0.tar.gz", "r") as fobj:
        names = fobj.getnames()
    assert "share/environment-1.yml" in names

    with tarfile.open(outpath / "mount_1.tar.gz", "r") as fobj:
        names = fobj.getnames()
    assert "share/test_package/environment-3.yml" in names


def test_multiple_envs_with_same_name_raises():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = ["environment-3.yml", "environment-3.yml"]

    with pytest.raises(ValueError):
        for step in addon.post_build(manager):
            pass


def test_multiple_envs():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = ["environment-1.yml", "environment-3.yml"]

    # Store steps by name so can check locations copied to without actually copying.
    steps = {}
    for step in addon.post_build(manager):
        steps[step["name"]] = step

    env_name_py_lua = "xeus-python-kernel-1"
    env_name_cpp = "xeus-cpp-env"
    assert env_name_py_lua in addon.prefixes
    assert env_name_cpp in addon.prefixes

    env_path_py_lua = Path(addon.prefixes[env_name_py_lua])
    env_path_cpp = Path(addon.prefixes[env_name_cpp])
    assert env_path_py_lua.is_dir()
    assert env_path_cpp.is_dir()

    target_path = Path(__file__).parent / "_output" / "xeus"
    keys = list(steps.keys())

    # kernel.json (one per kernel)
    action = steps[f"copy:{env_name_py_lua}:xpython:kernel.json"]["actions"][0][1]
    assert action[1] == target_path / env_name_py_lua / "xpython" / "kernel.json"

    action = steps[f"copy:{env_name_py_lua}:xlua:kernel.json"]["actions"][0][1]
    assert action[1] == target_path / env_name_py_lua / "xlua" / "kernel.json"

    action = steps[f"copy:{env_name_cpp}:xcpp20:kernel.json"]["actions"][0][1]
    assert action[1] == target_path / env_name_cpp / "xcpp20" / "kernel.json"

    # shared libraries
    action = steps[f"copy:{env_name_cpp}:xcpp20:libclangCppInterOp.so"]["actions"][0][1]
    assert action[1] == target_path / env_name_cpp / "xcpp20" / "libclangCppInterOp.so"

    # binaries (one set per kernel)
    actions = steps[f"copy:{env_name_py_lua}:xlua:binaries"]["actions"]
    assert actions[0][1][1] == target_path / env_name_py_lua / "bin" / "xlua.js"
    assert actions[1][1][1] == target_path / env_name_py_lua / "bin" / "xlua.wasm"

    actions = steps[f"copy:{env_name_py_lua}:xpython:binaries"]["actions"]
    assert actions[0][1][1] == target_path / env_name_py_lua / "bin" / "xpython.js"
    assert actions[1][1][1] == target_path / env_name_py_lua / "bin" / "xpython.wasm"

    actions = steps[f"copy:{env_name_cpp}:xcpp20:binaries"]["actions"]
    assert actions[0][1][1] == target_path / env_name_cpp / "bin" / "xcpp.js"
    assert actions[1][1][1] == target_path / env_name_cpp / "bin" / "xcpp.wasm"

    # data (potentially one per kernel but only for xcpp here)
    action = steps[f"copy:{env_name_cpp}:xcpp20:data"]["actions"][0][1]
    assert action[1] == target_path / env_name_cpp / "bin" / "xcpp.data"

    for env_name_tmp in [env_name_py_lua, env_name_cpp]:
        env_meta_step = steps.get(f"xeus:{env_name_tmp}:copy:xeus_env.json")
        assert env_meta_step is not None

        copy_action_args = env_meta_step["actions"][0][1]
        assert copy_action_args[0].name == "xeus_env.json"
        assert copy_action_args[1] == target_path / env_name_tmp / "xeus_env.json"

        # No empack involved for environment files
        assert f"xeus:{env_name_tmp}:update_env_file:empack_env_meta.json" not in steps

    # The kernels know how their environment was built
    kernels_step = steps[f"copy:{Path(addon.cwd_name) / 'kernels.json'}"]
    kernels = json.loads(kernels_step["actions"][0][1][0].read_text())
    assert {k["env_type"] for k in kernels} == {"mambajs"}

    # kernel_packages (one directory per env)
    ## packages that are in py_lua env but not cpp env
    for pkg in ["xeus-lua-", "ipycanvas-"]:
        match = list(filter(lambda k: k.startswith(f"xeus:{env_name_py_lua}:copy:{pkg}"), keys))
        assert len(match) == 1
        filename = match[0].split(':')[-1]  # e.g. xeus-lua-0.7.4-he62be5e_0.tar.gz
        action = steps[match[0]]["actions"][0][1]
        assert action[1] == target_path / env_name_py_lua / "kernel_packages" / filename

        match = list(filter(lambda k: k.startswith(f"xeus:{env_name_cpp}:copy:{pkg}"), keys))
        assert len(match) == 0

    ## packages that are in cpp env but not py_lua env
    for pkg in ["xeus-cpp-", "cppinterop-"]:
        match = list(filter(lambda k: k.startswith(f"xeus:{env_name_py_lua}:copy:{pkg}"), keys))
        assert len(match) == 0

        match = list(filter(lambda k: k.startswith(f"xeus:{env_name_cpp}:copy:{pkg}"), keys))
        assert len(match) == 1
        filename = match[0].split(':')[-1]  # e.g. xeus-cpp-0.6.0-h18da88b_1.tar.gz
        action = steps[match[0]]["actions"][0][1]
        assert action[1] == target_path / env_name_cpp / "kernel_packages" / filename


def test_multiple_envs_with_same_extension():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    # Both environments ship @jupyter-widgets/jupyterlab-manager
    addon.environment_file = ["environment-1.yml", "environment-widgets.yml"]

    names = [step["name"] for step in addon.post_build(manager)]

    # doit refuses tasks with the same name
    assert len(names) == len(set(names))
    assert "xeus:copy:ext:@jupyter-widgets/jupyterlab-manager" in names


@pytest.mark.parametrize(
    "platform", [None, "emscripten-wasm32", "emscripten-wasm64"]
)
def test_platform(platform):
    expected_platform = platform or "emscripten-wasm32"
    argv = [] if platform is None else [f"--XeusAddon.platform={platform}"]

    app = LiteStatusApp(log_level="DEBUG")
    app.initialize(argv)
    manager = app.lite_manager

    addon = XeusAddon(manager)
    assert addon.platform == expected_platform
    addon.environment_file = "environment-6x.yml"

    for step in addon.post_build(manager):
        pass

    env_name = "xeus-6x"
    assert env_name in addon.prefixes
    env_path = Path(addon.prefixes[env_name])
    assert env_path.is_dir()

    assert os.path.isfile(env_path / "bin/xlua.js")
    assert os.path.isfile(env_path / "bin/xlua.wasm")

    # Check the package was resolved for the requested platform
    lock = addon.mambajs_envs[env_name]["lock"]
    assert lock["platform"] == expected_platform
    xeus_lua = [pkg for pkg in lock["packages"].values() if pkg["name"] == "xeus-lua"]
    assert len(xeus_lua) == 1
    assert xeus_lua[0]["subdir"] == expected_platform


def test_platform_invalid():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)

    with pytest.raises(TraitError):
        addon.platform = "linux-64"


def _env_meta(steps, env_name):
    step = steps[f"xeus:{env_name}:copy:xeus_env.json"]
    return json.loads(step["actions"][0][1][0].read_text())


def test_build_package_download():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = "environment-3.yml"

    steps = {}
    for step in addon.post_build(manager):
        steps[step["name"]] = step

    env_name = "xeus-cpp-env"
    meta = _env_meta(steps, env_name)
    assert meta["package_download"] == "build"
    assert meta["mounts"] == []

    # All the packages of the lock are served as they are
    lock = meta["lock"]
    assert lock["specs"] == ["xeus-cpp"]
    copied = {
        name.split(":")[-1]
        for name in steps
        if name.startswith(f"xeus:{env_name}:copy:") and not name.endswith("xeus_env.json")
    }
    assert copied == set(lock["packages"])
    for filename in copied:
        src, dest = steps[f"xeus:{env_name}:copy:{filename}"]["actions"][0][1]
        assert src.is_file()
        assert dest.parent.name == "kernel_packages"


def test_runtime_package_download():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = "environment-3.yml"
    addon.package_download = "runtime"

    steps = {}
    for step in addon.post_build(manager):
        steps[step["name"]] = step

    env_name = "xeus-cpp-env"
    target_path = Path(__file__).parent / "_output" / "xeus"

    # The env is still installed at build time, to get the kernels
    env_path = Path(addon.prefixes[env_name])
    assert os.path.isfile(env_path / "bin/xcpp.js")
    assert f"copy:{env_name}:xcpp20:binaries" in steps

    # But packages are not served, only the env metadata
    copied = [name for name in steps if name.startswith(f"xeus:{env_name}:copy:")]
    assert copied == [f"xeus:{env_name}:copy:xeus_env.json"]

    meta_step = steps[f"xeus:{env_name}:copy:xeus_env.json"]
    assert meta_step["actions"][0][1][1] == target_path / env_name / "xeus_env.json"

    meta = _env_meta(steps, env_name)
    assert meta["package_download"] == "runtime"
    assert meta["lock"]["platform"] == "emscripten-wasm32"
    assert any(pkg["name"] == "xeus-cpp" for pkg in meta["lock"]["packages"].values())


def test_runtime_package_download_local_package():
    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = "test_package/environment-3.yml"
    addon.package_download = "runtime"
    addon.mounts = [f"{(Path(__file__).parent / 'environment-1.yml').resolve()}:/share"]

    steps = {}
    for step in addon.post_build(manager):
        steps[step["name"]] = step

    env_name = "xeus-python-kernel-3"

    # Only the local package and the mount are served
    copied = sorted(
        name.split(":")[-1]
        for name in steps
        if name.startswith(f"xeus:{env_name}:copy:")
    )
    assert copied == ["mount_0.tar.gz", "test_package-0.1.0-py3-none-any.whl", "xeus_env.json"]

    meta = _env_meta(steps, env_name)
    assert meta["mounts"] == [{"name": "mount_0.tar.gz", "filename": "mount_0.tar.gz"}]
    local = meta["lock"]["pipPackages"]["test_package-0.1.0-py3-none-any.whl"]
    assert local["name"] == "test_package"
    assert local["version"] == "0.1.0"
    # Relative to the served packages directory
    assert local["url"] == "test_package-0.1.0-py3-none-any.whl"
    assert any(pkg["name"] == "numpy" for pkg in meta["lock"]["packages"].values())


def test_local_binary_package_fails(tmp_path):
    # A local package compiled for the host cannot run in the browser
    package = tmp_path / "binary_package"
    (package / "binary_package").mkdir(parents=True)
    (package / "binary_package" / "__init__.py").write_text("")
    (package / "binary_package" / "lib.so").write_text("")
    (package / "pyproject.toml").write_text(
        """[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[project]
name = "binary_package"
version = "0.1.0"
"""
    )
    env_file = tmp_path / "environment.yml"
    env_file.write_text(
        """name: xeus-binary
dependencies:
  - python
  - pip:
    - ./binary_package
"""
    )

    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.environment_file = str(env_file)

    with pytest.raises(RuntimeError, match="Cannot install binary PyPI package"):
        for step in addon.post_build(manager):
            pass


@pytest.mark.skipif(shutil.which("micromamba") is None, reason="micromamba is not installed")
def test_prefix(tmp_path):
    """Prefixes created beforehand with micromamba can still be used, they are packed with empack"""
    prefix = tmp_path / "xeus-cpp-env"
    subprocess.run(
        [
            "micromamba",
            "create",
            "--yes",
            "--prefix",
            str(prefix),
            "--platform=emscripten-wasm32",
            "-c",
            "https://prefix.dev/emscripten-forge-4x",
            "-c",
            "https://prefix.dev/conda-forge",
            "xeus-cpp",
        ],
        check=True,
    )

    app = LiteStatusApp(log_level="DEBUG")
    app.initialize()
    manager = app.lite_manager

    addon = XeusAddon(manager)
    addon.prefix = str(prefix)

    steps = {}
    for step in addon.post_build(manager):
        steps[step["name"]] = step

    env_name = prefix.name
    assert addon.specs[env_name] == ["xeus-cpp"]
    assert addon.channels[env_name] == [
        "https://prefix.dev/emscripten-forge-4x",
        "https://prefix.dev/conda-forge",
    ]
    assert f"copy:{env_name}:xcpp20:binaries" in steps
    assert any(
        name.startswith(f"xeus:{env_name}:copy:xeus-cpp-") and name.endswith(".tar.gz")
        for name in steps
    )
    assert f"xeus:{env_name}:update_env_file:empack_env_meta.json" in steps
    kernels_step = steps[f"copy:{Path(addon.cwd_name) / 'kernels.json'}"]
    kernels = json.loads(kernels_step["actions"][0][1][0].read_text())
    assert {k["env_type"] for k in kernels} == {"empack"}
