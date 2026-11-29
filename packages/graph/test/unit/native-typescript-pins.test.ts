import {describe, expect, it} from 'vitest';
import {nativeTypeScriptManifestPinFailure} from '@threadnote/graph/typescript_native_asset_pins';
import {NativeTypeScriptUnavailable} from '@threadnote/graph/typescript_runtime';

const STATIC_LINUX_X64 = '301da05862e87d1a3e9ac025ff603da90f6cbf71f25a7f1b14e5cd6c0798914d';
// The former cgo constructions link against the respective runner images.
const UBUNTU_2404_LINUX_X64 = '0faa85f91e05a506f9a5d61ce643a565960d3e332d55aeb2c28bdbf6372af026';
const UBUNTU_2604_LINUX_X64 = 'e822fbf40a9454e0f3dcb2e088d7b8b3dabf59f7d857c258a2c255abc305dfda';
const WINDOWS_X64 = '9c2422ffa6fef2b11dd8b92034fd75713f712bfb1fd258d7cd55f64cb17193bf';
const WINDOWS_ARM64 = '917afcec788d40117ddb83d3de626e41e573c30ed394bc222a26e876be7060c7';
const MUSL_X64 = '3bcac77c045b51adb2abf49fdcdd58794812d375b0158de5dbde4758ca6bbbba';
const MUSL_ARM64 = '995e184ec33fa6533ff657804e436e070412c96ec5b17c63ca04d2e17091f634';

describe('native TypeScript reviewed-binary admission', () => {
  it('admits only the reviewed static GNU x64 binary and names any refused check', () => {
    expect(nativeTypeScriptManifestPinFailure({sha256: STATIC_LINUX_X64, executable: 'tsc'}, 'linux', 'x64')).toBe(
      undefined,
    );
    expect(nativeTypeScriptManifestPinFailure({sha256: UBUNTU_2404_LINUX_X64, executable: 'tsc'}, 'linux', 'x64')).toBe(
      'manifest-binary',
    );
    expect(nativeTypeScriptManifestPinFailure({sha256: UBUNTU_2604_LINUX_X64, executable: 'tsc'}, 'linux', 'x64')).toBe(
      'manifest-binary',
    );
    expect(nativeTypeScriptManifestPinFailure({sha256: STATIC_LINUX_X64, executable: 'tsc.exe'}, 'linux', 'x64')).toBe(
      'manifest-executable',
    );
    // A reviewed pin never transfers to another host or architecture.
    expect(nativeTypeScriptManifestPinFailure({sha256: STATIC_LINUX_X64, executable: 'tsc'}, 'linux', 'arm64')).toBe(
      'manifest-binary',
    );
    expect(nativeTypeScriptManifestPinFailure({sha256: STATIC_LINUX_X64, executable: 'tsc'}, 'linux', 'riscv64')).toBe(
      'no-reviewed-pin',
    );
  });

  it.each([
    {arch: 'x64', target: 'linux-x64-baseline-musl', pinned: MUSL_X64, foreign: MUSL_ARM64, gnu: STATIC_LINUX_X64},
    {
      arch: 'arm64',
      target: 'linux-arm64-musl',
      pinned: MUSL_ARM64,
      foreign: MUSL_X64,
      gnu: '7fb6b2515af4d314c98c0010b96b8980a6849a161fa4a470a41663e972f48bac',
    },
  ])('binds the reviewed musl $arch compiler to its libc and CPU', ({arch, target, pinned, foreign, gnu}) => {
    const manifest = (sha256: string) => ({sha256, executable: 'tsc'});
    expect(nativeTypeScriptManifestPinFailure(manifest(pinned), 'linux', arch, target)).toBeUndefined();
    expect(nativeTypeScriptManifestPinFailure(manifest(foreign), 'linux', arch, target)).toBe('manifest-binary');
    expect(nativeTypeScriptManifestPinFailure(manifest(gnu), 'linux', arch, target)).toBe('manifest-binary');
    expect(nativeTypeScriptManifestPinFailure(manifest(gnu), 'linux', arch)).toBeUndefined();
    expect(nativeTypeScriptManifestPinFailure(manifest(pinned), 'linux', arch)).toBe('manifest-binary');
  });

  it.each([
    {arch: 'x64', pinned: WINDOWS_X64, foreign: WINDOWS_ARM64},
    {arch: 'arm64', pinned: WINDOWS_ARM64, foreign: WINDOWS_X64},
  ])('admits the reviewed Windows $arch compiler by digest and executable name', ({arch, pinned, foreign}) => {
    expect(nativeTypeScriptManifestPinFailure({sha256: pinned, executable: 'tsc.exe'}, 'win32', arch)).toBeUndefined();
    expect(nativeTypeScriptManifestPinFailure({sha256: foreign, executable: 'tsc.exe'}, 'win32', arch)).toBe(
      'manifest-binary',
    );
    expect(nativeTypeScriptManifestPinFailure({sha256: pinned, executable: 'tsc'}, 'win32', arch)).toBe(
      'manifest-executable',
    );
  });

  it('reports the failing pin check in a value-free message', () => {
    const error = NativeTypeScriptUnavailable.of('pin-mismatch', 'manifest-binary');
    expect(error).toMatchObject({reason: 'pin-mismatch', check: 'manifest-binary'});
    expect(error.message).toBe('Native TypeScript session unavailable [pin-mismatch: manifest-binary]');
    expect(error.message).not.toMatch(/[a-f0-9]{16}|\//u);
    expect(NativeTypeScriptUnavailable.of('missing-asset').message).toBe(
      'Native TypeScript session unavailable [missing-asset]',
    );
  });
});
