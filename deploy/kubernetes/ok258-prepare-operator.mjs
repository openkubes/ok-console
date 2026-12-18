import { randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { protectedPrompt } from '../../bff/cli/localIdentityTransport.mjs'
import { LOCAL_IDENTITY_HASH } from '../../bff/security/localIdentity.mjs'

try {
  const [, , username, output] = process.argv
  if (process.argv.length !== 4 || !/^[a-z][a-z0-9._-]{2,31}$/.test(username ?? '') || !isAbsolute(output ?? '')) throw new Error()
  const password = await protectedPrompt('DEV Local operator password (15+ characters)')
  if (password.length < 15 || Buffer.byteLength(password) > 256 || password !== await protectedPrompt('Confirm DEV Local operator password')) {
    throw new Error()
  }
  const salt = randomBytes(16)
  const verifier = scryptSync(password, salt, 32, LOCAL_IDENTITY_HASH)
  const id = randomUUID()
  const sql = `\\set ON_ERROR_STOP on
BEGIN;
DO $ok258$
BEGIN
  IF (SELECT initialized FROM ok_identity.state WHERE singleton FOR UPDATE) IS DISTINCT FROM false
      OR EXISTS (SELECT 1 FROM ok_identity.accounts) THEN
    RAISE EXCEPTION 'This one-time operator provision requires an uninitialized Local identity store';
  END IF;
  INSERT INTO ok_identity.accounts (id, username, salt, verifier, hash_profile, administrator)
  VALUES ('${id}', '${username}', '${salt.toString('base64')}', '${verifier.toString('base64')}', 'scrypt-v1', false);
  UPDATE ok_identity.state SET initialized=true WHERE singleton;
  INSERT INTO ok_identity.audit (actor_id, target_id, action, correlation_id)
  VALUES (current_user, '${id}', 'Initialized', '${randomUUID()}');
END;
$ok258$;
COMMIT;
`
  await writeFile(output, sql, { mode: 0o600, flag: 'wx' })
  process.stdout.write(id + '\n')
} catch {
  process.stderr.write('Operator provisioning could not prepare the protected SQL file.\n')
  process.exitCode = 1
}
