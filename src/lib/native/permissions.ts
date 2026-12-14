/**
 * Optional nativeMessaging permission helpers.
 * Requested only when the user turns on the terminal feature, and revoked when turned off.
 */

export const NATIVE_HOST_NAME = 'com.palinurus.helper';

export const NATIVE_MESSAGING_PERMISSION: chrome.permissions.Permissions = {
  permissions: ['nativeMessaging'],
};

export async function hasNativeMessagingPermission(): Promise<boolean> {
  if (!chrome.permissions?.contains) return false;
  try {
    return await chrome.permissions.contains(NATIVE_MESSAGING_PERMISSION);
  } catch {
    return false;
  }
}

export async function requestNativeMessagingPermission(): Promise<boolean> {
  if (!chrome.permissions?.request) return false;
  return await chrome.permissions.request(NATIVE_MESSAGING_PERMISSION);
}

export async function removeNativeMessagingPermission(): Promise<boolean> {
  if (!chrome.permissions?.remove) return false;
  return await chrome.permissions.remove(NATIVE_MESSAGING_PERMISSION);
}

export function isNativeMessagingPermissionEvent(perms: chrome.permissions.Permissions | undefined): boolean {
  return Array.isArray(perms?.permissions) && perms.permissions.includes('nativeMessaging');
}

/**
 * Requests the optional nativeMessaging permission and connects immediately once granted.
 */
export async function enableNativeMessaging(connect: () => unknown): Promise<boolean> {
  const granted = await requestNativeMessagingPermission();
  if (granted) await connect();
  return granted;
}

/**
 * Revokes the optional nativeMessaging permission and disconnects immediately afterward.
 */
export async function disableNativeMessaging(disconnect: () => unknown): Promise<boolean> {
  const removed = await removeNativeMessagingPermission();
  await disconnect();
  return removed;
}
