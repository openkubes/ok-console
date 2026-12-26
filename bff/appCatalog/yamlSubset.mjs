// A strict YAML subset for catalog metadata (openkubes-app.yaml), so that the Console needs no YAML dependency and
// metadata cannot use YAML features that surprise: block mappings, block lists of scalars, flow lists and flow
// mappings of scalars, plain, 'single' and "double" quoted scalars, comments, an optional leading "---".
// Refused: anchors and aliases, tags, multi-line and folded scalars, complex keys, several documents, tabs for
// indentation, duplicate keys, nesting beyond 8 levels. Scalars stay strings except true, false and null.
export class YamlSubsetError extends Error {
  constructor(line, message) {
    super(line ? `line ${line}: ${message}` : message)
    this.name = 'YamlSubsetError'
    this.line = line
  }
}

const KEY = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:\s+(.*))?$/
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

// Removes a comment: "#" at the start or after whitespace, outside quotes.
function stripComment(raw, line) {
  let quote = null
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    if (quote) {
      if (char === '\\' && quote === '"') index++
      else if (char === quote) quote = null
    } else if (char === '"' || char === "'") {
      if (index === 0 || /[\s[{,:]/.test(raw[index - 1])) quote = char
    } else if (char === '#' && (index === 0 || /\s/.test(raw[index - 1]))) {
      return raw.slice(0, index)
    }
  }
  if (quote) throw new YamlSubsetError(line, 'a quoted value is not closed (multi-line values are not supported)')
  return raw
}

function scalar(value, line) {
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) throw new YamlSubsetError(line, 'a quoted value is not closed')
    try { return JSON.parse(value) } catch { throw new YamlSubsetError(line, 'a double-quoted value has an unsupported escape') }
  }
  if (value.startsWith("'")) {
    const body = value.slice(1, -1)
    if (!value.endsWith("'") || value.length < 2 || /(^|[^'])'([^']|$)/.test(body)) throw new YamlSubsetError(line, 'a quoted value is not closed')
    return body.replaceAll("''", "'")
  }
  if (/^[&*!|>%@`]/.test(value)) throw new YamlSubsetError(line, `"${value[0]}" (anchors, aliases, tags, block scalars) is not supported`)
  if (/^-{3}|^\.{3}/.test(value)) throw new YamlSubsetError(line, 'only one document is supported')
  if (/:\s|:$/.test(value)) throw new YamlSubsetError(line, 'quote values that contain ": "')
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'null' || value === '~') return null
  return value
}

// Splits the inside of a flow collection at commas outside quotes. Nested collections are refused.
function flowItems(body, line) {
  const items = []
  let quote = null
  let current = ''
  for (let index = 0; index < body.length; index++) {
    const char = body[index]
    if (quote) {
      if (char === '\\' && quote === '"') { current += char + (body[index + 1] ?? ''); index++; continue }
      if (char === quote) quote = null
    } else if (char === '"' || char === "'") quote = char
    else if (char === '[' || char === ']' || char === '{' || char === '}') throw new YamlSubsetError(line, 'nested collections are not supported')
    else if (char === ',') { items.push(current.trim()); current = ''; continue }
    current += char
  }
  if (current.trim() || items.length) items.push(current.trim())
  if (items.some(item => !item)) throw new YamlSubsetError(line, 'a list has an empty item')
  return items
}

function inline(value, line) {
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) throw new YamlSubsetError(line, 'a list is not closed on the same line')
    return flowItems(value.slice(1, -1), line).map(item => scalar(item, line))
  }
  if (value.startsWith('{')) {
    if (!value.endsWith('}')) throw new YamlSubsetError(line, 'a mapping is not closed on the same line')
    const result = {}
    for (const item of flowItems(value.slice(1, -1), line)) {
      const match = KEY.exec(item)
      if (!match || match[2] === undefined) throw new YamlSubsetError(line, 'expected "key: value" in a mapping')
      setKey(result, match[1], scalar(match[2].trim(), line), line)
    }
    return result
  }
  return scalar(value, line)
}

function setKey(target, key, value, line) {
  if (RESERVED_KEYS.has(key)) throw new YamlSubsetError(line, `"${key}" is not allowed as a key`)
  if (Object.hasOwn(target, key)) throw new YamlSubsetError(line, `"${key}" appears twice`)
  target[key] = value
}

export function parseYamlSubset(source, { maxBytes = 64 * 1024 } = {}) {
  if (Buffer.byteLength(source) > maxBytes) throw new YamlSubsetError(0, `the file is larger than ${maxBytes / 1024} KiB`)
  const lines = []
  source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n').forEach((raw, index) => {
    const number = index + 1
    const indentation = /^[ \t]*/.exec(raw)[0]
    if (indentation.includes('\t')) throw new YamlSubsetError(number, 'indent with spaces, not tabs')
    const content = stripComment(raw, number).trimEnd()
    if (!content.trim()) return
    if (content === '---' && lines.length === 0) return
    if (/^\s*\?\s/.test(content)) throw new YamlSubsetError(number, 'complex keys are not supported')
    lines.push({ number, indent: indentation.length, text: content.trim() })
  })
  if (lines.length > 2000) throw new YamlSubsetError(0, 'the file has too many lines')
  let pos = 0
  const isItem = (text) => text === '-' || text.startsWith('- ')

  function block(depth) {
    if (depth > 8) throw new YamlSubsetError(lines[pos].number, 'nesting is too deep')
    return isItem(lines[pos].text) ? list(lines[pos].indent) : mapping(lines[pos].indent, depth)
  }
  function mapping(indent, depth) {
    const result = {}
    while (pos < lines.length && lines[pos].indent === indent) {
      const { number, text } = lines[pos]
      if (isItem(text)) throw new YamlSubsetError(number, 'a list item is not expected here')
      const match = KEY.exec(text)
      if (!match) throw new YamlSubsetError(number, 'expected "key: value"')
      pos++
      const rest = match[2]?.trim()
      if (rest) setKey(result, match[1], inline(rest, number), number)
      else if (pos < lines.length && lines[pos].indent > indent) setKey(result, match[1], block(depth + 1), number)
      else if (pos < lines.length && lines[pos].indent === indent && isItem(lines[pos].text)) setKey(result, match[1], list(indent), number)
      else setKey(result, match[1], null, number)
    }
    if (pos < lines.length && lines[pos].indent > indent) throw new YamlSubsetError(lines[pos].number, 'unexpected indentation')
    return result
  }
  function list(indent) {
    const result = []
    while (pos < lines.length && lines[pos].indent === indent && isItem(lines[pos].text)) {
      const { number, text } = lines[pos]
      const rest = text.slice(1).trim()
      if (!rest) throw new YamlSubsetError(number, 'nested blocks in lists are not supported')
      if (KEY.test(rest)) throw new YamlSubsetError(number, 'mappings inside lists are not supported')
      result.push(inline(rest, number))
      pos++
    }
    if (pos < lines.length && lines[pos].indent > indent) throw new YamlSubsetError(lines[pos].number, 'unexpected indentation')
    return result
  }

  if (!lines.length) throw new YamlSubsetError(0, 'the file is empty')
  if (lines[0].indent !== 0) throw new YamlSubsetError(lines[0].number, 'the document must start at the first column')
  const document = block(0)
  if (pos !== lines.length) throw new YamlSubsetError(lines[pos].number, 'unexpected content')
  return document
}
