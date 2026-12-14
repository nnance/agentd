import { expect, it } from 'vitest'
import { VERSION } from './version.ts'

it('has a semver version', () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/)
})
