// Copyright (c) Thorsten Beier
// Copyright (c) JupyterLite Contributors
// Distributed under the terms of the Modified BSD License.

import type { IXeusWorkerKernel } from './interfaces';
import type { PycCache } from './pyc-cache';
import type {
  ILogger,
  IInstallationCommandOptions,
  IUninstallationCommandOptions,
  ICommandData,
  IListCommandOptions
} from '@emscripten-forge/mambajs-core';
import { waitRunDependencies, parse } from '@emscripten-forge/mambajs-core';

declare namespace WebAssembly {
  type ValueType = 'i32' | 'i64' | 'f32' | 'f64' | 'externref' | 'funcref';

  interface ITagDescriptor {
    parameters?: ValueType[];
  }

  class Tag {
    constructor(descriptor: ITagDescriptor);
  }

  class Exception {
    readonly tag: Tag;
    getArg(tag: Tag, arg: number): any;
    is(tag: Tag): boolean;
  }
}

declare function createXeusModule(options: any): any;

const STREAM = { log: 'stdout', warn: 'stdout', error: 'stderr' };

export interface IXeusWorkerLogger extends ILogger {
  executionCount: number;
}

export class XeusWorkerLoggerBase implements IXeusWorkerLogger {
  constructor(kernelId: string) {
    this._id = kernelId;
    this._channel = new BroadcastChannel('/xeus-kernel-logs-broadcast');
  }

  log(...msg: any[]): void {
    postMessage({
      _stream: {
        name: STREAM['log'],
        text: msg.join(' ') + '\n'
      }
    });

    this._channel.postMessage({
      kernelId: this._id,
      payload: { type: 'text', level: 'info', data: msg.join(' ') }
    });
  }

  warn(...msg: any[]): void {
    postMessage({
      _stream: {
        name: STREAM['warn'],
        text: '\x1b[38;5;208m' + msg.join(' ') + '\x1b[0m' + '\n'
      }
    });

    this._channel.postMessage({
      kernelId: this._id,
      payload: { type: 'text', level: 'warning', data: msg.join(' ') }
    });
  }

  error(...msg: any[]): void {
    postMessage({
      _stream: {
        name: STREAM['error'],
        evalue: msg.join(''),
        traceback: [],
        executionCount: this.executionCount,
        text: msg.join('')
      }
    });
    this._channel.postMessage({
      kernelId: this._id,
      payload: { type: 'text', level: 'critical', data: msg.join(' ') }
    });
  }

  private _id: string;
  private _channel: BroadcastChannel;
  executionCount: number = 0;
}

/**
 * Get a readable message for an Emscripten `FS.ErrnoError`.
 *
 * Without ASSERTIONS (release builds), `FS.ErrnoError` does not extend `Error` and
 * only carries an `errno`, so it would otherwise be stringified as "[object Object]".
 * The `name` is checked instead of using `instanceof`, as each FS (e.g. PROXYFS)
 * has its own `ErrnoError` class.
 *
 * The errno name is looked up in `Module.ERRNO_CODES` when the kernel exposes it
 * (Emscripten does not export it by default, kernels like xeus-python do).
 */
function getErrnoErrorMessage(e: any, Module: any): string {
  let code: string | undefined = e.code;
  if (!code && Module?.ERRNO_CODES) {
    // First match, like Emscripten does: aliases (e.g. ENOTSUP) come after
    code = Object.keys(Module.ERRNO_CODES).find(
      key => Module.ERRNO_CODES[key] === e.errno
    );
  }
  let msg = code
    ? `ErrnoError: ${code} (errno ${e.errno})`
    : `ErrnoError: errno ${e.errno}`;
  if (typeof e.message === 'string' && e.message) {
    msg += `: ${e.message}`;
  }
  return msg;
}

function getErrorMessage(e: any, Module: any): string {
  if (typeof e === 'number') {
    return Module.get_exception_message(e);
  } else if (e instanceof WebAssembly.Exception) {
    return Module.getExceptionMessage(e);
  } else if (e?.name === 'ErrnoError' && typeof e.errno === 'number') {
    return getErrnoErrorMessage(e, Module);
  }

  const msg = String(e);
  if (msg === '[object Object]') {
    // Plain object thrown: show its content rather than "[object Object]"
    try {
      return JSON.stringify(e) ?? msg;
    } catch {
      // e.g. circular structure
    }
  }
  return msg;
}

/**
 * The base class for the worker kernel
 *
 * Meant to be extended in order to load kernels from other sources, implement custom magics etc.
 */
export abstract class XeusRemoteKernelBase {
  constructor(options: XeusRemoteKernelBase.IOptions = {}) {
    this._ready = new Promise(resolve => {
      this.setKernelReady = resolve;
    });
  }

  async ready(): Promise<void> {
    return await this._ready;
  }

  async cd(path: string): Promise<void> {
    if (!path || !this.Module.FS) {
      return;
    }

    this.Module.FS.chdir(path);
  }

  async isDir(path: string): Promise<boolean> {
    try {
      const lookup = this.Module.FS.lookupPath(path);
      return this.Module.FS.isDir(lookup.node.mode);
    } catch (e) {
      return false;
    }
  }

  async processMessage(event: any): Promise<void> {
    const msg_type = event.msg.header.msg_type;

    await globalThis.ready;

    if (
      globalThis.toplevel_promise !== null &&
      globalThis.toplevel_promise_py_proxy !== null
    ) {
      await globalThis.toplevel_promise;
      globalThis.toplevel_promise_py_proxy.delete();
      globalThis.toplevel_promise_py_proxy = null;
      globalThis.toplevel_promise = null;
    }

    if (msg_type === 'input_reply') {
      // Should never be called as input_reply messages are handled by get_stdin
      // via SharedArrayBuffer or service worker.
    } else if (msg_type === 'execute_request') {
      this.logger.executionCount += 1;
      event.msg.content.code = await this.processMagics(event.msg.content.code);
      this.xserver.notify_listener(event.msg);
      // Store the pycs of the modules the cell imported
      this.schedulePycCacheSave();
    } else {
      this.xserver.notify_listener(event.msg);
    }
  }

  abstract get emscriptenMajorVersion(): number;

  /**
   * The compiled kernel wasm module (WebAssembly.Module), if the worker compiled it.
   */
  getWasmModule(): any {
    return this.wasmModule;
  }

  /**
   * Set by the worker implementation when it compiles/instantiates the kernel wasm itself.
   */
  protected wasmModule: any;

  /**
   * The cache of the Python bytecode compiled at runtime, if enabled
   * (see `createPycCache`).
   */
  protected pycCache: PycCache | undefined;
  private _pycCacheSaveTimer: ReturnType<typeof setTimeout> | undefined;

  protected get Module() {
    return globalThis.Module;
  }

  protected set Module(value: any) {
    globalThis.Module = value;
  }

  async initialize(options: IXeusWorkerKernel.IOptions): Promise<void> {
    const { baseUrl, browsingContextId, kernelSpec } = options;

    this.logger = this.initializeLogger(options);

    // when a toplevel cell uses an await, the cell is implicitly
    // wrapped in a async function. Since the webloop - eventloop
    // implementation does not support `eventloop.run_until_complete(f)`
    // we need to convert the toplevel future in a javascript Promise
    // this `toplevel` promise is then awaited before we
    // execute the next cell. After the promise is awaited we need
    // to do some cleanup and delete the python proxy
    // (ie a js-wrapped python object) to avoid memory leaks
    globalThis.toplevel_promise = null;
    globalThis.toplevel_promise_py_proxy = null;

    this.Module = await this.initializeModule(options);
    this.Module = await createXeusModule(this.Module);

    try {
      await waitRunDependencies(this.Module);

      await this.initializeFileSystem(options);
      await this.restorePycCache(options);
      await this.initializeInterpreter(options);
      this.initializeStdin(baseUrl, browsingContextId);

      // If Emscripten 4.x +, we cannot fallback to instanciate the Module a second time
      // So from that version all kernels must take argv
      if (this.emscriptenMajorVersion < 4) {
        try {
          this.xkernel = new this.Module.xkernel(kernelSpec.argv);
        } catch (e) {
          const msg = getErrorMessage(e, this.Module);
          this.logger.warn(msg);
          this.xkernel = new this.Module.xkernel();
        }
      } else {
        this.xkernel = new this.Module.xkernel(kernelSpec.argv);
      }

      this.xserver = this.xkernel.get_server();
      if (!this.xserver) {
        this.logger.error('Failed to start kernel!');
        throw new Error('Failed to start kernel!');
      }
      this.xkernel.start();
    } catch (e) {
      const msg = getErrorMessage(e, this.Module);
      this.logger.error(msg);
      throw new Error(msg);
    }

    this.logger.log('Kernel successfuly started!');

    this.setKernelReady();

    this.schedulePycCacheSave();
  }

  /**
   * Save the pyc cache once the kernel is idle for a while, so that saving does not
   * delay readiness nor compete with cell executions. Saving costs nothing when no
   * module was compiled.
   */
  protected schedulePycCacheSave(delay = 1000): void {
    if (!this.pycCache) {
      return;
    }
    clearTimeout(this._pycCacheSaveTimer);
    this._pycCacheSaveTimer = setTimeout(() => {
      this.pycCache
        ?.save()
        .catch(e =>
          console.warn('Failed to save the Python bytecode cache', e)
        );
    }, delay);
  }

  /**
   * Create the cache of the Python bytecode compiled at runtime (see `PycCache`).
   *
   * Called after `initializeFileSystem` and before `initializeInterpreter`. Return
   * `undefined` (the default) to disable it. Override it to enable the cache, or to
   * use another storage (`IPycCacheStorage`) or `PycCache` implementation.
   *
   * Kernels which change the environment at runtime must call
   * `this.pycCache?.invalidate()` before doing so.
   */
  protected async createPycCache(
    options: IXeusWorkerKernel.IOptions
  ): Promise<PycCache | undefined> {
    return undefined;
  }

  /**
   * Create the pyc cache and restore it into the FS.
   */
  private async restorePycCache(options: IXeusWorkerKernel.IOptions) {
    try {
      this.pycCache = await this.createPycCache(options);
      await this.pycCache?.restore();
    } catch (e) {
      console.warn('Failed to restore the Python bytecode cache', e);
    }
  }

  protected initializeLogger(
    options: IXeusWorkerKernel.IOptions
  ): IXeusWorkerLogger {
    return new XeusWorkerLoggerBase(options.kernelId);
  }

  /**
   * Initialize the emscripten Module
   * @param options
   */
  protected abstract initializeModule(options: IXeusWorkerKernel.IOptions): any;

  /**
   * Initialize the this.Module.FS as needed
   * @param options
   */
  protected abstract initializeFileSystem(
    options: IXeusWorkerKernel.IOptions
  ): Promise<any>;

  /**
   * Initialize the interpreter if needed
   * @param options
   */
  protected abstract initializeInterpreter(
    options: IXeusWorkerKernel.IOptions
  ): Promise<any>;

  /**
   * Add get_stdin function to globalThis that takes an input_request message, blocks
   * until the corresponding input_reply is received and returns the input_reply message.
   * If an error occurs return an object of the form { error: "Error explanation" }
   * This function is called by xeus-lite's get_stdin.
   */
  protected abstract initializeStdin(
    baseUrl: string,
    browsingContextId: string
  ): void;

  /**
   * Setup custom Emscripten FileSystem
   */
  abstract mount(
    driveName: string,
    mountpoint: string,
    baseUrl: string,
    browsingContextId: string
  ): Promise<void>;

  /**
   * Implements dynamic installation of packages
   */
  protected abstract install(
    options: IInstallationCommandOptions
  ): Promise<void>;

  /**
   * Implements dynamic installation of packages
   */
  protected abstract listInstalledPackages(
    options: IListCommandOptions
  ): Promise<void>;

  protected abstract uninstall(
    options: IUninstallationCommandOptions
  ): Promise<void>;

  /**
   * Process magics prior to executing code
   * @returns the runnable code without magics
   */
  protected async processMagics(code: string) {
    let magicData: ICommandData;
    try {
      magicData = parse(code);
    } catch (e) {
      this.logger.error(e);
      return '';
    }

    const { commands, run } = magicData;
    for (const command of commands) {
      switch (command.type) {
        case 'install':
          await this.install(command.data as IInstallationCommandOptions);
          break;
        case 'list':
          await this.listInstalledPackages(command.data as IListCommandOptions);
          break;
        case 'remove': {
          await this.uninstall(command.data as IUninstallationCommandOptions);
          break;
        }
        default:
          break;
      }
    }
    return run;
  }

  protected xkernel: any;
  protected xserver: any;

  protected setKernelReady: (value: void) => void;

  private _ready: Promise<void>;

  protected logger: IXeusWorkerLogger;
}

export namespace XeusRemoteKernelBase {
  export interface IOptions {}
}
