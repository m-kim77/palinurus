/** Delegated runs (delegate_task): an MCP client hands one task to a saved model connection. */
export { DelegateManager, MANAGER_LIMITS, type DelegateDeps, type ManagerLimits, type StartError, type StartRequest, type StartResult, type WaitOptions } from './manager';
export type { DelegateLease, DelegateTabs } from './context';
export type { ApprovalQuestion, DelegateUser, HelpRequest } from './waits';
export type { DelegateScope, FolderAccess, FolderChoice, FolderGrant } from './scope';
export { delegateModels, type DelegateModel } from './models';
export { viewRecord, PAGE_TEXT_NOTICE, MASKED_NOTICE, type DelegateView, type ViewStep } from './view';
export * from './types';
export * from './limits';
