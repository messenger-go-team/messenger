import { defineConfig } from '@playwright/test'

const baseURL = process.env.QA253_BASE_URL ?? ''
const isStaging = baseURL === 'https://staging.tidingm.ru'
const local = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(baseURL)
if (!isStaging && (!local || Number(local[1]) > 65_535)) {
  throw new Error('QA253_BASE_URL must be the exact Tiding staging origin or a loopback QA gateway')
}
const expectedSHA = process.env.QA253_EXPECT_FRONTEND_SHA256 ?? ''
const validSHA = expectedSHA.length === 64 && /^[a-f0-9]{64}$/i.test(expectedSHA)
if ((isStaging || expectedSHA !== '') && !validSHA) {
  throw new Error('QA253_EXPECT_FRONTEND_SHA256 must be a 64-digit SHA-256 for staging (or when supplied for loopback). No accounts created.')
}
const run = process.env.QA253_RUN ?? 'attachments-qa'
if (!/^[\w-]+$/.test(run)) throw new Error('QA253_RUN contains unsupported characters')

const browserName = process.env.QA253_BROWSER ?? 'chromium'
if (browserName !== 'chromium' && browserName !== 'firefox' && browserName !== 'webkit') {
  throw new Error('QA253_BROWSER must be chromium, firefox, or webkit')
}
const executablePath = process.env.QA253_BROWSER_EXECUTABLE
const proxy = process.env.QA253_BROWSER_PROXY

export default defineConfig({
  testDir: '.',
  // Opt in. The default local E2E suite must never reach staging.
  testMatch: '**/attachments-qa.ts',
  forbidOnly: true,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  outputDir: `test-results/${run}`,
  reporter: 'list',
  use: {
    baseURL,
    browserName,
    headless: true,
    serviceWorkers: 'block',
    // Authenticated traces, screenshots, and user data aren't QA evidence for this run.
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    ...(proxy ? { proxy: { server: proxy } } : {}),
    launchOptions: {
      ...(proxy ? { proxy: { server: proxy } } : {}),
      ...(executablePath ? { executablePath } : {}),
    },
  },
})
