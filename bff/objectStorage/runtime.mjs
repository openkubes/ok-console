// Composes the Object Storage add-on for the Console server (OK-293, Preview). Configuration (Helm `objectStorage`):
//
//   OK_CONSOLE_OBJECT_STORAGE_ENDPOINT          https URL of the RustFS S3 API, e.g. https://rustfs-svc.object-storage.svc:9000
//   OK_CONSOLE_OBJECT_STORAGE_CA_FILE           PEM CA bundle that verifies the endpoint (required with an endpoint)
//   OK_CONSOLE_OBJECT_STORAGE_CREDENTIALS_DIR   directory with ACCESS_KEY_ID and ACCESS_SECRET_KEY of the read-only reader
//   OK_CONSOLE_OBJECT_STORAGE_TLS_SERVER_NAME   optional TLS name to verify instead of the URL host (port-forwarded development)
//
// Without an endpoint the add-on answers NOT_CONFIGURED. An endpoint with missing or invalid TLS settings refuses startup.
// The credentials are read from files on each request (rotation without restart) and never leave the server.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRustfsClient, ObjectStorageRequestError } from './client.mjs'
import { createObjectStorageHandler } from './http.mjs'
import { createObjectStorageService } from './service.mjs'

const ACCESS_KEY = /^[A-Za-z0-9+/=._-]{3,128}$/

export class ObjectStorageConfigurationError extends Error {
  constructor(message) { super(`Invalid object storage configuration: ${message}`); this.name = 'ObjectStorageConfigurationError' }
}

export function readReaderCredentials(directory, read = readFileSync) {
  try {
    const accessKeyId = String(read(join(directory, 'ACCESS_KEY_ID'), 'utf8')).trim()
    const secretAccessKey = String(read(join(directory, 'ACCESS_SECRET_KEY'), 'utf8')).trim()
    if (!ACCESS_KEY.test(accessKeyId) || secretAccessKey.length < 8 || /\s/.test(secretAccessKey)) throw new Error('invalid')
    return { accessKeyId, secretAccessKey }
  } catch {
    throw new ObjectStorageRequestError('CREDENTIALS_UNAVAILABLE', 'The object storage reader credentials are missing or invalid.')
  }
}

export function objectStorageConfiguration(env, read = readFileSync) {
  const endpoint = env.OK_CONSOLE_OBJECT_STORAGE_ENDPOINT?.trim()
  if (!endpoint) return null
  let url
  try { url = new URL(endpoint) } catch { throw new ObjectStorageConfigurationError('the endpoint is not a URL.') }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ObjectStorageConfigurationError('the endpoint must be a plain https origin (TLS is required; no credentials, path or query).')
  }
  const caFile = env.OK_CONSOLE_OBJECT_STORAGE_CA_FILE
  const credentialsDir = env.OK_CONSOLE_OBJECT_STORAGE_CREDENTIALS_DIR
  if (!caFile?.startsWith('/') || !credentialsDir?.startsWith('/')) {
    throw new ObjectStorageConfigurationError('OK_CONSOLE_OBJECT_STORAGE_CA_FILE and OK_CONSOLE_OBJECT_STORAGE_CREDENTIALS_DIR must be absolute paths.')
  }
  let ca
  try { ca = String(read(caFile, 'utf8')) } catch { throw new ObjectStorageConfigurationError('the CA file cannot be read.') }
  if (!ca.includes('-----BEGIN CERTIFICATE-----') || ca.length > 65536) throw new ObjectStorageConfigurationError('the CA file is not a PEM certificate bundle.')
  const serverName = env.OK_CONSOLE_OBJECT_STORAGE_TLS_SERVER_NAME?.trim() || null
  if (serverName && !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(serverName)) throw new ObjectStorageConfigurationError('the TLS server name is invalid.')
  return { endpoint: url.origin, ca, credentialsDir, serverName }
}

export function createObjectStorageRuntime({ env = process.env, authorizer, read = readFileSync }) {
  const configuration = objectStorageConfiguration(env, read)
  const service = configuration ? createObjectStorageService({
    client: createRustfsClient({ endpoint: configuration.endpoint, ca: configuration.ca, serverName: configuration.serverName,
      credentials: () => readReaderCredentials(configuration.credentialsDir, read) }),
  }) : null
  return createObjectStorageHandler({ authorizer, service })
}
