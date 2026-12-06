import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import type { Plugin } from 'vite'
import { loadEnv } from 'vite'
import { defineConfig } from 'vitest/config'
import { assertBuildProfile, resolveAppBase } from './src/app/basename.ts'
import { copyPwaAssets } from './src/pwa/copyPwaAssets.ts'
import { pwaHeadTagsPlugin } from './src/pwa/headTags.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** Staging/prod отключают publicDir (без MSW), но копируют манифест и иконки. */
function copyPwaAssetsPlugin(): Plugin {
  let outDir = path.resolve(__dirname, 'dist')
  return {
    name: 'copy-pwa-assets',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      copyPwaAssets(path.resolve(__dirname, 'public'), outDir)
    },
  }
}

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, __dirname)
  const base = resolveAppBase(mode, env)
  const staticBuild = command === 'build' || mode === 'production' || mode === 'staging'

  return {
    base,
    // public/ содержит MSW worker, который нужен при локальной разработке.
    publicDir: staticBuild ? false : 'public',
    // Локальный доступ с телефона через ngrok (HTTPS → secure context для MSW/JWT).
    server: {
      allowedHosts: ['.ngrok-free.dev', '.ngrok-free.app', '.ngrok.io'],
    },
    plugins: [
      {
        name: 'validate-build-profile',
        configResolved(config) {
          // Vite applies inline base and environment overrides before this hook.
          if (staticBuild) assertBuildProfile(config.mode, config.base, config.env)
        },
      },
      copyPwaAssetsPlugin(),
      pwaHeadTagsPlugin(),
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      globals: true,
    },
  }
})
