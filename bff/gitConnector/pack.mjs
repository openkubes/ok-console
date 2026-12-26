// Git packfile reader for the read-only Git Connector (App Catalog M1). Dependency-free: the runtime image has no git.
// Reads one pack received from upload-pack: full objects plus OFS/REF deltas against objects in the same pack (the
// connector never asks for thin packs). Every object is checked by its SHA-1 id, the pack by its trailing checksum,
// and every size is bounded so that a hostile server cannot exhaust memory.
import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'

export class GitError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'GitError'
    this.code = code
  }
}

const TYPES = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' }
const OFS_DELTA = 6
const REF_DELTA = 7
const invalid = (message) => new GitError('PACK_INVALID', message)

export const objectId = (type, data) =>
  createHash('sha1').update(`${type} ${data.length}\0`).update(data).digest('hex')

function inflateAt(pack, offset, size) {
  let result
  try {
    result = inflateSync(pack.subarray(offset), { info: true, maxOutputLength: Math.max(size, 1) })
  } catch {
    throw invalid('An object in the pack does not decompress.')
  }
  if (result.buffer.length !== size) throw invalid('An object in the pack has the wrong size.')
  return { data: result.buffer, used: result.engine.bytesWritten }
}

function deltaSize(delta, start) {
  let value = 0
  let shift = 0
  let pos = start
  let byte
  do {
    if (pos >= delta.length || shift > 35) throw invalid('A delta header is malformed.')
    byte = delta[pos++]
    value += (byte & 0x7f) * 2 ** shift
    shift += 7
  } while (byte & 0x80)
  return [value, pos]
}

// Applies a git delta (copy and insert instructions) to its base object.
export function applyDelta(base, delta, maxBytes) {
  let [sourceSize, pos] = deltaSize(delta, 0)
  if (sourceSize !== base.length) throw invalid('A delta does not match its base object.')
  const [targetSize, next] = deltaSize(delta, pos)
  if (targetSize > maxBytes) throw new GitError('TOO_LARGE', 'An object in the repository is too large.')
  pos = next
  const out = Buffer.allocUnsafe(targetSize)
  let written = 0
  while (pos < delta.length) {
    const op = delta[pos++]
    if (op & 0x80) {
      let offset = 0
      let size = 0
      for (let bit = 0; bit < 4; bit++) if (op & (1 << bit)) offset += delta[pos++] * 2 ** (8 * bit)
      for (let bit = 0; bit < 3; bit++) if (op & (16 << bit)) size += delta[pos++] * 2 ** (8 * bit)
      if (size === 0) size = 0x10000
      if (pos > delta.length || offset + size > base.length || written + size > targetSize) throw invalid('A delta copies out of range.')
      base.copy(out, written, offset, offset + size)
      written += size
    } else if (op) {
      if (pos + op > delta.length || written + op > targetSize) throw invalid('A delta inserts out of range.')
      delta.copy(out, written, pos, pos + op)
      written += op
      pos += op
    } else {
      throw invalid('A delta uses a reserved instruction.')
    }
  }
  if (written !== targetSize) throw invalid('A delta produced the wrong size.')
  return out
}

// Returns Map<id, { type, data }>. Limits: object count, bytes per object and inflated bytes in total.
export function readPack(pack, { maxObjects = 20000, maxObjectBytes = 8 * 1024 * 1024, maxTotalBytes = 128 * 1024 * 1024 } = {}) {
  if (pack.length < 32 || pack.toString('latin1', 0, 4) !== 'PACK') throw invalid('The server did not send a pack.')
  const version = pack.readUInt32BE(4)
  if (version !== 2 && version !== 3) throw invalid('The pack version is not supported.')
  const count = pack.readUInt32BE(8)
  if (count > maxObjects) throw new GitError('TOO_LARGE', 'The repository has too many objects for the catalog.')
  const end = pack.length - 20
  if (!createHash('sha1').update(pack.subarray(0, end)).digest().equals(pack.subarray(end))) {
    throw invalid('The pack checksum does not match.')
  }
  let total = 0
  const account = (bytes) => {
    total += bytes
    if (total > maxTotalBytes) throw new GitError('TOO_LARGE', 'The repository content is too large for the catalog.')
  }
  const byOffset = new Map()
  const byId = new Map()
  const deltas = []
  const ready = []
  let pos = 12
  for (let index = 0; index < count; index++) {
    const start = pos
    if (pos >= end) throw invalid('The pack ends early.')
    let byte = pack[pos++]
    const type = (byte >> 4) & 7
    let size = byte & 15
    let shift = 4
    while (byte & 0x80) {
      if (pos >= end || shift > 39) throw invalid('An object header is malformed.')
      byte = pack[pos++]
      size += (byte & 0x7f) * 2 ** shift
      shift += 7
    }
    if (size > maxObjectBytes) throw new GitError('TOO_LARGE', 'An object in the repository is too large.')
    let base = null
    if (type === OFS_DELTA) {
      byte = pack[pos++]
      let distance = byte & 0x7f
      while (byte & 0x80) {
        if (pos >= end || distance > 2 ** 40) throw invalid('A delta offset is malformed.')
        byte = pack[pos++]
        distance = (distance + 1) * 128 + (byte & 0x7f)
      }
      if (distance <= 0 || distance > start) throw invalid('A delta offset points outside the pack.')
      base = { offset: start - distance }
    } else if (type === REF_DELTA) {
      if (pos + 20 > end) throw invalid('The pack ends early.')
      base = { id: pack.toString('hex', pos, pos + 20) }
      pos += 20
    } else if (!TYPES[type]) {
      throw invalid('The pack holds an unknown object type.')
    }
    const { data, used } = inflateAt(pack, pos, size)
    pos += used
    if (pos > end) throw invalid('The pack ends early.')
    account(data.length)
    if (base) {
      deltas.push({ start, base, data })
    } else {
      const object = { type: TYPES[type], data }
      const id = objectId(object.type, data)
      byOffset.set(start, object)
      byId.set(id, object)
      ready.push({ offset: start, id, object })
    }
  }
  if (pos !== end) throw invalid('The pack has trailing data.')
  // Resolve deltas by dependency in one pass (a worklist): each delta waits for its base by offset or id and is applied
  // exactly once when that base becomes available, so hostile chains cost O(objects), not O(objects²).
  const waiting = new Map()
  const wait = (key, delta) => { const list = waiting.get(key); if (list) list.push(delta); else waiting.set(key, [delta]) }
  for (const delta of deltas) wait(delta.base.id === undefined ? `o${delta.base.offset}` : `i${delta.base.id}`, delta)
  let resolved = 0
  while (ready.length) {
    const { offset, id, object } = ready.pop()
    for (const key of [`o${offset}`, `i${id}`]) {
      const list = waiting.get(key)
      if (!list) continue
      waiting.delete(key)
      for (const delta of list) {
        const data = applyDelta(object.data, delta.data, maxObjectBytes)
        account(data.length)
        const next = { type: object.type, data }
        const nextId = objectId(next.type, data)
        byOffset.set(delta.start, next)
        byId.set(nextId, next)
        ready.push({ offset: delta.start, id: nextId, object: next })
        resolved++
      }
    }
  }
  if (resolved !== deltas.length) throw invalid('The pack refers to objects it does not contain.')
  return byId
}

const HEX40 = /^[0-9a-f]{40}$/

// The tree id of a commit object.
export function commitTree(data) {
  const header = data.toString('utf8', 0, Math.min(data.length, 128))
  const match = /^tree ([0-9a-f]{40})\n/.exec(header)
  if (!match) throw invalid('A commit has no tree.')
  return match[1]
}

// Entries of a tree object: [{ mode, name, id }].
export function treeEntries(data) {
  const entries = []
  let pos = 0
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos)
    const nul = data.indexOf(0, space + 1)
    if (space < 0 || nul < 0 || nul + 21 > data.length) throw invalid('A tree is malformed.')
    const mode = data.toString('latin1', pos, space)
    const name = data.toString('utf8', space + 1, nul)
    const id = data.toString('hex', nul + 1, nul + 21)
    if (!name || name === '.' || name === '..' || name.includes('/') || !HEX40.test(id)) throw invalid('A tree entry is malformed.')
    entries.push({ mode, name, id })
    pos = nul + 21
  }
  return entries
}
