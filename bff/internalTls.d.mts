import type { X509Certificate } from 'node:crypto'

export type InternalTlsMaterial = { cert: string | Buffer, key: string | Buffer, ca: string | Buffer, dns?: string[], hosts?: string[], time?: number }
export function checkInternalTls(material: InternalTlsMaterial): { failures: string[], leaf: X509Certificate, anchors: X509Certificate[] }
export function requireInternalTls(material: InternalTlsMaterial): void
export function expectedNames(json: string | undefined): { dns?: string[], hosts?: string[] }
export function requiredNames(json: string): { dns: string[], hosts: string[] }
