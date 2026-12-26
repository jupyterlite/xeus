import { test } from '@jupyterlab/galata';

import { expect } from '@playwright/test';

test.describe('General Tests', () => {
  test.beforeEach(({ page }) => {
    page.setDefaultTimeout(600000);

    page.on('console', message => {
      console.log('CONSOLE MSG ---', message.text());
    });
  });

  test('xeus-javascript should execute some code', async ({ page }) => {
    await page.goto('lab/index.html');

    const xjs = page.locator('[title="JavaScript (xjavascript)"]').first();
    await xjs.click();

    // Wait for kernel to be idle
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    await page.notebook.addCell('code', 'console.log("hello from javascript")');
    await page.notebook.runCell(1);

    // Wait for kernel to be idle
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    const cell = await page.notebook.getCellOutput(1);

    const text = await cell?.textContent();

    if (!text) {
      throw new Error('Failed to get cell output');
    }

    if (!/hello from javascript/.test(text)) {
      throw new Error('Cell output does not contain expected value');
    }
  });

  // One notebook per test: starting a xeus-cpp kernel and running a notebook takes
  // around 30s on CI, two of them in a single test get too close to the 60s timeout
  test('xeus-cpp should execute code', async ({ page }) => {
    await page.goto('lab/index.html');

    await page.notebook.open('cpp.ipynb');
    await page.notebook.runCellByCell();
  });

  test('xeus-cpp should execute code using third party libraries', async ({
    page
  }) => {
    await page.goto('lab/index.html');

    await page.notebook.open('cpp-third-party-libs.ipynb');
    await page.notebook.runCellByCell();
  });

  test('xeus-python should execute code', async ({ page }) => {
    await page.goto('lab/index.html');

    const notebook = 'Lorenz.ipynb';

    await page.notebook.open(notebook);
    await page.notebook.runCellByCell();
  });

  test('xeus-r should execute code', async ({ page }) => {
    await page.goto('lab/index.html');

    const notebook = 'r.ipynb';

    await page.notebook.open(notebook);
    await page.notebook.runCellByCell();
  });

  test('(Multi-kernels test) xeus-python from env-default does not have packages', async ({
    page
  }) => {
    await page.goto('lab/index.html');

    const xpython = page
      .locator('[title="Python 3.14 (XPython) [env-default]"]')
      .first();
    await xpython.click();

    await page.notebook.save();

    // Wait for kernel to be idle
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    // xeus-python from env-default does not have bqplot installed.
    await page.notebook.setCell(0, 'code', 'import bqplot');
    await page.notebook.runCell(0);

    // Wait for kernel to be idle
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    let output = await page.notebook.getCellTextOutput(0);
    expect(output![0]).toContain('ModuleNotFoundError');
  });

  test('(Multi-kernels test) xeus-python from env-python have packages', async ({
    page
  }) => {
    await page.goto('lab/index.html');

    const xpython = page
      .locator('[title="Python 3.14 (XPython) [env-python]"]')
      .first();
    await xpython.click();

    await page.notebook.save();

    // Wait for kernel to be idle
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    await page.notebook.setCell(0, 'code', 'import bqplot; print("ok")');
    await page.notebook.runCell(0);

    // Wait for kernel to be idle
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    let output = await page.notebook.getCellTextOutput(0);
    expect(output![0]).not.toContain('ModuleNotFoundError');
    expect(output![0]).toContain('ok');

    await page.notebook.setCell(1, 'code', 'import ipycanvas; print("ok")');
    await page.notebook.runCell(1);

    // Wait for kernel to be idle
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    output = await page.notebook.getCellTextOutput(1);
    expect(output![0]).not.toContain('ModuleNotFoundError');
    expect(output![0]).toContain('ok');
  });

  test('(Multi-kernels test) switch between xeus-python kernels from different environments', async ({
    page
  }) => {
    await page.goto('lab/index.html');

    const switchKernel = async (displayName: string) => {
      await page.locator('.jp-NotebookPanel-toolbar .jp-KernelName').click();
      const dialog = page.locator('.jp-Dialog');
      await dialog.locator('select').selectOption({ label: displayName });
      await dialog.locator('.jp-mod-accept').click();
      await page
        .locator('.jp-NotebookPanel-toolbar .jp-KernelName')
        .getByText(displayName)
        .waitFor();
      await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();
    };

    const importBqplot = async (index: number) => {
      await page.notebook.setCell(index, 'code', 'import bqplot; print("ok")');
      await page.notebook.runCell(index);
      await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();
      return (await page.notebook.getCellTextOutput(index))![0];
    };

    const xpython = page
      .locator('[title="Python 3.14 (XPython) [env-default]"]')
      .first();
    await xpython.click();

    await page.notebook.save();

    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    // Kernel from env-default does not have bqplot installed.
    expect(await importBqplot(0)).toContain('ModuleNotFoundError');

    await switchKernel('Python 3.14 (XPython) [env-python]');
    const output = await importBqplot(1);
    expect(output).not.toContain('ModuleNotFoundError');
    expect(output).toContain('ok');

    // Switching back used to fail once both kernels had been started.
    await switchKernel('Python 3.14 (XPython) [env-default]');
    expect(await importBqplot(2)).toContain('ModuleNotFoundError');
  });

  test('restarting the kernel reuses the compiled wasm module', async ({
    page
  }) => {
    const wasmRequests: string[] = [];
    page.context().on('request', request => {
      if (/\/xeus\/env-default\/bin\/xpython\.wasm/.test(request.url())) {
        wasmRequests.push(request.url());
      }
    });
    const wasmWarnings: string[] = [];
    page.on('console', message => {
      const text = message.text();
      if (
        /Cannot reuse the compiled wasm module|Failed to instantiate the kernel wasm|Cannot get the compiled kernel wasm module/.test(
          text
        )
      ) {
        wasmWarnings.push(text);
      }
    });

    await page.goto('lab/index.html');

    const xpython = page
      .locator('[title="Python 3.14 (XPython) [env-default]"]')
      .first();
    await xpython.click();
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();
    await page.notebook.save();

    await page.notebook.setCell(0, 'code', 'a = 1; print("before restart")');
    await page.notebook.runCell(0);
    expect((await page.notebook.getCellTextOutput(0))![0]).toContain(
      'before restart'
    );

    const wasmRequestsBeforeRestart = wasmRequests.length;
    expect(wasmRequestsBeforeRestart).toBeGreaterThan(0);

    // Restart and wait for the new kernel to be ready
    await page.evaluate(async () => {
      const widget = (window as any).jupyterapp.shell.currentWidget;
      await widget.sessionContext.session.kernel.restart();
    });
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    const output = await page.evaluate(async () => {
      const widget = (window as any).jupyterapp.shell.currentWidget;
      const kernel = widget.sessionContext.session.kernel;
      let text = '';
      const future = kernel.requestExecute({ code: 'print("a" in globals())' });
      future.onIOPub = (msg: any) => {
        if (msg.header.msg_type === 'stream') {
          text += msg.content.text;
        }
      };
      await future.done;
      return text;
    });
    // The kernel was really restarted, and works
    expect(output).toContain('False');

    // The new worker instantiated the module compiled by the previous one
    expect(wasmRequests.length).toBe(wasmRequestsBeforeRestart);
    expect(wasmWarnings).toEqual([]);
  });

  test('the kernel should have access to the file system', async ({ page }) => {
    await page.goto('lab/index.html');

    // Create a Python notebook
    const xpython = page
      .locator('[title="Python 3.14 (XPython) [env-default]"]')
      .first();
    await xpython.click();

    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    await page.notebook.save();

    await page.notebook.setCell(0, 'code', 'import os; os.listdir()');
    await page.notebook.runCell(0);

    const cell = await page.notebook.getCellOutput(0);
    const cellContent = await cell?.textContent();
    const name = 'Untitled.ipynb';
    expect(cellContent).toContain(name);
  });

  test('the kernel should start without the drive when the service worker manager is disabled', async ({
    page
  }, testInfo) => {
    test.skip(
      testInfo.project.name === 'crossoriginisolated',
      'The drive does not need the service worker when cross-origin isolated'
    );

    await page.route('jupyter-lite.json', async route => {
      const response = await route.fetch();
      const body = await response.json();
      body['jupyter-config-data'].disabledExtensions = [
        '@jupyterlite/application-extension:service-worker-manager'
      ];
      await route.fulfill({ response, body: JSON.stringify(body) });
    });

    await page.goto('lab/index.html');

    const xpython = page
      .locator('[title="Python 3.14 (XPython) [env-default]"]')
      .first();
    await xpython.click();

    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    await page.notebook.setCell(
      0,
      'code',
      'import os; print(os.getcwd(), os.path.exists("/drive"))'
    );
    await page.notebook.runCell(0);

    const cell = await page.notebook.getCellOutput(0);
    const cellContent = await cell?.textContent();
    expect(cellContent).toContain('/ False');
  });

  // test('Stdin using python kernel', async ({ page }) => {
  //   await page.goto('lab/index.html');

  //   // Create a Python notebook
  //   const xpython = page
  //     .locator('[title="Python 3.14 (XPython) [env-default]"]')
  //     .first();
  //   await xpython.click();

  //   await page.notebook.save();

  //   await page.notebook.setCell(0, 'code', 'name = input("Prompt:")');
  //   let cell0 = page.notebook.runCell(0); // Do not await yet.

  //   // Run cell containing `input`.
  //   await page.locator('.jp-Stdin >> text=Prompt:').waitFor();
  //   await page.keyboard.insertText('My Name');
  //   await page.keyboard.press('Enter');
  //   await cell0; // await end of cell.

  //   let output = await page.notebook.getCellTextOutput(0);
  //   expect(output![0]).toEqual('Prompt: My Name\n');

  //   await page.notebook.setCell(
  //     0,
  //     'code',
  //     'import getpass; pw = getpass.getpass("Password:")'
  //   );
  //   cell0 = page.notebook.runCell(0); // Do not await yet.

  //   // Run cell containing `input`.
  //   await page.locator('.jp-Stdin >> text=Password:').waitFor();
  //   await page.keyboard.insertText('hidden123');
  //   await page.keyboard.press('Enter');
  //   await cell0; // await end of cell.

  //   output = await page.notebook.getCellTextOutput(0);
  //   expect(output![0]).toEqual('Password: ········\n');
  // });

  test('pip install using python kernel', async ({ page }, testInfo) => {
    test.skip(
      testInfo.project.name === 'crossoriginisolated',
      'Not supported in crossoriginisolated project'
    );

    await page.goto('lab/index.html');

    // Create a Python notebook
    const xpython = page
      .locator('[title="Python 3.14 (XPython) [env-default]"]')
      .first();
    await xpython.click();

    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    await page.notebook.save();

    await page.notebook.setCell(0, 'code', 'import py2vega');
    await page.notebook.runCell(0);

    let output = await page.notebook.getCellTextOutput(0);
    expect(output![0]).toContain('ModuleNotFoundError');

    await page.notebook.setCell(1, 'code', '%pip install py2vega');
    await page.notebook.runCell(1);

    await page.notebook.setCell(2, 'code', 'import py2vega; print("ok")');
    await page.notebook.runCell(2);

    output = await page.notebook.getCellTextOutput(2);
    expect(output![0]).not.toContain('ModuleNotFoundError');
  });

  test('conda install using python kernel', async ({ page }, testInfo) => {
    test.skip(
      testInfo.project.name === 'crossoriginisolated',
      'Not supported in crossoriginisolated project'
    );

    await page.goto('lab/index.html');

    // Create a Python notebook
    const xpython = page
      .locator('[title="Python 3.14 (XPython) [env-default]"]')
      .first();
    await xpython.click();

    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    await page.notebook.save();

    await page.notebook.setCell(0, 'code', 'import ipycanvas');
    await page.notebook.runCell(0);

    let output = await page.notebook.getCellTextOutput(0);
    expect(output![0]).toContain('ModuleNotFoundError');

    await page.notebook.setCell(1, 'code', '%conda install ipycanvas');
    await page.notebook.runCell(1);

    await page.notebook.setCell(2, 'code', 'import ipycanvas; print("ok")');
    await page.notebook.runCell(2);

    output = await page.notebook.getCellTextOutput(2);
    expect(output![0]).not.toContain('ModuleNotFoundError');
    expect(output![0]).toContain('ok');

    await page.notebook.setCell(3, 'code', '!mamba install datascience');
    await page.notebook.runCell(3);

    await page.notebook.setCell(4, 'code', 'import datascience; print("ok")');
    await page.notebook.runCell(4);

    output = await page.notebook.getCellTextOutput(4);
    expect(output![0]).not.toContain('ModuleNotFoundError');
    expect(output![0]).toContain('ok');
  });
});
