// Side-effect-free shared deadlines; importing this must not load the OIDC client.
// 2026-11-16, ok-console-gates:node22-kubectl1.34.1, --cpus=0.5 plus
// seven busy workers. Each row records REPORT.md's original sizing / final
// validation worst (ms), and sizing-measurements.json's four-run worst (ms).
// Budgets: max(30s, ceil(3 * largest uncensored observation / 1000)s).
// Replay is an explicit 60s exception: 15197ms was killed at the old 15s cap,
// NOT a completed observation. Eight expanded-cap samples (ms):
// 6902, 6679, 5811, 4997, 5800, 5816, 2701, 3995.
export const scenarioBudgetsMs = {
  'positive': 50000, // 5601 / 11002; four-run 5712; S7 loaded 16485
  'wrong-iss': 30000, // 6392 / 6392; four-run 7492
  'wrong-aud': 30000, // 7000 / 7000; four-run 7000
  'multi-aud-no-azp': 30000, // 7013 / 8205; four-run 7013
  'multi-aud-foreign-azp': 30000, // 8688 / 8688; four-run 8688
  'nonce': 30000, // 4220 / 4892; four-run 4891
  'state': 30000, // 3797 / 9903; four-run 4904
  'pkce': 30000, // 4779 / 6394; four-run 8308
  'redirect': 30000, // 2520 / 8288; four-run 6408
  'expired': 30000, // 4281 / 5901; four-run 6104
  'future-iat': 30000, // 3015 / 9189; four-run 6214
  // Claim-policy timings (ms): focused callback / BFF security suite, CI-matched 1.5-CPU container.
  'non-finite-iat': 30000, // 463 / 468
  'iat-at-tolerance': 30000, // 507 / 546
  'future-nbf': 30000, // 5286 / 7608; four-run 5787
  'token-untrusted-tls': 30000, // 5101 / 8097; four-run 5515
  'token-wrong-name': 30000, // 6213 / 7288; four-run 9789
  'http-issuer': 30000, // 4296 / 7987; four-run 4517
  'replay': 60000, // 3408 / 6985; four-run 15197 (censored)
  'single-aud-foreign-azp': 30000, // 3687 / 7509; four-run 5705
  'single-aud-null-azp': 30000, // 502 / 454
  'bad-at-hash': 30000, // 684 / 473
  'null-at-hash': 30000, // 1218 / 535
  'non-ascii-at-hash': 30000, // 541 / 574
  'valid-at-hash-rs256': 30000, // 673 / 480
  'valid-at-hash-rs384': 30000, // 632 / 711
  'valid-at-hash-rs512': 30000, // 576 / 633
  // Sign-in assurance (amr) policy: ordinary signed exchanges like the at_hash cases; not separately sized.
  'amr-mfa': 30000,
  'amr-password-only': 30000,
  'amr-missing': 30000,
  'amr-malformed': 30000,
  'amr-non-string': 30000,
  'security-fresh': 30000,
  'security-stale': 30000,
  'security-missing-auth-time': 30000,
  'security-no-otp': 30000,
  'missing-id-token': 31000, // 3821 / 10095; four-run 8391
  'nonstring-sub': 42000, // 6789 / 8785; four-run 7014; S7 loaded 13707
  // S7 sizing: CI image, --cpus=0.5, seven busy Node workers in the same container.
  'wrong-signature': 33000, // 10903
  'unknown-kid': 30000, // 7599
  'alg-none': 30000, // 7609
  'alg-hs256': 30000, // 8990
  'missing-jwks-uri': 30000, // 6804
  'jwks-non-200': 30000, // 7787
  'jwks-stalled': 35000, // 11609, including the real 5s request timeout
  'jwks-rotation': 38000, // 12591, including six exchanges
  'untrusted-tls': 30000, // 3398 / 6421; four-run 6988
}
// Setup's 120s is a conservative allowance for five RSA requests and five
// certificate-signing commands under contention, not a measured 3x bound.
export const setupBudgetMs = 120000
// Largest prior loaded test stage: 205600ms. Add the 73892ms measured for the
// eight S7 scenarios, then retain 30508ms (~11%) headroom: 310000ms total.
// The same S7 run took 245180ms for the test stage, including fixture setup
// and assertions. Fixture time is measured from Node start; stop launching
// after the first timeout. Add 10s for child cleanup and 4s for the Vitest hook.
// Claim-policy cases add nine ordinary signed exchanges to that 310s baseline.
// Allow the S7 loaded positive exchange (~16.5s) for each plus ~11s headroom.
// The five amr-policy cases add five more such exchanges: 5 x 16.5s, rounded up to 85s.
// Four Security reauthentication cases add four ordinary signed exchanges, rounded up to 70s.
export const fixtureBudgetMs = 625000
export const execBudgetMs = fixtureBudgetMs + 10000
export const hookBudgetMs = execBudgetMs + 4000
