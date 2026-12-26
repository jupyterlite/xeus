// Copyright (c) JupyterLite Contributors
// Distributed under the terms of the Modified BSD License.

import type { Remote } from 'comlink';

import type { ISignal } from '@lumino/signaling';
import { Signal } from '@lumino/signaling';
import { PromiseDelegate } from '@lumino/coreutils';

import { PageConfig } from '@jupyterlab/coreutils';
import type { Contents } from '@jupyterlab/services';
import { KernelMessage } from '@jupyterlab/services';

import type { IKernel } from '@jupyterlite/services';
import { DriveContentsProcessor } from '@jupyterlite/services';

import type { IXeusWorkerKernel } from './interfaces';

/**
 * Compiled kernel wasm modules, shared by all kernels of this page.
 *
 * A kernel restart creates a new worker. Handing it the WebAssembly.Module compiled
 * by the previous worker avoids recompiling the wasm, and V8 shares the code it has
 * already compiled and optimized (lazily compiled / tiered-up functions included).
 */
const compiledWasmModules = new Map<string, any>();

export abstract class WebWorkerKernelBase implements IKernel {
  /**
   * Instantiate a new WebWorkerKernelBase
   *
   * @param options The instantiation options for a new WebWorkerKernelBase
   */
  constructor(options: WebWorkerKernelBase.IOptions) {
    const { id, name, sendMessage, location, contentsManager } = options;
    this._id = id;
    this._name = name;
    this._location = location;
    this.contentsManager = contentsManager;
    this.contentsProcessor = new DriveContentsProcessor({
      contentsManager: this.contentsManager
    });
    this.sendMessage = sendMessage;
    this.worker = this.initWorker(options);
    this.remoteKernel = this.createRemote(options);
    this.initRemote(options)
      .then(() => this.initFileSystem(options))
      .then(this._ready.resolve.bind(this._ready));
  }

  /**
   * Load the worker.
   */
  abstract initWorker(options: WebWorkerKernelBase.IOptions): Worker;

  /**
   * Create the remote kernel.
   */
  abstract createRemote(
    options: WebWorkerKernelBase.IOptions
  ): IXeusWorkerKernel | Remote<IXeusWorkerKernel>;

  /**
   * Initialize the remote kernel.
   *
   * Passes the wasm module compiled by a previous kernel of the same kind, if any;
   * otherwise fetches the module compiled by this worker for the next one.
   *
   * @param options The kernel options
   * @param extraInitOptions Additional options passed to the remote `initialize`
   */
  protected async initRemote(
    options: WebWorkerKernelBase.IOptions,
    extraInitOptions: { [key: string]: any } = {}
  ): Promise<void> {
    const initOptions = {
      baseUrl: PageConfig.getBaseUrl(),
      kernelId: this.id,
      mountDrive: options.mountDrive,
      kernelSpec: options.kernelSpec,
      browsingContextId: options.browsingContextId,
      ...extraInitOptions
    };

    // argv[0] is the path of the kernel binary, which includes the environment
    // name (xeus/<env>/bin/<kernel>.js): kernels of the same name in different
    // environments do not share a module.
    const cacheKey = [
      PageConfig.getBaseUrl(),
      options.kernelSpec?.name,
      options.kernelSpec?.argv?.[0]
    ].join('|');
    const wasmModule = compiledWasmModules.get(cacheKey);

    if (wasmModule) {
      try {
        return await this.remoteKernel.initialize({
          ...initOptions,
          wasmModule
        });
      } catch (e: any) {
        if (e?.name !== 'DataCloneError') {
          throw e;
        }
        // The transport cannot clone a WebAssembly.Module: let the worker compile it
        compiledWasmModules.delete(cacheKey);
        return await this.remoteKernel.initialize(initOptions);
      }
    }

    await this.remoteKernel.initialize(initOptions);
    // Keep the compiled module for the next kernel (e.g. restart), without delaying this one
    Promise.resolve(this.remoteKernel.getWasmModule())
      .then(m => {
        if (m instanceof WebAssembly.Module) {
          compiledWasmModules.set(cacheKey, m);
        }
      })
      .catch(e =>
        console.warn('Cannot get the compiled kernel wasm module', e)
      );
  }

  async handleMessage(msg: KernelMessage.IMessage): Promise<void> {
    // The worker waiting in processControlRequest cannot get messages any other way.
    if (
      msg.channel === 'control' &&
      (this._busy > 0 || this._controlDelegate !== undefined)
    ) {
      this._handleControlMessageWhileBusy(msg);
      return;
    }

    this._parent = msg;
    this._parentHeader = msg.header;

    // input_reply messages answer the worker while it is busy (they are sent
    // outside of the message queue): they don't make it busy.
    if (msg.channel === 'control' || msg.header.msg_type === 'input_reply') {
      await this._sendMessageToWorker(msg);
      return;
    }

    // While the worker processes this message, it cannot process another one:
    // control messages are kept here, for the kernel to get them through
    // processControlRequest if it needs them meanwhile (e.g. a debugger stopped
    // at a breakpoint), else sent to the worker once it is done.
    // A kernel can run a cell after processMessage returns (xeus-python runs
    // it as an asyncio task, e.g. to support top-level await): it is busy until
    // the execute_reply.
    let execution: PromiseDelegate<void> | undefined;
    if (msg.header.msg_type === 'execute_request') {
      execution = new PromiseDelegate<void>();
      this._executions.set(msg.header.msg_id, execution);
    }
    this._busy++;
    try {
      await this._sendMessageToWorker(msg);
      await execution?.promise;
    } finally {
      this._executions.delete(msg.header.msg_id);
      if (this._busy === 1) {
        await this._flushControlMessages();
      }
      this._busy--;
    }
  }

  /**
   * Get the next control message, waiting for it if needed.
   *
   * Called on behalf of the worker while it is busy: through SharedArrayBuffer (see
   * `IXeusWorkerKernel.processControlRequest`), or through the service worker.
   */
  processControlRequest(): Promise<KernelMessage.IMessage> {
    const msg = this._controlMessages.shift();
    if (msg !== undefined) {
      return Promise.resolve(msg);
    }
    this._controlDelegate = new PromiseDelegate<KernelMessage.IMessage>();
    return this._controlDelegate.promise;
  }

  private _handleControlMessageWhileBusy(msg: KernelMessage.IMessage): void {
    const delegate = this._controlDelegate;
    if (delegate !== undefined) {
      this._controlDelegate = undefined;
      delegate.resolve(msg);
    } else {
      this._controlMessages.push(msg);
    }
  }

  /**
   * Send the control messages that arrived while the worker was busy, and
   * that the kernel did not get through processControlRequest.
   */
  private async _flushControlMessages(): Promise<void> {
    let msg: KernelMessage.IMessage | undefined;
    while ((msg = this._controlMessages.shift()) !== undefined) {
      this._parent = msg;
      this._parentHeader = msg.header;
      try {
        await this._sendMessageToWorker(msg);
      } catch (e) {
        console.error('Failed to send a control message to the kernel', e);
      }
    }
  }

  protected processWorkerMessage(msg: any) {
    if (!msg.header) {
      // Special handling for pyjs's webbrowser module
      // Allows:
      // import webbrowser; webbrowser.open('https://google.com')
      if (msg.OPEN_TAB) {
        const { url } = msg.OPEN_TAB;
        window.open(url)?.focus();
      }

      // Custom msg bypassing comlink/coincident protocol
      if (msg._stream) {
        const parentHeaderValue = this.parentHeader;
        const { name, text } = msg._stream;
        if (name === 'stderr') {
          const errorMessage =
            KernelMessage.createMessage<KernelMessage.IExecuteReplyMsg>({
              msgType: 'execute_reply',
              channel: 'shell',
              parentHeader:
                parentHeaderValue as KernelMessage.IHeader<'execute_request'>,
              session: parentHeaderValue?.session ?? '',
              content: {
                execution_count: msg._stream.executionCount,
                status: 'error',
                ename: msg._stream.ename,
                evalue: msg._stream.evalue,
                traceback: msg._stream.traceback.join('')
              }
            });
          this.sendMessage(errorMessage);
          this._endExecution(parentHeaderValue?.msg_id);
        }

        const message = KernelMessage.createMessage<KernelMessage.IStreamMsg>({
          channel: 'iopub',
          msgType: 'stream',
          session: parentHeaderValue?.session ?? '',
          parentHeader: parentHeaderValue,
          content: {
            name,
            text
          }
        });

        this.sendMessage(message);
        return;
      } else {
        return;
      }
    }

    msg.header.session = this.parentHeader?.session ?? '';
    msg.session = this.parentHeader?.session ?? '';

    if (
      msg.header.msg_type === 'kernel_info_reply' &&
      !this.canReceiveControlWhileBusy
    ) {
      // The kernel could not get the debug requests while it is stopped.
      // Protocol >= 5.5 advertises the debugger in supported_features.
      if (msg.content?.debugger) {
        msg.content.debugger = false;
      }
      if (Array.isArray(msg.content?.supported_features)) {
        msg.content.supported_features = msg.content.supported_features.filter(
          (feature: string) => feature !== 'debugger'
        );
      }
    }

    this.sendMessage(msg);

    if (msg.header.msg_type === 'execute_reply') {
      this._endExecution(msg.parent_header?.msg_id);
    }
  }

  /**
   * End the execution of the execute_request `msgId` (see handleMessage).
   */
  private _endExecution(msgId: string | undefined): void {
    if (msgId !== undefined) {
      this._executions.get(msgId)?.resolve();
    }
  }

  private async _sendMessageToWorker(msg: any): Promise<void> {
    if (msg.header.msg_type === 'input_reply') {
      this.inputDelegate.resolve(msg);
    } else {
      await this.remoteKernel.processMessage({ msg, parent: this.parent });
    }
  }

  /**
   * Get the last parent header
   */
  get parentHeader():
    | KernelMessage.IHeader<KernelMessage.MessageType>
    | undefined {
    return this._parentHeader;
  }

  /**
   * Get the last parent message (mimick ipykernel's get_parent)
   */
  get parent(): KernelMessage.IMessage | undefined {
    return this._parent;
  }

  /**
   * Get the kernel location
   */
  get location(): string {
    return this._location;
  }

  /**
   * A promise that is fulfilled when the kernel is ready.
   */
  get ready(): Promise<void> {
    return this._ready.promise;
  }

  /**
   * Return whether the kernel is disposed.
   */
  get isDisposed(): boolean {
    return this._isDisposed;
  }

  /**
   * A signal emitted when the kernel is disposed.
   */
  get disposed(): ISignal<this, void> {
    return this._disposed;
  }

  /**
   * Dispose the kernel.
   */
  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.worker.terminate();
    // The terminated worker will not reply anymore.
    for (const execution of this._executions.values()) {
      execution.resolve();
    }
    this._executions.clear();
    (this.worker as any) = null;
    (this.remoteKernel as any) = null;
    this._isDisposed = true;
    this._disposed.emit(void 0);
  }

  /**
   * Get the kernel id
   */
  get id(): string {
    return this._id;
  }

  /**
   * Get the name of the kernel
   */
  get name(): string {
    return this._name;
  }

  protected async initFileSystem(options: WebWorkerKernelBase.IOptions) {
    let driveName: string;
    let localPath: string;

    if (options.location.includes(':')) {
      const parts = options.location.split(':');
      driveName = parts[0];
      localPath = parts[1];
    } else {
      driveName = '';
      localPath = options.location;
    }

    await this.remoteKernel.ready();

    if (options.mountDrive) {
      await this.remoteKernel.mount(
        driveName,
        '/drive',
        PageConfig.getBaseUrl(),
        options.browsingContextId
      );
    }

    const filesLocalPath = `/files/${localPath}`;
    if (localPath && (await this.remoteKernel.isDir(filesLocalPath))) {
      await this.remoteKernel.cd(filesLocalPath);
    } else if (await this.remoteKernel.isDir('/files')) {
      await this.remoteKernel.cd('/files');
    } else if (options.mountDrive) {
      await this.remoteKernel.cd(`/drive/${localPath}`);
    }
  }

  private _id: string;
  private _name: string;
  private _location: string;
  private _isDisposed = false;
  private _disposed = new Signal<this, void>(this);

  protected contentsManager: Contents.IManager;
  protected contentsProcessor: DriveContentsProcessor;
  protected remoteKernel: IXeusWorkerKernel | Remote<IXeusWorkerKernel>;
  protected worker: Worker;
  protected sendMessage: IKernel.SendMessage;
  protected inputDelegate = new PromiseDelegate<KernelMessage.IInputReplyMsg>();

  /**
   * Whether the worker can get control messages while it is busy (see
   * `processControlRequest`). If not, the kernel does not advertise a debugger.
   */
  protected canReceiveControlWhileBusy = false;

  private _busy = 0;
  private _executions = new Map<string, PromiseDelegate<void>>();
  private _controlMessages: KernelMessage.IMessage[] = [];
  private _controlDelegate: PromiseDelegate<KernelMessage.IMessage> | undefined;

  private _parentHeader:
    | KernelMessage.IHeader<KernelMessage.MessageType>
    | undefined = undefined;
  private _parent: KernelMessage.IMessage | undefined = undefined;
  private _ready = new PromiseDelegate<void>();
}

/**
 * A namespace for WebWorkerKernelBase statics.
 */
export namespace WebWorkerKernelBase {
  /**
   * The instantiation options for a Pyodide kernel
   */
  export interface IOptions extends IKernel.IOptions {
    contentsManager: Contents.IManager;
    mountDrive: boolean;
    kernelSpec: any;
    browsingContextId: string;
  }
}
