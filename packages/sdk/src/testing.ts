// Everything a module test needs, in one place. This is the only source file in the repository
// allowed to import a built-in plugin or the registry transport on behalf of tests.
export * from './index.js';
export { client, createInprocTransport } from '@kimbiseo/registry';
// Test storage. Replace with the memory storage plugin once it exists.
export { create as createPgliteStorage } from '@kimbiseo/storage-pglite';
