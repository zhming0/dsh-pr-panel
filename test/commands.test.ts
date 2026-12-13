import { describe, expect, it } from 'vitest'
import type { ForgeCommandArguments } from '@deepseek-ai/dsh-experimental-forge-session'
import { GH_COMMANDS } from '../src/github/commands.js'

function reference(operands: readonly string[], values: readonly (readonly [string, string])[] = []): ForgeCommandArguments {
  return { kind: 'reference', subcommand: ['pr', 'view'], operands, values }
}

describe('GH_COMMANDS', () => {
  it('is the gh rule the official provider registers', () => {
    expect(GH_COMMANDS.id).toBe('gh')
    expect(GH_COMMANDS.executable).toBe('gh')
    expect(GH_COMMANDS.creates).toContainEqual(['pr', 'create'])
  })

  it('binds a number with an explicit repository', () => {
    expect(GH_COMMANDS.select(reference(['175'], [['--repo', 'github.com/zhming0/dsh-workbench']]), {})).toEqual({
      url: 'https://github.com/zhming0/dsh-workbench/pull/175',
    })
  })

  it('takes the host from GH_HOST when the repository names none', () => {
    expect(GH_COMMANDS.select(reference(['175'], [['--repo', 'zhming0/dsh-workbench']]), { GH_HOST: 'ghe.example.com' }))
      .toEqual({ url: 'https://ghe.example.com/zhming0/dsh-workbench/pull/175' })
  })

  it('reads a pull request URL from the operand', () => {
    expect(GH_COMMANDS.select(reference(['https://github.com/zhming0/dsh-workbench/pull/175']), {})).toEqual({
      url: 'https://github.com/zhming0/dsh-workbench/pull/175',
    })
  })

  it('names no change request for a bare number', () => {
    expect(GH_COMMANDS.select(reference(['175']), {})).toBeUndefined()
  })

  it('binds the pull request an api path names', () => {
    const command: ForgeCommandArguments = {
      kind: 'api-request',
      subcommand: ['api'],
      operands: ['repos/zhming0/dsh-workbench/pulls/42/files'],
      values: [['--hostname', 'github.com']],
    }
    expect(GH_COMMANDS.select(command, {})).toEqual({ url: 'https://github.com/zhming0/dsh-workbench/pull/42' })
  })
})
