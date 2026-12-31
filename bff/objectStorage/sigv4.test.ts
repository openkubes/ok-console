// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { amzDate, EMPTY_PAYLOAD_SHA256, signatureV4 } from './sigv4.mjs'

// AWS Signature Version 4 test suite ("get-vanilla", "get-vanilla-query-order-key-case"): published credentials and
// expected signatures. The same values were reproduced with botocore 1.x (AWS CLI 2.39.5) as an independent reference.
const SUITE = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', region: 'us-east-1', service: 'service' }
const DATE = '20150830T123600Z'

describe('SigV4', () => {
  it('matches the AWS test suite: get-vanilla', () => {
    expect(signatureV4({ ...SUITE, method: 'GET', url: 'https://example.amazonaws.com/', headers: { Host: 'example.amazonaws.com', 'X-Amz-Date': DATE } }))
      .toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, '
        + 'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31')
  })

  it('matches the AWS test suite: get-vanilla-query-order-key-case (sorted query)', () => {
    expect(signatureV4({ ...SUITE, method: 'GET', url: 'https://example.amazonaws.com/?Param2=value2&Param1=value1',
      headers: { Host: 'example.amazonaws.com', 'X-Amz-Date': DATE } }))
      .toBe('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, '
        + 'Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500')
  })

  it('matches botocore S3SigV4Auth for a RustFS admin request with x-amz-content-sha256 and a non-default port', () => {
    expect(signatureV4({ method: 'GET', url: 'https://rustfs-svc.object-storage.svc:9000/rustfs/admin/v3/get-bucket-quota?bucket=example-backups',
      headers: { host: 'rustfs-svc.object-storage.svc:9000', 'x-amz-date': '20261230T200000Z', 'x-amz-content-sha256': EMPTY_PAYLOAD_SHA256 },
      accessKeyId: 'AKIAEXAMPLEREADER', secretAccessKey: 'secretEXAMPLE/+key', region: 'us-east-1', service: 's3' }))
      .toBe('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLEREADER/20261230/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, '
        + 'Signature=c28547b42fdaf8689fa041c9050da34eb2ae9446a4c3c355a2599389e827492e')
  })

  it('formats x-amz-date and refuses to sign without host and date', () => {
    expect(amzDate(new Date('2026-12-30T20:00:00.123Z'))).toBe('20261230T200000Z')
    expect(() => signatureV4({ ...SUITE, method: 'GET', url: 'https://example.amazonaws.com/', headers: { host: 'example.amazonaws.com' } })).toThrow(TypeError)
  })
})
