// Copyright (c) JupyterLite Contributors
// Distributed under the terms of the Modified BSD License.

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

/**
 * Names of the errno values most commonly raised by the Emscripten FS, used when
 * the kernel does not expose `Module.ERRNO_CODES`. Emscripten uses the WASI errno
 * values (see `wasi/api.h`), which do not change across Emscripten versions.
 */
const FALLBACK_ERRNO_NAMES: Record<number, string> = {
  2: 'EACCES',
  8: 'EBADF',
  10: 'EBUSY',
  19: 'EDQUOT',
  20: 'EEXIST',
  28: 'EINVAL',
  29: 'EIO',
  31: 'EISDIR',
  32: 'ELOOP',
  33: 'EMFILE',
  37: 'ENAMETOOLONG',
  44: 'ENOENT',
  51: 'ENOSPC',
  52: 'ENOSYS',
  54: 'ENOTDIR',
  55: 'ENOTEMPTY',
  63: 'EPERM',
  69: 'EROFS',
  75: 'EXDEV'
};

/**
 * Get the name (e.g. "ENOENT") of an errno value.
 *
 * Emscripten does not export `ERRNO_CODES` on the Module by default: some kernels
 * expose it (e.g. xeus-python), others do not (e.g. xeus-javascript), or expose an
 * empty object. Fall back to `FALLBACK_ERRNO_NAMES` in those cases.
 */
function getErrnoName(errno: number, Module: any): string | undefined {
  const codes = Module?.ERRNO_CODES;
  if (codes && typeof codes === 'object') {
    // First match, like Emscripten does: aliases (e.g. ENOTSUP) come after
    const name = Object.keys(codes).find(key => codes[key] === errno);
    if (name) {
      return name;
    }
  }
  return FALLBACK_ERRNO_NAMES[errno];
}

/**
 * Get a readable message for an Emscripten `FS.ErrnoError`.
 *
 * Without ASSERTIONS (release builds), `FS.ErrnoError` does not extend `Error` and
 * only carries an `errno`, so it would otherwise be stringified as "[object Object]".
 */
function getErrnoErrorMessage(e: any, Module: any): string {
  const code = e.code ?? getErrnoName(e.errno, Module);
  let msg = code
    ? `ErrnoError: ${code} (errno ${e.errno})`
    : `ErrnoError: errno ${e.errno}`;
  if (typeof e.message === 'string' && e.message) {
    msg += `: ${e.message}`;
  }
  return msg;
}

/**
 * Get a readable message for an error thrown by the kernel or its Module.
 */
export function getErrorMessage(e: any, Module: any): string {
  if (typeof e === 'number') {
    return Module.get_exception_message(e);
  } else if (e instanceof WebAssembly.Exception) {
    return Module.getExceptionMessage(e);
  } else if (e?.name === 'ErrnoError' && typeof e.errno === 'number') {
    // The `name` is checked instead of using `instanceof`, as each FS
    // (e.g. PROXYFS) has its own `ErrnoError` class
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
