(kernel-packages)=

# Kernel packages

Kernel packages ship a prebuilt kernel environment as a Python package. Install one with `pip` to get its kernel in your JupyterLite deployment, without writing an environment file:

```bash
pip install jupyterlite-core jupyterlite-python-kernel
jupyter lite build
```

The following kernel packages are released alongside `jupyterlite-xeus`:

| Package                     | Kernels                              |
| --------------------------- | ------------------------------------ |
| `jupyterlite-python-kernel` | xeus-python                          |
| `jupyterlite-cpp-kernel`    | xeus-cpp (C++17/20/23 and C11/17/23) |
| `jupyterlite-r-kernel`      | xeus-r                               |

They only contain the kernel. To add other packages (NumPy, ggplot2...), use an environment file instead (see {ref}`environment`), or install them at runtime from the kernel.

The environment of a kernel package is solved and its packages are downloaded when the package is released: `jupyter lite build` does not solve or download anything, and the packages are served by your static server alongside JupyterLite. Mount points (see {ref}`files`) apply to kernel packages too.

## Choosing kernel packages

By default, all the installed kernel packages are included, together with the environments from your environment files. Use the `prebuilt_environments` option to only include some of them:

```bash
jupyter lite build --XeusAddon.prebuilt_environments=jupyterlite-python-kernel
```

or to include none of them, in `jupyter_lite_config.json`:

```json
{
  "XeusAddon": {
    "prebuilt_environments": []
  }
}
```

## Generating a kernel package

You can generate your own kernel package from an environment file, whose name is the name of the package:

```yaml
name: jupyterlite-lua-kernel
channels:
  - https://prefix.dev/emscripten-forge-4x
  - https://prefix.dev/conda-forge
dependencies:
  - xeus-lua
```

```bash
python -m jupyterlite_xeus.kernel_package path/to/environment.yml --out-dir dist
```

This writes a wheel in `dist`, which you can then publish on PyPI. The environment is solved with mambajs the first time, and its lock is written next to the environment file (`lock.json`): commit it, so that the next packages are generated with the same packages. Run with `--update-lock` to solve the environment again, or with `--lock-only` to only update the lock.

Local pip packages are not supported in kernel packages. The packages of the environment are redistributed in the wheel: make sure that their licenses allow it. Their license files are included in the wheel.

## Releasing the kernel packages of this repository

The kernel packages released with `jupyterlite-xeus` are generated from `kernels/<package name>/environment.yml`, and their version is the `jupyterlite-xeus` version. To update the kernels they ship, update the locks and open a pull request:

```bash
python -m jupyterlite_xeus.kernel_package kernels --lock-only --update-lock
```
