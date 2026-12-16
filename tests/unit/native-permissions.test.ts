import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const contains = vi.fn<() => Promise<boolean>>();
const request = vi.fn<() => Promise<boolean>>();
const remove = vi.fn<() => Promise<boolean>>();

vi.stubGlobal('chrome', {
  permissions: {
    contains,
    request,
    remove,
  },
});

const {
  NATIVE_HOST_NAME,
  NATIVE_MESSAGING_PERMISSION,
  disableNativeMessaging,
  enableNativeMessaging,
  hasNativeMessagingPermission,
  isNativeMessagingPermissionEvent,
  removeNativeMessagingPermission,
  requestNativeMessagingPermission,
} = await import('../../src/lib/native/permissions');

describe('manifest optional_permissions', () => {
  it('declares nativeMessaging under optional_permissions, not permissions, and omits offscreen', () => {
    const manifestPath = resolve(import.meta.dirname, '../../public/manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      permissions?: string[];
      optional_permissions?: string[];
    };
    expect(manifest.optional_permissions).toContain('nativeMessaging');
    expect(manifest.permissions ?? []).not.toContain('nativeMessaging');
    expect(manifest.permissions ?? []).not.toContain('offscreen');
    expect(manifest.optional_permissions ?? []).not.toContain('offscreen');
  });
});

describe('nativeMessaging permissions', () => {
  beforeEach(() => {
    contains.mockReset();
    request.mockReset();
    remove.mockReset();
  });

  it('uses the com.palinurus.helper native host name', () => {
    expect(NATIVE_HOST_NAME).toBe('com.palinurus.helper');
    expect(NATIVE_MESSAGING_PERMISSION).toEqual({ permissions: ['nativeMessaging'] });
  });

  it('checks whether nativeMessaging permission is currently granted', async () => {
    contains.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(hasNativeMessagingPermission()).resolves.toBe(true);
    await expect(hasNativeMessagingPermission()).resolves.toBe(false);
    expect(contains).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
  });

  it('requests and removes nativeMessaging permission via chrome.permissions', async () => {
    request.mockResolvedValueOnce(true);
    remove.mockResolvedValueOnce(true);
    await expect(requestNativeMessagingPermission()).resolves.toBe(true);
    await expect(removeNativeMessagingPermission()).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
    expect(remove).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
  });

  it('connects immediately after approval and skips connect on denial', async () => {
    const connect = vi.fn();
    request.mockResolvedValueOnce(true);
    await expect(enableNativeMessaging(connect)).resolves.toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);

    connect.mockClear();
    request.mockResolvedValueOnce(false);
    await expect(enableNativeMessaging(connect)).resolves.toBe(false);
    expect(connect).not.toHaveBeenCalled();
  });

  it('disconnects immediately after revoking permission', async () => {
    const disconnect = vi.fn();
    remove.mockResolvedValueOnce(true);
    await expect(disableNativeMessaging(disconnect)).resolves.toBe(true);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('identifies permission change events for nativeMessaging', () => {
    expect(isNativeMessagingPermissionEvent({ permissions: ['nativeMessaging'] })).toBe(true);
    expect(isNativeMessagingPermissionEvent({ permissions: ['tabs', 'nativeMessaging'] })).toBe(true);
    expect(isNativeMessagingPermissionEvent({ permissions: ['tabs'] })).toBe(false);
    expect(isNativeMessagingPermissionEvent({})).toBe(false);
  });
});
