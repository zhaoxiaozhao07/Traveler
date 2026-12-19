export {
  ApiError,
  DEFAULT_REQUEST_TIMEOUT_MS,
  LONG_REQUEST_TIMEOUT_MS,
  TransportError,
  appendQueryToPath,
  buildQueryString,
  getDefaultHttpStatusMessage,
  getServerIdentityKey,
  parseApiErrorFromText,
  resolveRequestTimeoutMs,
  type ConnectionMode,
  type ConnectionTestResult,
  type HostProfile,
  type HostProfileSecrets,
  type MinimumSecurityMode,
  type MultipartFilePart,
  type TransportClient,
  type TransportDownloadOptions,
  type TransportDownloadResult,
  type TransportErrorCode,
  type TransportRequestOptions,
  type TransportUploadOptions,
  type WebSocketConstructor,
  type WebSocketLike,
} from './types';

export {
  buildPairingUri,
  normalizeDirectBaseUrl,
  normalizeRelayEndpoint,
  parsePairingUri,
  validateHostProfileDraft,
  type HostProfileDraftInput,
  type PairingValidationResult,
  type ParsedPairingUri,
} from './pairing';

export {
  DirectTransportClient,
  type DirectTransportClientOptions,
} from './DirectTransportClient';

export {
  RelayTransportClient,
  diagnoseRelayFailure,
  type RelayTransportClientOptions,
} from './RelayTransportClient';

export { TransportManager, transportManager } from './TransportManager';
