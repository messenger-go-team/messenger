import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(webRoot, 'dist')
const base = '/app/'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const manifestIcons = [
  ['icons/icon-192-v2.png', 192, 'any'],
  ['icons/icon-512-v2.png', 512, 'any'],
  ['icons/icon-512-maskable-v2.png', 512, 'maskable'],
]
const appleTouchIcon = ['icons/apple-touch-icon-v3.png', 180]
const legacyIcons = [
  ['icons/icon-192.png', 192],
  ['icons/icon-512.png', 512],
  ['icons/icon-512-maskable.png', 512],
]

const errors = []

function readNonEmpty(rel) {
  const file = path.join(distDir, rel)
  if (!existsSync(file)) {
    errors.push(`нет файла dist/${rel}`)
    return null
  }
  if (statSync(file).size === 0) {
    errors.push(`пустой файл dist/${rel}`)
    return null
  }
  return readFileSync(file)
}

const manifest = readNonEmpty('manifest.webmanifest')
if (manifest) {
  try {
    const data = JSON.parse(manifest.toString('utf8'))
    if (
      !Array.isArray(data.icons) ||
      data.icons.length !== manifestIcons.length ||
      !manifestIcons.every(([src, size, purpose]) =>
        data.icons.some(
          (icon) =>
            icon?.src === src &&
            icon.sizes === `${size}x${size}` &&
            icon.type === 'image/png' &&
            icon.purpose === purpose,
        ),
      )
    ) {
      errors.push('dist/manifest.webmanifest: неверные версии, размеры или назначения иконок')
    }
  } catch {
    errors.push('dist/manifest.webmanifest не является JSON')
  }
}

for (const [rel, size] of [...manifestIcons, appleTouchIcon, ...legacyIcons]) {
  const png = readNonEmpty(rel)
  if (!png) continue
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    errors.push(`dist/${rel} не PNG`)
    continue
  }
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (width !== size || height !== size) {
    errors.push(`dist/${rel}: ${width}×${height}, ожидается ${size}×${size}`)
  }
}

if (existsSync(path.join(distDir, 'mockServiceWorker.js'))) {
  errors.push('dist/mockServiceWorker.js не должен попадать в staging-сборку')
}

const sw = readNonEmpty('sw.js')
if (sw) {
  const text = sw.toString('utf8')
  if (!text.includes('tiding-shell-')) {
    errors.push('dist/sw.js: нет имени кеша tiding-shell-*')
  }
  if (!text.includes(`${base}index.html`)) {
    errors.push(`dist/sw.js: нет precache ${base}index.html`)
  }
  for (const [rel] of manifestIcons) {
    if (!text.includes(JSON.stringify(base + rel))) {
      errors.push(`dist/sw.js: нет precache ${base}${rel}`)
    }
  }
  for (const [rel] of legacyIcons) {
    if (text.includes(JSON.stringify(base + rel))) {
      errors.push(`dist/sw.js: прежние иконки не нужны в precache (${rel})`)
    }
  }
  if (text.includes('mockServiceWorker')) {
    errors.push('dist/sw.js не должен упоминать mockServiceWorker')
  }
  // Precache URLs are absolute under /app/; API Later живёт на /later, не под /app/later.
  if (text.includes(`"${base}later`) || text.includes(`'${base}later`)) {
    errors.push('dist/sw.js: Later URL не должен попадать в precache')
  }
  if (text.includes('cache.put(')) {
    errors.push('dist/sw.js: runtime cache.put запрещён для офлайн-оболочки')
  }
}

const html = readNonEmpty('index.html')?.toString('utf8')
if (html) {
  if (html.includes(`${base}${base.slice(1)}`)) {
    errors.push(`dist/index.html содержит двойной ${base}`)
  }
  for (const [rel, href] of [
    ['manifest', `${base}manifest.webmanifest`],
    ['apple-touch-icon', `${base}${appleTouchIcon[0]}`],
  ]) {
    const count = html.split(`<link rel="${rel}" href="${href}">`).length - 1
    if (count !== 1) {
      errors.push(
        `dist/index.html: ожидается одна ссылка rel="${rel}" на ${href}, найдено ${count}`,
      )
    }
  }
}

if (errors.length > 0) {
  console.error('Проверка PWA в staging-сборке не прошла:')
  for (const error of errors) console.error(`- ${error}`)
  process.exit(1)
}

console.log('PWA в dist: манифест, иконки, sw.js и ссылки под /app/ на месте, MSW отсутствует.')
