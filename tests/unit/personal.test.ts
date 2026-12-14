import { beforeEach, expect, it, vi } from 'vitest';
import { getVaultStatus, lockVault, resetVault, saveVaultEntries, setupVault, unlockVault, updateVaultEntries, updateVaultProfiles, loadVaultProfiles } from '../../src/lib/vault/store';
import { newPersonalField, PERSONAL_META_KEY } from '../../src/lib/vault/personal';
import { loadPersonalFields, updatePersonalFields, listPersonalMetadata } from '../../src/lib/vault/store';

function area() {
  const data: Record<string, unknown> = {};
  return {
    data,
    get: async (key: string) => ({ [key]: structuredClone(data[key]) }),
    set: async (items: Record<string, unknown>) => Object.assign(data, structuredClone(items)),
    remove: async (key: string) => { delete data[key]; },
  };
}
const local = area();
const session = area();
vi.stubGlobal('chrome', { storage: { local, session } });
beforeEach(() => {
  for (const a of [local, session]) for (const k of Object.keys(a.data)) delete a.data[k];
});
const pass = 'correct horse battery';
const mobile = { label: 'Mobile', type: 'phone' as const, group: 'Work', value: '+82-1234-9999' };

it('keeps personal values encrypted across login and identity writes, exposing only metadata while locked', async () => {
  const field = newPersonalField(mobile);
  expect(field.id).toMatch(/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  expect(field.aiVisible).toBe(false);
  await setupVault(pass);
  await updatePersonalFields(() => [field]);
  await saveVaultEntries([]);
  await updateVaultProfiles(() => [{ name: 'Pat' }]);
  await updateVaultEntries(() => []);
  await lockVault();
  expect(await loadPersonalFields()).toBeNull();
  expect(JSON.stringify(local.data)).not.toContain(field.value);
  const meta = [{ id: field.id, label: 'Mobile', group: 'Work', type: 'phone', aiVisible: false }];
  expect(local.data[PERSONAL_META_KEY]).toEqual(meta);
  expect(await listPersonalMetadata()).toEqual(meta);
  await expect(updatePersonalFields(() => [])).rejects.toThrow(/locked/);
  await unlockVault(pass);
  expect(await loadPersonalFields()).toEqual([field]);
  await updatePersonalFields(fields => fields.map(f => ({ ...f, label: 'Phone' })));
  expect((await listPersonalMetadata())[0].label).toBe('Phone');
  expect(await loadVaultProfiles()).toEqual([{ name: 'Pat' }]);
  await updatePersonalFields(() => []);
  expect(await listPersonalMetadata()).toEqual([]);
  await updatePersonalFields(() => [field]);
  await resetVault();
  expect(await getVaultStatus()).toBe('empty');
  expect(local.data[PERSONAL_META_KEY]).toBeUndefined();
});
