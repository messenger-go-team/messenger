import { createContext } from 'react'
import type { ForegroundSounds } from './sounds'

export const SoundContext = createContext<ForegroundSounds | null>(null)
