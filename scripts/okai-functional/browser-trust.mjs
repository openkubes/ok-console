import { X509Certificate } from 'node:crypto'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Chromium ServerCertificate database v1. Trust exactly one DER-encoded end
// entity. Chromium still validates the certificate name and validity period.
export async function launchTrustedChromium(chromium, certificate, options = {}) {
  const leaf = new X509Certificate(certificate)
  if (leaf.ca || !leaf.subjectAltName) throw new Error('Expected a dedicated TLS leaf certificate.')
  const profile = await mkdtemp(join(tmpdir(), 'okai-browser-'))
  let context
  try {
    const directory = join(profile, 'Default')
    await mkdir(directory, { mode: 0o700 })
    const db = new DatabaseSync(join(directory, 'ServerCertificate'))
    try {
      db.exec(`
        CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
        INSERT INTO meta VALUES ('version','1'),('last_compatible_version','1'),('mmap_status','-1');
        CREATE TABLE certificates(sha256hash_hex TEXT PRIMARY KEY, der_cert BLOB NOT NULL, trust_settings BLOB NOT NULL);
      `)
      // CertificateMetadata.trust (1) -> CertificateTrust.trust_type (1) -> TRUSTED (3).
      db.prepare('INSERT INTO certificates VALUES (?, ?, ?)')
        .run(leaf.fingerprint256.replaceAll(':', '').toLowerCase(), leaf.raw, Buffer.from([0x0a, 2, 8, 3]))
    } finally { db.close() }
    context = await chromium.launchPersistentContext(profile, { ...options, channel: 'chromium', serviceWorkers: 'block' })
    return {
      context,
      async close() {
        try { await context.close() } finally { await rm(profile, { recursive: true, force: true }) }
      },
    }
  } catch (error) {
    await rm(profile, { recursive: true, force: true })
    throw error
  }
}
