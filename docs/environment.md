(environment)=

# Emscripten Environment

## Pre-installed packages

`jupyterlite-xeus` allows you to pre-install packages in the runtime. You can pre-install packages by adding an `environment.yml` file in the JupyterLite build directory, this file will be found automatically by jupyterlite-xeus which will pre-build the environment when running `jupyter lite build`.

Furthermore, this automatically installs any labextension that it founds, for example installing ipyleaflet will make ipyleaflet work without the need to manually install the jupyter-leaflet labextension.

Say you want to install `NumPy`, `Matplotlib` and `ipycanvas`, it can be done by creating the `environment.yml` file with the following content:

```yaml
name: xeus-python-kernel
channels:
  - https://prefix.dev/emscripten-forge/6x
  - https://prefix.dev/conda-forge
dependencies:
  - xeus-python
  - numpy
  - matplotlib
  - ipycanvas
```

Then you only need to build JupyterLite:

```
jupyter lite build
```

The environment is solved using [mambajs](https://github.com/emscripten-forge/mambajs), the same solver that is used for installing packages dynamically in the kernel. If the environment file does not specify any channel, `https://prefix.dev/emscripten-forge-4x` and `https://prefix.dev/conda-forge` are used, unless you provide other channels with the `--XeusAddon.default_channels` option.

You can also pick another name for that environment file (_e.g._ `custom.yml`), by doing so, you will need to specify that name to jupyterlite-xeus:

```
jupyter lite build --XeusAddon.environment_file=custom.yml
```

By default the environment is created for the `emscripten-wasm32` platform. You can create it for `emscripten-wasm64` instead using the `--XeusAddon.platform` option:

```
jupyter lite build --XeusAddon.platform=emscripten-wasm64
```

```{warning}
It is common to provide `pip` dependencies in a conda environment file. This is currently **partially supported** by jupyterlite-xeus. See "pip packages" section.
```

Then those packages are usable directly:

```{eval-rst}
.. replite::
   :kernel: xeus-python
   :height: 600px
   :prompt: Try it!

   %matplotlib inline

   import matplotlib.pyplot as plt
   import numpy as np

   fig = plt.figure()
   plt.plot(np.sin(np.linspace(0, 20, 100)))
   plt.show();
```

### Multi environment support

Starting with jupyterlite-xeus v4.0.0a0, you can now pass multiple environment files or prefixes.

```
jupyter lite build --XeusAddon.environment_file=environment-python.yml --XeusAddon.environment_file=environment-r.yml
```

This allows e.g. to make multiple xeus-python kernels available, with a different set of packages.

### Downloading packages at build time or at runtime

The environment is described by a mambajs lock, shipped with your deployment (`xeus/<env name>/xeus_env.json`), from which the kernel installs the packages when it starts.

By default, packages are downloaded at build time (they are cached locally, in the user cache directory or in the directory given by `--XeusAddon.cache_dir` or the `JUPYTERLITE_XEUS_CACHE_DIR` environment variable), and served as they are by your static server alongside JupyterLite. This makes your deployment self-contained.

Alternatively, you can make the kernel download the packages in the browser, directly from their conda channels and from PyPI:

```
jupyter lite build --XeusAddon.package_download=runtime
```

In that case, your deployment is much lighter. The kernel binaries and the JupyterLab extensions of the environment are still installed at build time. Local pip packages and mount points (see below) are still served by your static server, since they are not available from any channel.

This option only applies to environments created from environment files. Environments given with the `prefix` option (see {ref}`advanced`) are always packed with empack and served by your static server.

### pip packages

⚠ This feature is experimental. You won't have the same user-experience as when using conda/mamba in a "normal" setup ⚠

`jupyterlite-xeus` provides a way to install packages with pip.

There are a couple of limitations that you should be aware of:

- packages from PyPI are resolved by mambajs together with their dependencies. Packages that are not pure Python can only be installed if a wheel compiled for WASM is available, otherwise you need to install them from emscripten-forge instead
- local Python packages (see below) can **only** be **pure Python packages** (Python code + data files), and their dependencies are **not installed**: you should make sure to install them yourself
- it does not work (yet?) using `-r requirements.txt` in your environment file

For example, you can install `ipycanvas` from PyPI, its dependencies that are already provided by conda packages (`pillow`, `numpy` and `ipywidgets`) are not reinstalled from PyPI:

```yaml
name: xeus-python-kernel
channels:
  - https://prefix.dev/emscripten-forge/6x
  - https://prefix.dev/conda-forge
dependencies:
  - xeus-python
  - numpy
  - pillow
  - ipywidgets
  - pip:
      - ipycanvas
```

You can also install a local Python package, this is very practical if you want to embed
a jupyterlite deployment in your Package documentation, allowing to test the very latest dev version:

```yaml
name: xeus-python-kernel
channels:
  - https://prefix.dev/emscripten-forge/6x
  - https://prefix.dev/conda-forge
dependencies:
  - xeus-python
  - pip:
      - ..
```
