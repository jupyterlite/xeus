// Copyright (c) JupyterLite Contributors
// Distributed under the terms of the Modified BSD License.

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { getErrorMessage } from '../src/errors.ts';

/**
 * The `ERRNO_CODES` of real kernels, extracted from the xeus-python, xeus-cpp,
 * xeus-r and xeus-javascript builds (identical in all of them).
 */
const ERRNO_CODES: Record<string, number> = JSON.parse(
  readFileSync(new URL('./errno-codes.json', import.meta.url), 'utf8')
);

/**
 * `FS.ErrnoError` as defined by Emscripten without ASSERTIONS (release builds):
 * it does not extend `Error` and only carries an `errno`.
 */
class ReleaseErrnoError {
  name = 'ErrnoError';
  errno: number;
  constructor(errno: number) {
    this.errno = errno;
  }
}

/**
 * `FS.ErrnoError` as defined by Emscripten with ASSERTIONS (debug builds).
 */
class DebugErrnoError extends Error {
  name = 'ErrnoError';
  errno: number;
  code: string | undefined;
  constructor(errno: number, message: string) {
    super(message);
    this.errno = errno;
    this.code = Object.keys(ERRNO_CODES).find(
      key => ERRNO_CODES[key] === errno
    );
  }
}

const ENOENT = ERRNO_CODES.ENOENT;

describe('getErrorMessage', () => {
  describe('FS.ErrnoError', () => {
    it('uses Module.ERRNO_CODES when the kernel exposes it', () => {
      const msg = getErrorMessage(new ReleaseErrnoError(ENOENT), {
        ERRNO_CODES
      });
      assert.equal(msg, `ErrnoError: ENOENT (errno ${ENOENT})`);
    });

    it('names every errno of Module.ERRNO_CODES like Emscripten does', () => {
      for (const errno of new Set(Object.values(ERRNO_CODES))) {
        // Emscripten keeps the first name for aliases (e.g. EAGAIN/EWOULDBLOCK)
        const name = Object.keys(ERRNO_CODES).find(
          key => ERRNO_CODES[key] === errno
        );
        const msg = getErrorMessage(new ReleaseErrnoError(errno), {
          ERRNO_CODES
        });
        assert.equal(msg, `ErrnoError: ${name} (errno ${errno})`);
      }
      assert.equal(
        getErrorMessage(new ReleaseErrnoError(ERRNO_CODES.ENOTSUP), {
          ERRNO_CODES
        }),
        `ErrnoError: EOPNOTSUPP (errno ${ERRNO_CODES.ENOTSUP})`
      );
    });

    // Kernels may not expose Module.ERRNO_CODES (e.g. xeus-javascript), expose it
    // as an empty object, or the error may happen before the Module exists
    for (const [label, Module] of [
      ['without Module.ERRNO_CODES', {}],
      ['with an empty Module.ERRNO_CODES', { ERRNO_CODES: {} }],
      ['with a non-object Module.ERRNO_CODES', { ERRNO_CODES: 42 }],
      ['with an undefined Module', undefined],
      ['with a null Module', null]
    ] as [string, any][]) {
      it(`falls back to the built-in names ${label}`, () => {
        assert.equal(
          getErrorMessage(new ReleaseErrnoError(ENOENT), Module),
          `ErrnoError: ENOENT (errno ${ENOENT})`
        );
      });
    }

    it('falls back to the built-in names when Module.ERRNO_CODES misses the errno', () => {
      const msg = getErrorMessage(new ReleaseErrnoError(ENOENT), {
        ERRNO_CODES: { EPERM: ERRNO_CODES.EPERM }
      });
      assert.equal(msg, `ErrnoError: ENOENT (errno ${ENOENT})`);
    });

    it('built-in names match the real errno values', () => {
      // Without Module.ERRNO_CODES, an errno is either given its real name, or none
      for (const errno of new Set(Object.values(ERRNO_CODES))) {
        const name = Object.keys(ERRNO_CODES).find(
          key => ERRNO_CODES[key] === errno
        );
        const msg = getErrorMessage(new ReleaseErrnoError(errno), {});
        assert.ok(
          msg === `ErrnoError: ${name} (errno ${errno})` ||
            msg === `ErrnoError: errno ${errno}`,
          `errno ${errno} (${name}) gives "${msg}"`
        );
      }
    });

    it('built-in names cover the common FS errors', () => {
      for (const name of [
        'EACCES',
        'EBADF',
        'EBUSY',
        'EEXIST',
        'EINVAL',
        'EIO',
        'EISDIR',
        'ELOOP',
        'EMFILE',
        'ENAMETOOLONG',
        'ENOENT',
        'ENOSPC',
        'ENOSYS',
        'ENOTDIR',
        'ENOTEMPTY',
        'EPERM',
        'EROFS',
        'EXDEV'
      ]) {
        const errno = ERRNO_CODES[name];
        assert.equal(
          getErrorMessage(new ReleaseErrnoError(errno), {}),
          `ErrnoError: ${name} (errno ${errno})`
        );
      }
    });

    it('shows the bare errno when it is unknown', () => {
      assert.equal(
        getErrorMessage(new ReleaseErrnoError(999), { ERRNO_CODES }),
        'ErrnoError: errno 999'
      );
      assert.equal(
        getErrorMessage(new ReleaseErrnoError(999), {}),
        'ErrnoError: errno 999'
      );
    });

    it('uses the code and message of debug builds', () => {
      const msg = getErrorMessage(
        new DebugErrnoError(ENOENT, 'No such file or directory'),
        {}
      );
      assert.equal(
        msg,
        `ErrnoError: ENOENT (errno ${ENOENT}): No such file or directory`
      );
    });

    it('never gives "[object Object]"', () => {
      const msg = getErrorMessage(new ReleaseErrnoError(ENOENT), {});
      assert.notEqual(String(new ReleaseErrnoError(ENOENT)), msg);
      assert.ok(!new Error(msg).message.includes('[object Object]'));
    });
  });

  describe('other errors', () => {
    it('keeps the message of an Error', () => {
      assert.equal(getErrorMessage(new Error('boom'), {}), 'Error: boom');
      assert.equal(
        getErrorMessage(new TypeError('bad type'), {}),
        'TypeError: bad type'
      );
    });

    it('keeps a string as is', () => {
      assert.equal(
        getErrorMessage('Failed to start kernel!', {}),
        'Failed to start kernel!'
      );
    });

    it('shows the content of a plain object', () => {
      assert.equal(getErrorMessage({ a: 1 }, {}), '{"a":1}');
    });

    it('does not throw on a circular plain object', () => {
      const e: any = {};
      e.self = e;
      assert.equal(getErrorMessage(e, {}), '[object Object]');
    });

    it('handles undefined and null', () => {
      assert.equal(getErrorMessage(undefined, {}), 'undefined');
      assert.equal(getErrorMessage(null, {}), 'null');
    });

    it('does not treat an object without a numeric errno as an ErrnoError', () => {
      assert.equal(
        getErrorMessage({ name: 'ErrnoError' }, {}),
        '{"name":"ErrnoError"}'
      );
    });

    it('uses the Module for C++ exception pointers', () => {
      const Module = { get_exception_message: (ptr: number) => `C++ ${ptr}` };
      assert.equal(getErrorMessage(1234, Module), 'C++ 1234');
    });
  });
});
