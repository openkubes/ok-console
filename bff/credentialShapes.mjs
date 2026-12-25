// Match normalized text, but preserve the original scalar unless withholding it.
// Credential value shapes apply to every field, including identifiers and ownership.
const CREDENTIAL_SHAPES = new RegExp([
  /-----\s*BEGIN\b[\s\S]*?-----/, // PEM armor
  /PuTTY-User-Key-File-/,
  /authorization(?:[\W_]|%[0-9a-f]{2}|\\[trn])+(?:bearer|basic|negotiate|ntlm|digest)(?!-)(?:[\W_]|%[0-9a-f]{2}|\\[trn])+\S{8,}/,
  /bearer\s+(?=[a-z0-9._~+/-]*[0-9._~+/=])[a-z0-9._~+/-]{16,}=*/,
  /(?<![a-z0-9+.-])[a-z0-9+.-]+:(?:\\?\/){2}[^\s/@?#]+@/, // URL userinfo
].map((pattern) => pattern.source).join('|'), 'i')
// Base64 of `-----BEGIN` at each byte alignment, and the OpenSSH key header; case-sensitive.
const ENCODED_KEY_MARKERS = /LS0tLS1CRUdJT|tLS0tQkVHSU4|LS0tLUJFR0lO|b3BlbnNzaC1rZXktdjE/
// One candidate per base64url run (the lookbehind keeps the scan linear); a JWT has an `eyJ` header.
const DOTTED_TOKEN = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+(?:=*\.[A-Za-z0-9_-]+){1,2}=*\.?/g
const hasJwt = (text) => [...text.matchAll(DOTTED_TOKEN)].some(([token]) => {
  const header = token.indexOf('eyJ')
  return header !== -1 && token.indexOf('.', header) !== -1
})
export const matchingText = (value) => /^[\x20-\x7e]*$/.test(value)
  ? value : value.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '')
export const hasCredentialShape = (text) => CREDENTIAL_SHAPES.test(text)
  || ENCODED_KEY_MARKERS.test(text)
  || (text.includes('.') && hasJwt(text))
export const hasCredentialValue = (value) => hasCredentialShape(matchingText(value))
