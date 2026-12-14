import { defineConfig } from '@playwright/test'
import base from './playwright.config'
export default defineConfig({ ...base, testMatch: '**/avatar212.local.ts', timeout: 70_000, use: { ...base.use, actionTimeout: 8000, navigationTimeout: 15000 } })
