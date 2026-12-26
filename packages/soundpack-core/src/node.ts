// Node.js entrypoint — includes browser-pure API plus filesystem helpers.

export * from './browser.js';
export { loadFile } from './authoring.js';
export {
  ingestFilePack,
  DEFAULT_MAX_FILE_BYTES,
  type AudioAssetSink,
  type IngestError,
  type IngestFilePackOptions,
  type IngestResult,
} from './ingest.js';
