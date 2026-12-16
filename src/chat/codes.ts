/** The rules of the two 6-digit codes (docs/app-unlock.md). Only the client can check them: nothing of a code is kept anywhere. */
export type CodeProblem = 'format' | 'easy'
export type PairProblem = 'alike' | 'reversed' | 'next'

export function codeProblem(code: string): CodeProblem | null {
  if (!/^\d{6}$/.test(code)) return 'format'
  const d = [...code].map(Number)
  const steps = d.slice(1).map((x, i) => x - d[i])
  const run = steps.every((s) => s === 1) || steps.every((s) => s === -1)
  const repeats = /^(\d)\1{5}$/.test(code) || /^(\d\d)\1\1$/.test(code) || /^(\d{3})\1$/.test(code)
  const pairs = /^(\d)\1(\d)\2(\d)\3$/.test(code)
  const halves = /^(\d)\1\1(\d)\2\2$/.test(code)
  const pads = ['147258', '258369', '159753', '123321', '147369', '789456', '456123']
  return run || repeats || pairs || halves || pads.includes(code) ? 'easy' : null
}

/** The duress code must not be mistaken for the unlock code by a slip of the finger. */
export function pairProblem(code: string, duress: string): PairProblem | null {
  if ([...code].filter((c, i) => c !== duress[i]).length < 2) return 'alike'
  if ([...code].reverse().join('') === duress) return 'reversed'
  if (Math.abs(Number(code) - Number(duress)) === 1) return 'next'
  return null
}
