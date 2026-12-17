// Copyright (c) Thorsten Beier
// Copyright (c) JupyterLite Contributors
// Distributed under the terms of the Modified BSD License.

import type {
  JupyterFrontEndPlugin,
  JupyterFrontEnd
} from '@jupyterlab/application';
import type { ILogPayload } from '@jupyterlab/logconsole';
import { ILoggerRegistry } from '@jupyterlab/logconsole';
import { PageConfig, URLExt } from '@jupyterlab/coreutils';

import { IServiceWorkerManager } from '@jupyterlite/apputils';
import type { IKernel } from '@jupyterlite/services';
import { IKernelSpecs } from '@jupyterlite/services';

import {
  WebWorkerKernel,
  waitForServiceWorkerControl
} from '@jupyterlite/xeus';

import { IEmpackEnvMetaFile } from './tokens';

/**
 * Interface for items in the kernel list (kernels.json file), created in XeusAddon.
 */
interface IKernelListItem {
  env_name: string;
  kernel: string;
  /**
   * How the environment was built: 'mambajs' (environment file) or 'empack'
   * (local prefix). Defaults to 'empack' for older builds.
   */
  env_type?: 'mambajs' | 'empack';
}

/**
 * Fetches JSON data synchronously using a blocking XMLHttpRequest.
 *
 * @param {string} url - The relative URL to fetch the JSON data from.
 * @returns {any} - The parsed JSON data, or undefined if the browser does not
 * support (or refuses) blocking requests.
 * @throws {Error} - Throws an error if the HTTP request fails.
 */
function getJsonSync(url: string): any {
  const jsonUrl = URLExt.join(PageConfig.getBaseUrl(), url);
  const xhr = new XMLHttpRequest();
  try {
    xhr.open('GET', jsonUrl, false);
    xhr.send(null);
  } catch (err) {
    console.warn(
      `Blocking request for ${jsonUrl} failed, falling back to fetch: ${err}`
    );
    return undefined;
  }

  if (xhr.status < 200 || xhr.status >= 300) {
    throw new Error(`HTTP error! status: ${xhr.status}`);
  }
  return JSON.parse(xhr.responseText);
}

/**
 * Fetches JSON data from the specified URL asynchronously using the Fetch API.
 *
 * @param {string} url - The relative URL to fetch the JSON data from.
 * @returns {Promise<any>} - A promise that resolves to the parsed JSON data.
 * @throws {Error} - Throws an error if the HTTP request fails.
 */
async function getJsonAsync(url: string): Promise<any> {
  const jsonUrl = URLExt.join(PageConfig.getBaseUrl(), url);
  const response = await fetch(jsonUrl, { method: 'GET' });

  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`);
  }

  return await response.json();
}

const KERNEL_LIST_URL = 'xeus/kernels.json';

function kernelSpecUrl(item: IKernelListItem): string {
  return `xeus/${item.env_name}/${item.kernel}/kernel.json`;
}

/**
 * Loads the kernel list and all kernel specs using blocking requests.
 *
 * @returns The kernel list items and their specs, or undefined if blocking
 * requests are not supported by the browser.
 */
function loadKernelSpecsSync():
  | { item: IKernelListItem; spec: any }[]
  | undefined {
  const kernelList: IKernelListItem[] | undefined =
    getJsonSync(KERNEL_LIST_URL);
  if (kernelList === undefined) {
    return undefined;
  }

  const result: { item: IKernelListItem; spec: any }[] = [];
  for (const item of kernelList) {
    const spec = getJsonSync(kernelSpecUrl(item));
    if (spec === undefined) {
      return undefined;
    }
    result.push({ item, spec });
  }
  return result;
}

/**
 * Loads the kernel list and all kernel specs using the Fetch API.
 */
async function loadKernelSpecsAsync(): Promise<
  { item: IKernelListItem; spec: any }[]
> {
  const kernelList: IKernelListItem[] = await getJsonAsync(KERNEL_LIST_URL);
  return Promise.all(
    kernelList.map(async item => ({
      item,
      spec: await getJsonAsync(kernelSpecUrl(item))
    }))
  );
}

const kernelPlugin: JupyterFrontEndPlugin<void> = {
  id: '@jupyterlite/xeus-kernel:register',
  autoStart: true,
  requires: [IKernelSpecs],
  optional: [IServiceWorkerManager, IEmpackEnvMetaFile, ILoggerRegistry],
  activate: (
    app: JupyterFrontEnd,
    kernelspecs: IKernelSpecs,
    serviceWorker?: IServiceWorkerManager,
    empackEnvMetaFile?: IEmpackEnvMetaFile,
    loggerRegistry?: ILoggerRegistry
  ): void => {
    const contentsManager = app.serviceManager.contents;

    // Without SharedArrayBuffer, a kernel stopped at a breakpoint gets the debug
    // requests through the service worker (/api/debugger/xeus), whose handler gets
    // them from the kernel. Requires @jupyterlite/apputils >= 0.9.
    const runningKernels = new Map<string, WebWorkerKernel>();
    const debuggerViaServiceWorker =
      !crossOriginIsolated &&
      typeof (serviceWorker as any)?.registerDebuggerHandler === 'function';
    if (debuggerViaServiceWorker) {
      (serviceWorker as any).registerDebuggerHandler(
        'xeus',
        async (data: { kernelId: string }): Promise<any> => {
          const kernel = runningKernels.get(data?.kernelId);
          if (kernel === undefined) {
            return { error: `No xeus kernel with id '${data?.kernelId}'` };
          }
          return await kernel.processControlRequest();
        }
      );
    }

    const registerKernelSpecs = (
      kernels: { item: IKernelListItem; spec: any }[]
    ): void => {
      const kernelNames = kernels.map(({ item }) => item.kernel);
      const duplicateNames = kernelNames.filter(
        (item, index) => kernelNames.indexOf(item) !== index
      );

      for (const { item, spec: kernelspec } of kernels) {
        const { env_name, kernel, env_type } = item;
        kernelspec.name = kernel;
        kernelspec.dir = kernel;
        kernelspec.envName = env_name;
        kernelspec.envType = env_type ?? 'empack';

        if (
          !crossOriginIsolated &&
          !debuggerViaServiceWorker &&
          kernelspec.metadata?.debugger
        ) {
          // The kernel cannot get the debug requests while it is stopped
          // without SharedArrayBuffer or service worker (see processControlRequest).
          // If the service worker turns out not to control the page, the kernel
          // does not advertise a debugger in its kernel_info_reply.
          kernelspec.metadata.debugger = false;
        }

        if (duplicateNames.includes(kernel)) {
          // Ensure kernelspec.name and display_name are unique.
          kernelspec.name = `${kernel} (${env_name})`;
          kernelspec.display_name = `${kernelspec.display_name} [${env_name}]`;
        }

        for (const [key, value] of Object.entries(kernelspec.resources)) {
          kernelspec.resources[key] = URLExt.join(
            PageConfig.getBaseUrl(),
            value as string
          );
        }
        kernelspecs.register({
          spec: kernelspec,
          create: async (options: IKernel.IOptions): Promise<IKernel> => {
            // If kernelspec.name contains a space then the actual name of the executable
            // is only the part before the space.
            // Use a copy so that the registered kernelspec keeps its unique name,
            // otherwise the kernel cannot be found by name once it has been started.
            const spec = { ...kernelspec, name: kernelspec.name.split(' ')[0] };

            // Wait for the service worker to control the page, so that the drive
            // can be reached through it.
            if (!crossOriginIsolated) {
              await waitForServiceWorkerControl(serviceWorker);
            }

            // The drive is reached through SharedArrayBuffer when the page is
            // cross-origin isolated, and through the service worker otherwise. Mount
            // it only if one of the two is actually available right now: mounting it
            // on a page the service worker does not control leaves every filesystem
            // call of this kernel unanswered.
            const mountDrive =
              crossOriginIsolated ||
              !!(serviceWorker?.enabled && navigator.serviceWorker?.controller);

            if (mountDrive) {
              console.info(
                `${spec.name} contents will be synced with Jupyter Contents`
              );
            } else {
              console.warn(
                `${spec.name} contents will NOT be synced with Jupyter Contents`
              );
            }
            const link = empackEnvMetaFile
              ? await empackEnvMetaFile.getLink(spec)
              : '';

            const kernel = new WebWorkerKernel({
              ...options,
              contentsManager,
              mountDrive,
              kernelSpec: spec,
              empackEnvMetaLink: link,
              browsingContextId: serviceWorker?.browsingContextId || '',
              // Same condition as for the drive: the requests of the worker go
              // through the service worker only if it controls the page.
              controlViaServiceWorker: debuggerViaServiceWorker && mountDrive
            });
            runningKernels.set(kernel.id, kernel);
            kernel.disposed.connect(() => {
              // A restarted kernel keeps its id: do not remove its successor.
              if (runningKernels.get(kernel.id) === kernel) {
                runningKernels.delete(kernel.id);
              }
            });
            return kernel;
          }
        });
      }

      // @ts-expect-error: refreshSpecs() is not doing what it says it does, so we don't use it
      app.serviceManager.kernelspecs._specsChanged.emit(
        app.serviceManager.kernelspecs.specs
      );
    };

    // Fetch kernel specs, using blocking requests if the browser supports them
    let kernels: { item: IKernelListItem; spec: any }[] | undefined;
    try {
      kernels = loadKernelSpecsSync();
    } catch (err) {
      console.log(`Could not fetch xeus kernel specs: ${err}`);
      throw err;
    }

    if (kernels !== undefined) {
      registerKernelSpecs(kernels);
    } else {
      loadKernelSpecsAsync()
        .then(registerKernelSpecs)
        .catch(err => {
          console.error(`Could not fetch xeus kernel specs: ${err}`);
        });
    }

    // Kernel logs
    if (loggerRegistry) {
      const channel = new BroadcastChannel('/xeus-kernel-logs-broadcast');

      channel.addEventListener('message', event => {
        const { kernelId, payload } = event.data as {
          kernelId: string;
          payload: ILogPayload;
        };

        const { sessions } = app.serviceManager;

        // Find the session path that corresponds to the kernel ID
        let sessionPath = '';
        for (const session of sessions.running()) {
          if (session.kernel?.id === kernelId) {
            sessionPath = session.path;
            break;
          }
        }

        const logger = loggerRegistry.getLogger(sessionPath);
        logger.log(payload);
      });
    }
  }
};

const empackEnvMetaPlugin: JupyterFrontEndPlugin<IEmpackEnvMetaFile> = {
  id: '@jupyterlite/xeus:empack-env-meta',
  autoStart: true,
  provides: IEmpackEnvMetaFile,
  activate: (): IEmpackEnvMetaFile => {
    return {
      getLink: async (kernelspec: Record<string, any>) => {
        const { envName } = kernelspec;
        const kernel_root_url = URLExt.join(
          PageConfig.getBaseUrl(),
          `xeus/${envName}`
        );
        return `${kernel_root_url}`;
      }
    };
  }
};

export default [empackEnvMetaPlugin, kernelPlugin];
export { IEmpackEnvMetaFile };
