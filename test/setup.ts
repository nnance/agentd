// Runs in every test file: temp dirs made with `tempDir()` are removed when the file's tests end.
import { afterAll } from 'vitest'
import { removeTempDirs } from './helpers.ts'

afterAll(removeTempDirs)
