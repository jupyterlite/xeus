// Copyright (c) JupyterLite Contributors
// Distributed under the terms of the Modified BSD License.

import { URLExt } from '@jupyterlab/coreutils';

import type { IEmpackEnvMeta, TSharedLibsMap } from '@emscripten-forge/mambajs';
import type * as Mambajs from '@emscripten-forge/mambajs';
import type {
  IEmpackEnvMetaMountPoint,
  ILock,
  IInstallationCommandOptions,
  IListCommandOptions,
  IUninstallationCommandOptions
} from '@emscripten-forge/mambajs-core';
import {
  empackLockToMambajsLock,
  bootstrapEmpackPackedEnvironment,
  bootstrapPython,
  installMountPointToEmscriptenFS,
  installPackagesToEmscriptenFS,
  loadSharedLibs,
  showPackagesList,
  showPipPackagesList,
  updatePackagesInEmscriptenFS
} from '@emscripten-forge/mambajs-core';
import { PycCache, XeusRemoteKernelBase } from '@jupyterlite/xeus-core';
import type { IEmpackXeusWorkerKernel } from './interfaces';
import { envFingerprint } from './pyc-cache';

/**
 * Metadata of an environment created from an environment file and solved by
 * mambajs at build time (xeus_env.json).
 */
interface IXeusEnvMeta {
  /**
   * The mambajs lock of the environment. Pip packages with a relative URL
   * (local pip packages) are served in the packages directory.
   */
  lock: ILock;

  /**
   * Whether packages were downloaded at build time (and are served in the
   * packages directory), or must be downloaded at runtime from their channels.
   */
  package_download: 'build' | 'runtime';

  /**
   * The mount points, served in the packages directory.
   */
  mounts: IEmpackEnvMetaMountPoint[];
}

/**
 * Files installed by a bootstrap.
 */
interface IBootstrapped {
  paths: { [key: string]: string };
  pythonVersion?: number[];
  sharedLibs: TSharedLibsMap;
}

/**
 * Lazily load @emscripten-forge/mambajs.
 *
 * It bundles the rattler package solver, whose ~4 MB wasm is inlined as base64 and
 * compiled synchronously when the module is evaluated. The solver is only needed for
 * %conda / %pip (un)install, so we don't want to pay for it on every kernel start.
 * webpackMode "eager" keeps the code in the worker bundle (no extra chunk to load),
 * but defers its evaluation to the first call.
 */
let mambajsPromise: Promise<typeof Mambajs> | undefined;
function loadMambajs(): Promise<typeof Mambajs> {
  if (!mambajsPromise) {
    mambajsPromise = import(
      /* webpackMode: "eager" */ '@emscripten-forge/mambajs'
    );
  }
  return mambajsPromise;
}

async function fetchJson(url: string): Promise<any> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }
  const json = await response.json();
  return json;
}

/**
 * A worker kernel that is backed by an empack environment
 */
export abstract class EmpackedXeusRemoteKernel extends XeusRemoteKernelBase {
  protected async initializeModule(
    options: IEmpackXeusWorkerKernel.IOptions
  ): Promise<any> {
    const { baseUrl, kernelSpec } = options;

    // location of the kernel binary on the server
    const binaryJS = URLExt.join(baseUrl, kernelSpec.argv[0]);
    const binaryWASM = binaryJS.replace('.js', '.wasm');
    const binaryDATA = binaryJS.replace('.js', '.data');
    const kernelRootUrl = URLExt.join(baseUrl, 'xeus', kernelSpec.envName);

    const sharedLibs: { [lib: string]: string } =
      kernelSpec.metadata && kernelSpec.metadata.shared
        ? kernelSpec.metadata.shared
        : {};

    // Save .so files the kernel links against
    Object.values(sharedLibs).forEach(lib => this._kernelSharedLibs.add(lib));
    this._kernelSharedLibs.add('lib/libxeus.so');

    importScripts(binaryJS);
    return {
      // Compile the wasm here (or reuse the module compiled by a previous worker of
      // this kernel), so that the compiled module can be handed to the next worker.
      instantiateWasm: (
        imports: any,
        receiveInstance: (instance: any, module: any) => void
      ) => {
        const compile = async () => {
          try {
            return await WebAssembly.compileStreaming(
              fetch(binaryWASM, { credentials: 'same-origin' })
            );
          } catch {
            // e.g. wrong MIME type: fall back to non-streaming compilation
            const response = await fetch(binaryWASM, {
              credentials: 'same-origin'
            });
            return WebAssembly.compile(await response.arrayBuffer());
          }
        };
        const instantiate = async () => {
          if (options.wasmModule) {
            try {
              const instance = await WebAssembly.instantiate(
                options.wasmModule,
                imports
              );
              return { instance, module: options.wasmModule };
            } catch (e) {
              console.warn('Cannot reuse the compiled wasm module', e);
            }
          }
          const module = await compile();
          const instance = await WebAssembly.instantiate(module, imports);
          return { instance, module };
        };
        instantiate()
          .then(({ instance, module }) => {
            this.wasmModule = module;
            receiveInstance(instance, module);
          })
          .catch(e =>
            console.error('Failed to instantiate the kernel wasm', e)
          );
        return {};
      },
      locateFile: (file: string) => {
        if (file in sharedLibs) {
          return URLExt.join(kernelRootUrl, kernelSpec.name, file);
        }

        // Special case for libxeus
        if (['libxeus.so'].includes(file)) {
          return URLExt.join(kernelRootUrl, file);
        }

        if (file.endsWith('.wasm')) {
          return binaryWASM;
        } else if (file.endsWith('.data')) {
          // Handle the .data file if it exists
          return binaryDATA;
        }

        return file;
      }
    };
  }

  protected async initializeFileSystem(
    options: IEmpackXeusWorkerKernel.IOptions
  ): Promise<any> {
    const { baseUrl, kernelSpec, empackEnvMetaLink } = options;

    // location of the kernel binary on the server
    const kernelRootUrl = URLExt.join(
      baseUrl,
      'xeus',
      'kernels',
      kernelSpec.dir
    );

    // Directory containing the environment metadata
    const envMetaLocation = empackEnvMetaLink || kernelRootUrl;
    this._pkgRootUrl = URLExt.join(
      baseUrl,
      `xeus/${kernelSpec.envName}/kernel_packages`
    );

    if (kernelSpec.envType === 'mambajs') {
      await this._initializeMambajsEnvironment(
        `${envMetaLocation}/xeus_env.json`,
        kernelSpec
      );
    } else {
      await this._initializeEmpackEnvironment(
        `${envMetaLocation}/empack_env_meta.json`,
        kernelSpec
      );
    }
  }

  /**
   * Initialize an environment solved by mambajs at build time.
   */
  private async _initializeMambajsEnvironment(
    envMetaUrl: string,
    kernelSpec: any
  ): Promise<void> {
    const envMeta = (await fetchJson(envMetaUrl)) as IXeusEnvMeta;

    // Local pip packages are served next to the other packages, with a relative URL
    const pipPackages: ILock['pipPackages'] = {};
    for (const [filename, pkg] of Object.entries(envMeta.lock.pipPackages)) {
      pipPackages[filename] = {
        ...pkg,
        url: new URL(pkg.url, `${this._pkgRootUrl}/`).href
      };
    }
    this._lock = { ...envMeta.lock, pipPackages };

    if (this.Module.FS === undefined) {
      console.warn(
        `Cannot initialize the file-system of ${kernelSpec.dir} since it wasn't compiled with FS support.`
      );
      return;
    }

    this._prefix = '/';

    if (envMeta.mounts.length) {
      await installMountPointToEmscriptenFS({
        mountPoints: envMeta.mounts,
        pkgRootUrl: this._pkgRootUrl,
        Module: this.Module,
        logger: this.logger
      });
    }

    // Without pkgRootUrl, conda packages are downloaded from their channel and
    // pip packages from their URL
    this._setBootstrapped(
      await installPackagesToEmscriptenFS({
        packages: {
          packages: this._lock.packages,
          pipPackages: this._lock.pipPackages
        },
        channels: this._lock.channelInfo,
        pkgRootUrl:
          envMeta.package_download === 'build' ? this._pkgRootUrl : undefined,
        Module: this.Module,
        logger: this.logger,
        pythonVersion: this._pythonVersion
      })
    );

    this._envKey = envFingerprint(kernelSpec.envName, {
      packages: lockFingerprintEntries(this._lock)
    });
  }

  /**
   * Initialize an environment packed by empack (from a local prefix).
   */
  private async _initializeEmpackEnvironment(
    empackEnvMetaUrl: string,
    kernelSpec: any
  ): Promise<void> {
    const empackEnvMeta = (await fetchJson(empackEnvMetaUrl)) as IEmpackEnvMeta;

    this._lock = empackLockToMambajsLock({
      empackEnvMeta,
      pkgRootUrl: this._pkgRootUrl
    });

    if (this.Module.FS === undefined) {
      console.warn(
        `Cannot initialize the file-system of ${kernelSpec.dir} since it wasn't compiled with FS support.`
      );
      return;
    }

    this._prefix = empackEnvMeta.prefix;

    this._setBootstrapped(
      await bootstrapEmpackPackedEnvironment({
        empackEnvMeta,
        lock: this._lock,
        pkgRootUrl: this._pkgRootUrl,
        Module: this.Module,
        logger: this.logger,
        pythonVersion: this._pythonVersion
      })
    );

    this._envKey = envFingerprint(kernelSpec.envName, empackEnvMeta);
  }

  private _setBootstrapped(bootstrapped: IBootstrapped): void {
    this._paths = bootstrapped.paths;
    this._pythonVersion = bootstrapped.pythonVersion;
    this._sharedLibs = bootstrapped.sharedLibs;
  }

  /**
   * Enable the Python bytecode cache (see `PycCache`), keyed on the packed
   * environment. Override to disable it or to use another storage.
   */
  protected async createPycCache(): Promise<PycCache | undefined> {
    if (!this._pythonVersion || !this._envKey) {
      return undefined;
    }
    return new PycCache({
      Module: this.Module,
      key: this._envKey,
      root: `${this._prefix === '/' ? '' : this._prefix}/lib`
    });
  }

  /**
   * Initialize the interpreter if needed
   * @param options
   */
  protected async initializeInterpreter(
    options: IEmpackXeusWorkerKernel.IOptions
  ) {
    if (this.Module.FS === undefined) {
      // Return early, we've already warned earlier
      return;
    }

    // Legacy: xeus-python built against pyjs < 5 needs the loader to start
    // Python (the two init phases of pyjs). Newer xeus-python (pyjs >= 6,
    // `Module.startPython` exists) starts Python itself when the kernel is
    // created: no kernel specific step for it, as for any other kernel.
    const legacyPyjs =
      typeof this.Module.init_phase_1 === 'function' &&
      typeof this.Module.startPython !== 'function';
    if (options.kernelSpec.name === 'xpython' && legacyPyjs) {
      if (!this._pythonVersion) {
        throw new Error('Python is not installed, cannot start Python!');
      }

      this.logger.log('Starting Python');

      await bootstrapPython({
        prefix: this._prefix,
        pythonVersion: this._pythonVersion,
        Module: this.Module
      });
    }

    // Load shared libs only for old emscripten versions
    if (this.emscriptenMajorVersion < 4) {
      await loadSharedLibs({
        sharedLibs: this._sharedLibs,
        prefix: '/',
        Module: this.Module,
        logger: this.logger
      });
    }
  }

  get emscriptenMajorVersion(): number {
    if (this._emscriptenVersion) {
      return this._emscriptenVersion;
    }

    for (const pkg of Object.values(this._lock.packages)) {
      if (pkg.name === 'emscripten-abi') {
        this._emscriptenVersion = Number.parseInt(pkg.version.split('.')[0]);
      }
    }

    if (!this._emscriptenVersion) {
      console.warn('Failed to detect emscripten version');

      // We fallback to loading all shared libs
      this._emscriptenVersion = 0;
    }

    return this._emscriptenVersion;
  }

  /**
   * Process %conda install or %pip install commands
   * @param options
   */
  protected async install(options: IInstallationCommandOptions) {
    const { install, pipInstall } = await loadMambajs();

    // The restored pycs would shadow updated package sources
    this.pycCache?.invalidate();

    let env: ILock;

    switch (options.type) {
      case 'conda': {
        env = await install(
          options.specs,
          this._lock,
          options.channels,
          this.logger
        );
        break;
      }
      case 'pip': {
        env = await pipInstall(options.specs, this._lock, this.logger);
        break;
      }
    }

    await this._reloadPackagesInFS(env);
  }

  /**
   * Process %conda remove or %pip uninstall commands
   * @param options
   */
  protected async uninstall(
    options: IUninstallationCommandOptions
  ): Promise<void> {
    const { remove, pipUninstall } = await loadMambajs();

    // The restored pycs would shadow updated package sources
    this.pycCache?.invalidate();

    let env: ILock;

    switch (options.type) {
      case 'conda': {
        env = await remove(options.specs, this._lock, this.logger);
        break;
      }
      case 'pip': {
        env = await pipUninstall(options.specs, this._lock, this.logger);
        break;
      }
    }

    await this._reloadPackagesInFS(env);
  }

  /**
   * Process %conda list or %pip list commands
   * @param options
   */
  protected listInstalledPackages(options: IListCommandOptions): Promise<void> {
    if (options.type === 'conda') {
      showPackagesList(
        {
          packages: this._lock.packages,
          pipPackages: this._lock.pipPackages
        },
        this.logger
      );
    } else {
      showPipPackagesList(this._lock.pipPackages, this.logger);
    }

    return Promise.resolve();
  }

  private async _reloadPackagesInFS(newLock: ILock) {
    // This is workaround to not hit FS APIs of the mounted custom FS for the kernel.
    const pwd = this.Module.FS.cwd();
    this.Module.FS.chdir('/');

    try {
      const { sharedLibs, paths } = await updatePackagesInEmscriptenFS({
        newLock,
        oldLock: this._lock,
        pythonVersion: this._pythonVersion,
        Module: this.Module,
        logger: this.logger,
        paths: this._paths
      });

      this._paths = paths;

      // Remove dynamic libs we already linked against, so we don't load them again
      this._sharedLibs = {};
      for (const pkg of Object.keys(sharedLibs)) {
        this._sharedLibs[pkg] = sharedLibs[pkg].filter(
          lib => !this._kernelSharedLibs.has(lib)
        );
      }

      // Load shared libs only for old emscripten versions
      if (this.emscriptenMajorVersion < 4) {
        await loadSharedLibs({
          sharedLibs: this._sharedLibs,
          prefix: '/',
          Module: this.Module,
          logger: this.logger
        });
      }

      this._lock = newLock;
    } finally {
      this.Module.FS.chdir(pwd);
    }
  }

  private _envKey = '';
  private _emscriptenVersion: number | undefined = undefined;
  private _pythonVersion: number[] | undefined;
  private _prefix = '';

  private _pkgRootUrl = '';

  private _sharedLibs: TSharedLibsMap;
  private _kernelSharedLibs = new Set<string>();
  private _lock: ILock;
  private _paths = {};
}

/**
 * Lock packages as entries for the environment fingerprint.
 */
function lockFingerprintEntries(lock: ILock) {
  return [
    ...Object.entries(lock.packages).map(([filename, pkg]) => ({
      name: pkg.name,
      version: pkg.version,
      build: pkg.build,
      filename
    })),
    ...Object.entries(lock.pipPackages).map(([filename, pkg]) => ({
      name: pkg.name,
      version: pkg.version,
      build: 'pip',
      filename
    }))
  ];
}

export namespace XeusRemoteKernel {
  export interface IOptions {}
}
