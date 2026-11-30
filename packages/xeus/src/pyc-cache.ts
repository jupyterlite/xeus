// Copyright (c) JupyterLite Contributors
// Distributed under the terms of the Modified BSD License.

/**
 * Small non-cryptographic string hash (two FNV-1a style lanes), good enough for a cache key.
 */
function hashString(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/**
 * Pyc cache key of an empack environment: environment name + fingerprint of the
 * packed package set, so any change of the environment invalidates the cache.
 */
export function envFingerprint(envName: string, empackEnvMeta: any): string {
  const pkgs = (empackEnvMeta?.packages ?? [])
    .map((p: any) => `${p.name}=${p.version}=${p.build}=${p.filename ?? ''}`)
    .sort()
    .join('\n');
  return `${envName}:${hashString(pkgs)}`;
}
