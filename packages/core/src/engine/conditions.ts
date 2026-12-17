export interface EdgeConditionContext {
  route: string
  variables: Record<string, unknown>
}

type Token = { type: 'value' | 'identifier' | 'operator' | 'left' | 'right'; value: unknown }

export class ConditionSyntaxError extends Error {}

function tokenize(expression: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < expression.length) {
    const rest = expression.slice(index)
    const whitespace = rest.match(/^\s+/u)
    if (whitespace) { index += whitespace[0].length; continue }
    const operator = rest.match(/^(&&|\|\||==|!=|>=|<=|>|<)/u)
    if (operator) { tokens.push({ type: 'operator', value: operator[0] }); index += operator[0].length; continue }
    if (rest[0] === '(') { tokens.push({ type: 'left', value: '(' }); index += 1; continue }
    if (rest[0] === ')') { tokens.push({ type: 'right', value: ')' }); index += 1; continue }
    const quoted = rest.match(/^"(?:\\.|[^"\\])*"/u)
    if (quoted) {
      try { tokens.push({ type: 'value', value: JSON.parse(quoted[0]) }) }
      catch { throw new ConditionSyntaxError('字符串格式不正确') }
      index += quoted[0].length
      continue
    }
    const singleQuoted = rest.match(/^'(?:\\.|[^'\\])*'/u)
    if (singleQuoted) {
      tokens.push({ type: 'value', value: singleQuoted[0].slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\') })
      index += singleQuoted[0].length
      continue
    }
    const number = rest.match(/^-?(?:\d+\.?\d*|\.\d+)/u)
    if (number) { tokens.push({ type: 'value', value: Number(number[0]) }); index += number[0].length; continue }
    const word = rest.match(/^[\p{L}_][\p{L}\p{N}_.-]*/u)
    if (word) {
      const literal = word[0] === 'true' ? true : word[0] === 'false' ? false : word[0] === 'null' ? null : undefined
      tokens.push(literal !== undefined || word[0] === 'null' ? { type: 'value', value: literal } : { type: 'identifier', value: word[0] })
      index += word[0].length
      continue
    }
    throw new ConditionSyntaxError(`无法识别的内容: ${rest.slice(0, 12)}`)
  }
  return tokens
}

function resolveIdentifier(identifier: string, context: EdgeConditionContext): unknown {
  if (identifier === 'route') return context.route
  const path = identifier.startsWith('variables.') ? identifier.slice('variables.'.length).split('.') : identifier.split('.')
  let value: unknown = context.variables
  for (const part of path) {
    if (!part || ['__proto__', 'prototype', 'constructor'].includes(part)) return undefined
    if (typeof value !== 'object' || value == null || !Object.prototype.hasOwnProperty.call(value, part)) return undefined
    value = (value as Record<string, unknown>)[part]
  }
  return value
}

function compare(left: unknown, operator: string, right: unknown): boolean {
  if (operator === '==') return left === right
  if (operator === '!=') return left !== right
  if (typeof left !== 'number' || typeof right !== 'number' || !Number.isFinite(left) || !Number.isFinite(right)) return false
  if (operator === '>') return left > right
  if (operator === '>=') return left >= right
  if (operator === '<') return left < right
  if (operator === '<=') return left <= right
  return false
}

function parseExpression(tokens: Token[], context: EdgeConditionContext): boolean {
  let cursor = 0
  const operand = (): unknown => {
    const token = tokens[cursor++]
    if (!token || (token.type !== 'value' && token.type !== 'identifier')) throw new ConditionSyntaxError('条件缺少比较值')
    return token.type === 'identifier' ? resolveIdentifier(String(token.value), context) : token.value
  }
  const primary = (): boolean => {
    if (tokens[cursor]?.type === 'left') {
      cursor += 1
      const value = orExpression()
      if (tokens[cursor]?.type !== 'right') throw new ConditionSyntaxError('条件缺少右括号')
      cursor += 1
      return value
    }
    const left = operand()
    const operator = tokens[cursor++]
    if (!operator || operator.type !== 'operator' || !['==', '!=', '>', '>=', '<', '<='].includes(String(operator.value))) {
      throw new ConditionSyntaxError('条件必须包含比较运算符')
    }
    return compare(left, String(operator.value), operand())
  }
  const andExpression = (): boolean => {
    let value = primary()
    while (tokens[cursor]?.value === '&&') { cursor += 1; const right = primary(); value = value && right }
    return value
  }
  const orExpression = (): boolean => {
    let value = andExpression()
    while (tokens[cursor]?.value === '||') { cursor += 1; const right = andExpression(); value = value || right }
    return value
  }
  const result = orExpression()
  if (cursor !== tokens.length) throw new ConditionSyntaxError('条件包含多余内容')
  return result
}

export function isConditionExpression(condition: string): boolean {
  return /(==|!=|>=|<=|>|<|&&|\|\||[()])/u.test(condition)
}

/** Plain strings retain the legacy route-equality behavior. */
export function evaluateEdgeCondition(condition: string, context: EdgeConditionContext): boolean {
  const normalized = condition.trim()
  if (!normalized) return true
  if (!isConditionExpression(normalized)) return normalized === context.route
  if (normalized.length > 500) throw new ConditionSyntaxError('条件过长（最多 500 字符）')
  return parseExpression(tokenize(normalized), context)
}

export function validateEdgeCondition(condition: string): void {
  if (!isConditionExpression(condition.trim())) return
  evaluateEdgeCondition(condition, { route: '', variables: {} })
}

/** Introspection for stricter consumers; this does not execute or rewrite expressions. */
export function edgeConditionIdentifiers(condition:string):string[]{
  if(!isConditionExpression(condition.trim()))return []
  return tokenize(condition).filter(t=>t.type==='identifier').map(t=>String(t.value))
}
